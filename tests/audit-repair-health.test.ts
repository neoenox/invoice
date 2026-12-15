import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scanOrphanPdfs, deleteOrphanPdf } from '../server/repo';
import { openDb as openLocalDb } from '../server/db';
import { listRepairAuditExport, repairLegacyAuditChain, verifyAuditChainDetailed } from '../worker/repo';

/**
 * 旧形式監査行の修復と、残った PDF の検出・削除（VULN-02 の残件）。
 *
 * - 修復: 旧形式行を現在の列内容のまま新形式へ直し、後続の prev_hash/hash も組み直す。
 *   壊れた行があるときは直さず、その行を返す。
 * - PDF: DBに無いファイルを検出し、削除できる。DBにあるファイルは消さない。
 */

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function idless(prev: string, owner: number, entity: string, action: string, at: string, actor: string | null, before: string | null, after: string | null): string {
  return [prev, owner, entity, '', '', action, before ?? '', after ?? '', at, actor ?? ''].join('\u001f');
}
function withIds(prev: string, owner: number, entity: string, entityId: number, invoiceId: number, action: string, at: string, actor: string | null, before: string | null, after: string | null): string {
  return [prev, owner, entity, entityId, invoiceId, action, before ?? '', after ?? '', at, actor ?? ''].join('\u001f');
}

