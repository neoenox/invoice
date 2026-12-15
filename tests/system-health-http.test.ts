import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { createFirstAdmin, createUser } from '../worker/users';
import { app as workerApp } from '../worker/worker';
import { createApp } from '../server/app';

/**
 * 新しい状態確認・修復・PDF削除APIのHTTPテスト。
 *
 * - Worker版: 管理者だけが使えること、旧形式の検出と修復、残ったPDFの検出と削除が
 *   画面のAPI（src/api.ts が叩くパス）から実際に通ること。
 * - ローカル版: 認証なし（単一ユーザー）のため管理者可否は無いが、残ったPDFの
 *   検出と削除がHTTPから通ること。監査修復は未対応（404）。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const PASSWORD = 'Zx9-torikae-2026';

type SQLValue = string | number | bigint | null | Uint8Array;

function d1(db: DatabaseSync): D1Database {
  const statement = (sql: string, values: SQLValue[]) => ({
    bind: (...bound: unknown[]) => statement(sql, bound as SQLValue[]),
    first: async <T,>() => (db.prepare(sql).get(...values) as T | undefined) ?? null,
    all: async <T,>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => {
      const result = db.prepare(sql).run(...values);
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    batch: async (statements: { run: () => Promise<unknown> }[]) => {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const entry of statements) results.push(await entry.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

interface HealthBody {
  audit: { supported: boolean; brokenId?: number | null; legacyIds?: number[]; detail?: string };
  orphanPdfs: string[];
  orphanPdfError?: string;
}

// ---------- Worker版 ----------

let dir = '';
let db: DatabaseSync;
let database: D1Database;
let adminId: number;
let adminCookie: string;
let memberCookie: string;
let kv: Map<string, string>;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-health-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  kv = new Map();

  adminId = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
  const memberId = await createUser(database, PASSWORD_PEPPER, 'member@example.com', PASSWORD, 'user', 'active');

  const secret = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  adminCookie = (await sessionCookie(secret, adminId)).split(';')[0] ?? '';
  memberCookie = (await sessionCookie(secret, memberId)).split(';')[0] ?? '';
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function env(): Env {
  return {
    DB: database,
    ASSETS_KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: unknown) => { kv.set(key, String(value)); },
      delete: async (key: string) => { kv.delete(key); },
      list: async (opts?: { prefix?: string }) => ({
        keys: [...kv.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

function request(path: string, cookie: string, init: RequestInit = {}) {
  return workerApp.request(
    `https://invoice.example.com${path}`,
    { ...init, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) } },
    env(),
  );
}

/** 作成監査行を旧形式（IDなし入力）へ戻す。worker-audit.test.ts と同じ再現方法。 */
async function downgradeCreateRowToLegacy(invoiceId: number): Promise<number> {
  const row = db
    .prepare("SELECT id, prev_hash, at, actor, before_json, after_json FROM audit_log WHERE action = 'create' AND entity_id = ? ORDER BY id DESC LIMIT 1")
    .get(invoiceId) as unknown as { id: number; prev_hash: string; at: string; actor: string | null; before_json: string | null; after_json: string | null };
  const legacyInput = [row.prev_hash, String(adminId), 'invoice', '', '', 'create', row.before_json ?? '', row.after_json ?? '', row.at, row.actor ?? ''].join('\u001f');
  const legacyHash = createHash('sha256').update(legacyInput).digest('hex');
  db.prepare('UPDATE audit_log SET hash = ?, hash_input = ? WHERE id = ?').run(legacyHash, legacyInput, row.id);
  return row.id;
}

describe('Worker版 新API: 管理者だけが使える', () => {
  it('health / repair / cleanup は一般ユーザーでは403、未ログインでは401', async () => {
    expect((await request('/api/system/health', memberCookie)).status).toBe(403);
    expect((await request('/api/audit/repair', memberCookie, { method: 'POST' })).status).toBe(403);
    expect((await request('/api/orphan-pdfs/cleanup', memberCookie, { method: 'POST', body: '{}' })).status).toBe(403);

    expect((await request('/api/system/health', '')).status).toBe(401);
    expect((await request('/api/audit/repair', '', { method: 'POST' })).status).toBe(401);
    expect((await request('/api/orphan-pdfs/cleanup', '', { method: 'POST', body: '{}' })).status).toBe(401);

    // 管理者は通る（空の状態）。
    const health = (await (await request('/api/system/health', adminCookie)).json()) as HealthBody;
    expect(health.audit.supported).toBe(true);
    expect(health.audit.brokenId).toBeNull();
    expect(health.audit.legacyIds).toEqual([]);
    expect(health.orphanPdfs).toEqual([]);
  });
});

describe('Worker版 新API: 旧形式の検出と修復（画面のAPI経由）', () => {
  it('healthで旧形式を示し、repairで直し、healthで消えたことを確認する', async () => {
    const invoice = (await (await request('/api/invoices', adminCookie, { method: 'POST' })).json()) as { id: number };
    const legacyId = await downgradeCreateRowToLegacy(invoice.id);

    const before = (await (await request('/api/system/health', adminCookie)).json()) as HealthBody;
    expect(before.audit.brokenId).toBeNull();
    expect(before.audit.legacyIds).toContain(legacyId);

    // 一般ユーザーは直せない。
    expect((await request('/api/audit/repair', memberCookie, { method: 'POST' })).status).toBe(403);

    const repaired = (await (await request('/api/audit/repair', adminCookie, { method: 'POST' })).json()) as {
      repaired: number; brokenId: number | null; audit: { brokenId: number | null; legacyIds: number[] };
    };
    expect(repaired.brokenId).toBeNull();
    expect(repaired.repaired).toBeGreaterThanOrEqual(1);
    expect(repaired.audit.legacyIds).toEqual([]);

    const after = (await (await request('/api/system/health', adminCookie)).json()) as HealthBody;
    expect(after.audit.brokenId).toBeNull();
    expect(after.audit.legacyIds).toEqual([]);

    // 修復後はID改ざんを検出できる（healthで壊れとして出る）。
    const fakeId = invoice.id + 9999;
    db.prepare('UPDATE audit_log SET entity_id = ?, invoice_id = ? WHERE id = ?').run(fakeId, fakeId, legacyId);
    const tampered = (await (await request('/api/system/health', adminCookie)).json()) as HealthBody;
    expect(tampered.audit.brokenId).toBe(legacyId);

    // 壊れた行があるときはrepairで直さず、その行を返す。
    const refused = (await (await request('/api/audit/repair', adminCookie, { method: 'POST' })).json()) as {
      repaired: number; brokenId: number | null;
    };
    expect(refused.repaired).toBe(0);
    expect(refused.brokenId).toBe(legacyId);
  });
});

describe('Worker版 新API: 残ったPDFの検出と削除（画面のAPI経由）', () => {
  it('healthで検出し、cleanupで見た分だけ削除する。DB登録済みと他所有者は消さない', async () => {
    const invoice = (await (await request('/api/invoices', adminCookie, { method: 'POST' })).json()) as { id: number };
    const kept = `issued/${adminId}/${invoice.id}/kept.pdf`;
    const gone = `issued/${adminId}/${invoice.id}/gone.pdf`;
    const otherOwner = `issued/999999/${invoice.id}/other.pdf`;
    kv.set(kept, '%PDF kept');
    kv.set(gone, '%PDF gone');
    kv.set(otherOwner, '%PDF other');
    kv.set(`image/${adminId}/logo.png`, 'png');
    db.prepare('UPDATE invoices SET issued_pdf_key = ? WHERE id = ?').run(kept, invoice.id);

    const before = (await (await request('/api/system/health', adminCookie)).json()) as HealthBody;
    expect(before.orphanPdfs).toEqual([gone]);

    // 一般ユーザーは削除できない。
    expect((await request('/api/orphan-pdfs/cleanup', memberCookie, { method: 'POST', body: '{}' })).status).toBe(403);
    expect(kv.has(gone)).toBe(true);

    // キー指定: 残件だけ消える。DB登録済み・他所有者は指定されても消えない。
    const specified = (await (await request('/api/orphan-pdfs/cleanup', adminCookie, {
      method: 'POST',
      body: JSON.stringify({ keys: [gone, kept, otherOwner] }),
    })).json()) as { orphans: string[]; deleted: string[] };
    expect(specified.deleted).toEqual([gone]);
    expect(kv.has(gone)).toBe(false);
    expect(kv.has(kept)).toBe(true);
    expect(kv.has(otherOwner)).toBe(true);

    // 見たときには無かった残件は消えない。画面は見たキーを渡すので、再読込後に渡されることになる。
    const gone2 = `issued/${adminId}/${invoice.id}/gone2.pdf`;
    kv.set(gone2, '%PDF gone2');
    const unseen = (await (await request('/api/orphan-pdfs/cleanup', adminCookie, { method: 'POST', body: JSON.stringify({ keys: [before.orphanPdfs[0]] }) })).json()) as {
      orphans: string[]; deleted: string[];
    };
    expect(unseen.deleted).toEqual([]);
    expect(kv.has(gone2)).toBe(true);

    const seen = (await (await request('/api/system/health', adminCookie)).json()) as HealthBody;
    const removed = (await (await request('/api/orphan-pdfs/cleanup', adminCookie, { method: 'POST', body: JSON.stringify({ keys: seen.orphanPdfs }) })).json()) as {
      orphans: string[]; deleted: string[];
    };
    expect(removed.deleted).toEqual([gone2]);
    expect(kv.has(gone2)).toBe(false);
    expect(kv.has(kept)).toBe(true);

    const after = (await (await request('/api/system/health', adminCookie)).json()) as HealthBody;
    expect(after.orphanPdfs).toEqual([]);
  });
});