function d1(db: DatabaseSync): D1Database {
  const statement = (sql: string, values: unknown[] = []) => ({
    bind: (...bound: unknown[]) => statement(sql, bound),
    first: async () => (db.prepare(sql).get(...(values as never[])) ?? null) as never,
    all: async () => ({ results: db.prepare(sql).all(...(values as never[])) }),
    run: async () => {
      const r = db.prepare(sql).run(...(values as never[]));
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (stmts: unknown[]) => {
      const out: unknown[] = [];
      try {
        db.exec('BEGIN');
        for (const s of stmts as { run(): Promise<unknown> }[]) out.push(await s.run());
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return out;
    },
  } as unknown as D1Database;
}

let dir = '';
let db: DatabaseSync;
let ownerRow: { id: number };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-repair-'));
  db = new DatabaseSync(path.join(dir, 'test.sqlite'));
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT);
    INSERT INTO users (email) VALUES ('admin@example.com');
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER, entity TEXT, entity_id INTEGER, invoice_id INTEGER,
      action TEXT, before_json TEXT, after_json TEXT, at TEXT, actor TEXT,
      prev_hash TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL DEFAULT '', hash_input TEXT
    );
    CREATE TABLE audit_lease (owner_id INTEGER PRIMARY KEY, token TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER, number TEXT, issue_date TEXT,
      due_date TEXT, status TEXT, customer_json TEXT, note TEXT, created_at TEXT, updated_at TEXT,
      revision INTEGER NOT NULL DEFAULT 1, issued_at TEXT, issued_by TEXT, issued_hash TEXT, issued_pdf_key TEXT
    );
  `);
  ownerRow = db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number };
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function insertLegacyChain() {
  const owner = ownerRow.id;
  const at1 = '2026-01-01T00:00:00.000Z';
  const at2 = '2026-01-02T00:00:00.000Z';
  // row1: legacy create invoice id=10
  const in1 = idless('', owner, 'invoice', 'create', at1, 'admin@example.com', null, '{"number":"A"}');
  const h1 = sha(in1);
  db.prepare('INSERT INTO audit_log (owner_id, entity, entity_id, invoice_id, action, before_json, after_json, at, actor, prev_hash, hash, hash_input) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(owner, 'invoice', 10, 10, 'create', null, '{"number":"A"}', at1, 'admin@example.com', '', h1, in1);
  // row2: normal update (hash_input null), chained to h1
  const in2 = withIds(h1, owner, 'invoice', 10, 10, 'update', at2, 'admin@example.com', '{"number":"A"}', '{"number":"B"}');
  const h2 = sha(in2);
  db.prepare('INSERT INTO audit_log (owner_id, entity, entity_id, invoice_id, action, before_json, after_json, at, actor, prev_hash, hash, hash_input) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(owner, 'invoice', 10, 10, 'update', '{"number":"A"}', '{"number":"B"}', at2, 'admin@example.com', h1, h2, null);
  return { owner, h1, h2 };
}

describe('旧形式監査行の修復', () => {
  it('旧形式行を直すと legacyIds から消え、連鎖全体が通る', async () => {
    const { owner } = insertLegacyChain();
    const db1 = d1(db);
    const before = await verifyAuditChainDetailed(db1, owner);
    expect(before.brokenId).toBeNull();
    expect(before.legacyIds).toHaveLength(1);

    const result = await repairLegacyAuditChain(db1, owner);
    expect(result.brokenId).toBeNull();
    expect(result.repaired).toBeGreaterThanOrEqual(1);

    const after = await verifyAuditChainDetailed(db1, owner);
    expect(after.brokenId).toBeNull();
    expect(after.legacyIds).toEqual([]);
  });

  it('修復後にIDを書き換えると検出できる', async () => {
    const { owner } = insertLegacyChain();
    const db1 = d1(db);
    await repairLegacyAuditChain(db1, owner);
    const row = db.prepare('SELECT id FROM audit_log ORDER BY id LIMIT 1').get() as { id: number };
    db.prepare('UPDATE audit_log SET entity_id = 999 WHERE id = ?').run(row.id);
    const after = await verifyAuditChainDetailed(db1, owner);
    expect(after.brokenId).toBe(row.id);
  });

  it('壊れた行があるときは直さず、その行を返す', async () => {
    const { owner } = insertLegacyChain();
    const db1 = d1(db);
    const row = db.prepare('SELECT id FROM audit_log ORDER BY id LIMIT 1').get() as { id: number };
    db.prepare("UPDATE audit_log SET action = 'tampered' WHERE id = ?").run(row.id);
    const result = await repairLegacyAuditChain(db1, owner);
    expect(result.repaired).toBe(0);
    expect(result.brokenId).toBe(row.id);
  });

  it('プレビューは直す行数と影響範囲を返し、何も書かない', async () => {
    const { owner } = insertLegacyChain();
    const db1 = d1(db);
    const before = (await verifyAuditChainDetailed(db1, owner)).repairPreview;
    // 旧形式1行、範囲は両行（後続の hash も組み直す）。
    expect(before.brokenId).toBeNull();
    expect(before.legacyCount).toBe(1);
    expect(before.affectedCount).toBe(2);
    expect(before.fromId).toBe(1);
    expect(before.toId).toBe(2);
    // プレビューでは何も変わらない。
    const verified = await verifyAuditChainDetailed(db1, owner);
    expect(verified.legacyIds).toHaveLength(1);
  });

  it('壊れた行があるときプレビューは直さないことを伝え、修復もしない', async () => {
    const { owner } = insertLegacyChain();
    const db1 = d1(db);
    const row = db.prepare('SELECT id FROM audit_log ORDER BY id LIMIT 1').get() as { id: number };
    db.prepare("UPDATE audit_log SET action = 'tampered' WHERE id = ?").run(row.id);
    const preview = (await verifyAuditChainDetailed(db1, owner)).repairPreview;
    expect(preview.brokenId).toBe(row.id);
    expect(preview.affectedCount).toBe(0);
    expect(preview.fromId).toBeNull();
    const result = await repairLegacyAuditChain(db1, owner);
    expect(result.repaired).toBe(0);
    expect(result.brokenId).toBe(row.id);
  });

  it('旧形式が無ければプレビューも直すものは0', async () => {
    const owner = ownerRow.id;
    const preview = (await verifyAuditChainDetailed(d1(db), owner)).repairPreview;
    expect(preview).toEqual({ brokenId: null, legacyCount: 0, affectedCount: 0, fromId: null, toId: null });
  });

  it('書き出し用取得は範囲をすべて返し、範囲なしでは空', async () => {
    const { owner } = insertLegacyChain();
    const db1 = d1(db);
    const preview = (await verifyAuditChainDetailed(db1, owner)).repairPreview;
    const rows = await listRepairAuditExport(db1, owner, preview);
    // 書き直す2行がすべて入り、古い順である。
    expect(rows.map((r) => r.id)).toEqual([1, 2]);
    // 範囲が無ければ空。
    expect(await listRepairAuditExport(db1, owner, { fromId: null, toId: null })).toEqual([]);
    // 壊れた行があるときプレビューは範囲なしなので、書き出しも空（直さない条件と同じ）。
    const row = db.prepare('SELECT id FROM audit_log ORDER BY id LIMIT 1').get() as { id: number };
    db.prepare("UPDATE audit_log SET action = 'tampered' WHERE id = ?").run(row.id);
    const brokenPreview = (await verifyAuditChainDetailed(db1, owner)).repairPreview;
    expect(brokenPreview.affectedCount).toBe(0);
    expect(await listRepairAuditExport(db1, owner, brokenPreview)).toEqual([]);
  });

  it('旧形式が無ければ直す行はない', async () => {
    const owner = ownerRow.id;
    const at = '2026-01-01T00:00:00.000Z';
    const input = withIds('', owner, 'invoice', 5, 5, 'create', at, null, null, '{}');
    db.prepare('INSERT INTO audit_log (owner_id, entity, entity_id, invoice_id, action, before_json, after_json, at, actor, prev_hash, hash, hash_input) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(owner, 'invoice', 5, 5, 'create', null, '{}', at, null, '', sha(input), input);
    const result = await repairLegacyAuditChain(d1(db), owner);
    expect(result).toEqual({ repaired: 0, brokenId: null });
  });
});

describe('残った PDF の検出（ローカル版）', () => {
  it('DBに無いファイルだけを検出し、削除できる。DBにあるファイルは消さない', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-'));
    try {
      // openDb は server/db が作る。schema を最小で作って repo を使う。
      const testDb = openDbLocal(root);
      const kept = path.join(root, 'issued', '1', 'keep.pdf');
      const orphan = path.join(root, 'issued', '1', 'gone.pdf');
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.writeFileSync(kept, '%PDF kept');
      fs.writeFileSync(orphan, '%PDF orphan');
      testDb.prepare('INSERT INTO invoices (number, issue_date, due_date, customer_json, note, created_at, updated_at, issued_pdf_key) VALUES (?,?,?,?,?,?,?,?)')
        .run('INV-1', '2026-01-01', '2026-01-02', '{}', '', '2026-01-01', '2026-01-01', 'issued/1/keep.pdf');

      testDb.prepare("UPDATE invoices SET issued_at = '2026-01-01T00:00:00.000Z' WHERE issued_pdf_key = 'issued/1/keep.pdf'").run();

      const scan = scanOrphanPdfs(root, testDb as never);

      expect(scan.orphans).toEqual(['issued/1/gone.pdf']);
      expect(scan.entries).toHaveLength(1);
      // 最終発行が古いので消せる判定になる。
      expect(scan.entries[0]?.eligible).toBe(true);

      expect(deleteOrphanPdf(root, testDb as never, 'issued/1/gone.pdf')).toBe(true);
      expect(fs.existsSync(orphan)).toBe(false);
      expect(deleteOrphanPdf(root, testDb as never, 'issued/1/keep.pdf')).toBe(false);
      expect(fs.existsSync(kept)).toBe(true);
      expect(deleteOrphanPdf(root, testDb as never, '../outside.pdf')).toBe(false);
      // PDF でないキーは、監査画面で見た「残ったPDF」とは言えないため消さない。
      const note = path.join(root, 'issued', '1', 'note.txt');
      fs.writeFileSync(note, 'note');
      expect(deleteOrphanPdf(root, testDb as never, 'issued/1/note.txt')).toBe(false);
      expect(fs.existsSync(note)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('最終発行から90日経っていない残件は検出だけして消さず、理由を返す', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-young-'));
    try {
      const testDb = openDbLocal(root);
      const young = path.join(root, 'issued', '1', 'young.pdf');
      fs.mkdirSync(path.dirname(young), { recursive: true });
      fs.writeFileSync(young, '%PDF young');
      const now = new Date().toISOString();
      testDb.prepare('INSERT INTO invoices (number, issue_date, due_date, customer_json, note, created_at, updated_at, issued_pdf_key, issued_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run('INV-2', '2026-01-01', '2026-01-02', '{}', '', now, now, 'issued/1/keep.pdf', now);

      const scan = scanOrphanPdfs(root, testDb as never);
      expect(scan.orphans).toEqual(['issued/1/young.pdf']);
      expect(scan.entries).toHaveLength(1);
      expect(scan.entries[0]?.eligible).toBe(false);
      expect(scan.entries[0]?.reason).toContain('90日');

      expect(deleteOrphanPdf(root, testDb as never, 'issued/1/young.pdf')).toBe(false);
      expect(fs.existsSync(young)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function openDbLocal(dirPath: string) {
  // server/db.ts の openDb を直接使う（テスト用に薄く包むだけ）。
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return openLocalDb(dirPath);
}