// ---------- ローカル版 ----------

let server: Server;
let localDb: DatabaseSync;
let base = '';
let dataDir = '';

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-health-local-'));
  const context = createApp(dataDir);
  localDb = context.db;
  server = context.app.listen(0, '127.0.0.1');
  const listening = Promise.withResolvers<void>();
  server.once('listening', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  localDb.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function post(url: string, body: unknown = {}) {
  return fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

describe('ローカル版 新API（HTTP・認証なし）', () => {
  it('healthで残ったPDFを検出し、cleanupで削除する。DB登録済みとフォルダ外は消さない', async () => {
    const created = (await (await post('/api/invoices')).json()) as { id: number };
    const keptRel = `issued/${created.id}/keep.pdf`;
    const goneRel = `issued/${created.id}/gone.pdf`;
    fs.mkdirSync(path.join(dataDir, 'issued', String(created.id)), { recursive: true });
    fs.writeFileSync(path.join(dataDir, keptRel), '%PDF kept');
    fs.writeFileSync(path.join(dataDir, goneRel), '%PDF gone');
    fs.writeFileSync(path.join(dataDir, 'outside.pdf'), '%PDF outside');
    localDb.prepare('UPDATE invoices SET issued_pdf_key = ? WHERE id = ?').run(keptRel, created.id);

    const health = (await (await fetch(`${base}/api/system/health`)).json()) as HealthBody;
    expect(health.audit.supported).toBe(false);
    expect(health.orphanPdfs).toEqual([goneRel]);

    const specified = (await (await post('/api/orphan-pdfs/cleanup', { keys: [goneRel, keptRel, '../outside.pdf'] })).json()) as {
      orphans: string[]; deleted: string[];
    };
    expect(specified.deleted).toEqual([goneRel]);
    expect(fs.existsSync(path.join(dataDir, goneRel))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, keptRel))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'outside.pdf'))).toBe(true);

    // 表記を変えた登録済みキーは消さない（issued/1//keep.pdf）。
    const slipped = await post('/api/orphan-pdfs/cleanup', { keys: [`issued/${created.id}//keep.pdf`] });
    expect(((await slipped.json()) as { deleted: string[] }).deleted).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, keptRel))).toBe(true);

    // 見たときには無かった残件は、キーを渡さなければ消えない。
    const gone2Rel = `issued/${created.id}/gone2.pdf`;
    fs.writeFileSync(path.join(dataDir, gone2Rel), '%PDF gone2');
    const nokey = (await (await post('/api/orphan-pdfs/cleanup', {})).json()) as { deleted: string[] };
    expect(nokey.deleted).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, gone2Rel))).toBe(true);
    const seenLocal = (await (await fetch(`${base}/api/system/health`)).json()) as HealthBody;
    const withKeys = (await (await post('/api/orphan-pdfs/cleanup', { keys: seenLocal.orphanPdfs })).json()) as { deleted: string[] };
    expect(withKeys.deleted).toEqual([gone2Rel]);
    expect(fs.existsSync(path.join(dataDir, gone2Rel))).toBe(false);

    const all = (await (await post('/api/orphan-pdfs/cleanup', { keys: [] })).json()) as { deleted: string[] };
    expect(all.deleted).toEqual([]);

    const after = (await (await fetch(`${base}/api/system/health`)).json()) as HealthBody;
    expect(after.orphanPdfs).toEqual([]);
  });

  it('監査修復はローカル版では未対応（404）', async () => {
    expect((await post('/api/audit/repair')).status).toBe(404);
  });

  it('管理者向け画面が開くよう /api/users は管理者を返し、/api/audit は空の一覧を返す', async () => {
    const users = (await (await fetch(`${base}/api/users`)).json()) as {
      me: number;
      isAdmin: boolean;
      users: { id: number; email: string; role: string; status: string }[];
    };
    expect(users.isAdmin).toBe(true);
    expect(users.users).toHaveLength(1);
    expect(users.users[0]?.email).toBe('local@localhost');
    expect(users.users[0]?.role).toBe('admin');
    expect(users.users[0]?.status).toBe('active');

    const audit = (await (await fetch(`${base}/api/audit`)).json()) as { rows: unknown[] };
    expect(audit.rows).toEqual([]);
  });
});
