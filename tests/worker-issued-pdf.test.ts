import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import * as repo from '../worker/repo';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 発行時の PDF スナップショット（issue #12）。
 * ブラウザ（Browser Rendering）はテストで使えないので、`renderPdf` だけ差し替える。
 */

const renderState = vi.hoisted(() => ({ count: 0, htmls: [] as string[] }));

vi.mock('../worker/pdf', () => ({
  PdfUnavailableError: class PdfUnavailableError extends Error {},
  renderPdf: async (html: string) => {
    renderState.count += 1;
    renderState.htmls.push(html);
    return new TextEncoder().encode(`%PDF-fake-${renderState.count}`);
  },
}));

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

let dir = '';
let db: DatabaseSync;
let database: D1Database;
let cookie = '';
let store: Map<string, Uint8Array>;

beforeEach(async () => {
  renderState.count = 0;
  renderState.htmls = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-issued-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  store = new Map();

  const owner = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
  const context = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  cookie = (await sessionCookie(context, owner)).split(';')[0] ?? '';
  // 発行元の会社名が空だと発行できない（issue #109）。通常のテストは設定済みで始める。
  await request('/api/settings', { method: 'PUT', body: JSON.stringify({ company_name: 'テスト事務所' }) });
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function env(): Env {
  return {
    DB: database,
    ASSETS_KV: {
      get: async (key: string) => store.get(key)?.slice() ?? null,
      put: async (key: string, value: Uint8Array) => {
        store.set(key, new Uint8Array(value));
      },
      delete: async (key: string) => {
        store.delete(key);
      },
      list: async (opts?: { prefix?: string; cursor?: string }) => ({
        keys: [...store.keys()]
          .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
          .map((name) => ({ name })),
        list_complete: true,
      }),
    },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

function request(pathname: string, init: RequestInit = {}) {
  return app.request(
    `https://invoice.example.com${pathname}`,
    { ...init, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) } },
    env(),
  );
}

async function readyInvoice(): Promise<{ id: number; number: string }> {
  const created = (await (await request('/api/invoices', { method: 'POST' })).json()) as {
    id: number;
    number: string;
  };
  await request(`/api/invoices/${created.id}`, {
    method: 'PUT',
    body: JSON.stringify({
      number: created.number,
      issue_date: '2026-12-08',
      customer: { name: '株式会社テスト', honorific: '御中' },
      lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10_000, tax_rate: 10 }],
    }),
  });
  return created;
}

function invoiceRow(id: number) {
  return db.prepare('SELECT status, issued_at, issued_by, issued_hash, issued_pdf_key FROM invoices WHERE id = ?').get(id) as unknown as {
    status: string;
    issued_at: string | null;
    issued_by: string | null;
    issued_hash: string | null;
    issued_pdf_key: string | null;
  };
}

describe('発行時のスナップショット', () => {
  it('発行すると日時・発行者・ハッシュ・KV のキーを残す', async () => {
    const invoice = await readyInvoice();
    const response = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()))).toBe('%PDF-fake-1');

    const row = invoiceRow(invoice.id);
    expect(row.status).toBe('issued');
    expect(row.issued_at).not.toBeNull();
    expect(row.issued_by).toBe('admin@example.com');
    expect(row.issued_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.issued_pdf_key).toBe(`issued/1/${invoice.id}/${row.issued_hash}.pdf`);
    expect(store.has(row.issued_pdf_key!)).toBe(true);

    const audit = db.prepare("SELECT action, after_json FROM audit_log WHERE action = 'issue'").get() as unknown as {
      action: string;
      after_json: string;
    };
    expect(audit).toBeTruthy();
    expect(JSON.parse(audit.after_json).hash).toBe(row.issued_hash);
  });

  it('再出力は保存済みの PDF をそのまま返す（内容を書き換えても変わらない）', async () => {
    const invoice = await readyInvoice();
    const first = new Uint8Array(await (await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).arrayBuffer());
    expect(renderState.count).toBe(1);

    // 発行後に DB を直接書き換える（通常の API では不変ロックでできない）。
    db.prepare("UPDATE invoices SET note = 'あとから書き換え' WHERE id = ?").run(invoice.id);

    const second = new Uint8Array(await (await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).arrayBuffer());
    expect(renderState.count).toBe(1);
    expect(second).toEqual(first);
  });

  it('?reissue=1 なら作り直して新しい版として保存する（古い版も残る）', async () => {
    const invoice = await readyInvoice();
    await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    const first = invoiceRow(invoice.id);

    const response = await request(`/api/invoices/${invoice.id}/pdf?reissue=1`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(renderState.count).toBe(2);

    const second = invoiceRow(invoice.id);
    expect(second.issued_hash).not.toBe(first.issued_hash);
    expect(store.has(first.issued_pdf_key!)).toBe(true);
    expect(store.has(second.issued_pdf_key!)).toBe(true);

    const actions = db.prepare("SELECT action FROM audit_log WHERE entity = 'invoice' ORDER BY id").all() as unknown as {
      action: string;
    }[];
    expect(actions.filter((row) => row.action === 'issue').length).toBe(2);
  });

  it('発行済みの Excel は発行時の会社情報と振込先で固定される', async () => {
    await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        company_name: '発行時の会社',
        bank_info: '発行時の銀行 本店 普通 111',
        registration_no: 'T1234567890122',
      }),
    });
    const invoice = await readyInvoice();
    expect((await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).status).toBe(200);

    const saved = db
      .prepare('SELECT issued_settings_json FROM invoices WHERE id = ?')
      .get(invoice.id) as unknown as { issued_settings_json: string | null };
    expect(JSON.parse(saved.issued_settings_json ?? '{}')).toMatchObject({
      company_name: '発行時の会社',
      bank_info: '発行時の銀行 本店 普通 111',
    });

    // 発行後に設定を変えても、発行済み請求書の Excel は発行時の内容のまま。
    await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        company_name: '変更後の会社',
        bank_info: '変更後の銀行 支店 普通 999',
        registration_no: 'T2982642521100',
      }),
    });
    const response = await request(`/api/invoices/${invoice.id}/xlsx`);
    expect(response.status).toBe(200);
    const sheet = new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()));
    expect(sheet).toContain('発行時の会社');
    expect(sheet).toContain('発行時の銀行 本店 普通 111');
    expect(sheet).toContain('T1234567890122');
    expect(sheet).not.toContain('変更後の会社');
    expect(sheet).not.toContain('変更後の銀行');
  });

  it('日本語の請求書番号でも PDF をダウンロードできる（filename= は ASCII、日本語は filename*）', async () => {
    const invoice = await readyInvoice();
    const saved = await request(`/api/invoices/${invoice.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        number: '第1号',
        issue_date: '2026-12-08',
        customer: { name: '株式会社テスト', honorific: '御中' },
        lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10_000, tax_rate: 10 }],
      }),
    });
    expect(saved.status).toBe(200);

    const response = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(200);
    const disposition = response.headers.get('content-disposition') ?? '';
    const fallback = /filename="([^"]*)"/.exec(disposition)?.[1] ?? '';
    expect(fallback).toMatch(/^[\x20-\x7e]+$/);
    expect(disposition).toContain(encodeURIComponent('請求書_第1号_株式会社テスト.pdf'));
  });

  it('発行済みのプレビューは発行時の設定を使い、下書きは現在の設定を使う', async () => {
    await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ company_name: '発行時の会社', bank_info: '発行時の銀行' }),
    });
    const invoice = await readyInvoice();
    expect((await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).status).toBe(200);
    await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ company_name: '変更後の会社', bank_info: '変更後の銀行' }),
    });
    const body = {
      number: invoice.number,
      issue_date: '2026-12-08',
      customer: { name: '株式会社テスト', honorific: '御中' },
      lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10_000, tax_rate: 10 }],
    };

    const issuedPreview = (await (
      await request('/api/invoices/preview', {
        method: 'POST',
        body: JSON.stringify({ ...body, invoice_id: invoice.id }),
      })
    ).json()) as { html: string };
    expect(issuedPreview.html).toContain('発行時の会社');
    expect(issuedPreview.html).not.toContain('変更後の会社');

    const draftPreview = (await (
      await request('/api/invoices/preview', { method: 'POST', body: JSON.stringify(body) })
    ).json()) as { html: string };
    expect(draftPreview.html).toContain('変更後の会社');
  });

  it('発行済み PDF が KV から消えていたら、発行時の設定で作り直しスナップショットを保つ', async () => {
    await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ company_name: '発行時の会社', bank_info: '発行時の銀行' }),
    });
    const invoice = await readyInvoice();
    expect((await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).status).toBe(200);
    const issued = invoiceRow(invoice.id);
    store.delete(issued.issued_pdf_key!);

    await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ company_name: '変更後の会社', bank_info: '変更後の銀行' }),
    });
    const response = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(200);
    const html = renderState.htmls.at(-1) ?? '';
    expect(html).toContain('発行時の会社');
    expect(html).not.toContain('変更後の会社');
    const saved = db
      .prepare('SELECT issued_settings_json FROM invoices WHERE id = ?')
      .get(invoice.id) as unknown as { issued_settings_json: string | null };
    expect(JSON.parse(saved.issued_settings_json ?? '{}')).toMatchObject({ company_name: '発行時の会社' });
  });

  it('発行前の下書きの Excel は現在の設定を使う', async () => {
    const invoice = await readyInvoice();
    await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ company_name: '現在の会社', bank_info: '現在の銀行 本店 普通 222' }),
    });

    const response = await request(`/api/invoices/${invoice.id}/xlsx`);
    expect(response.status).toBe(200);
    const sheet = new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()));
    expect(sheet).toContain('現在の会社');
    expect(sheet).toContain('現在の銀行 本店 普通 222');
  });

  it('発行元の会社名が空なら発行しない（#109）', async () => {
    await request('/api/settings', { method: 'PUT', body: JSON.stringify({ company_name: '' }) });
    const invoice = await readyInvoice();

    const response = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });

    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain('会社名');
    // 描画まで進んでいない（無料枠も消費しない）。
    expect(renderState.count).toBe(0);
    const row = invoiceRow(invoice.id);
    expect(row.status).toBe('draft');
    expect(row.issued_pdf_key).toBeNull();
  });

  it('同じ issued_hash を条件にした再発行は片方だけ成功する（#116）', async () => {
    const invoice = await readyInvoice();
    expect((await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).status).toBe(200);
    const before = invoiceRow(invoice.id);
    const hash = before.issued_hash!;
    const ownerId = Number((db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number }).id);

    await repo.markIssued(database, ownerId, invoice.id, { hash: 'h-new-1', key: 'k1' }, before.revision, {
      requireDraft: false,
      expectedIssuedHash: hash,
    });

    // 同じ（古い）hash を条件にした2本目は、revision が同じでも通らない。
    await expect(
      repo.markIssued(database, ownerId, invoice.id, { hash: 'h-new-2', key: 'k2' }, before.revision, {
        requireDraft: false,
        expectedIssuedHash: hash,
      }),
    ).rejects.toThrow(repo.InvoiceConflictError);

    // 先に成功した側のハッシュが残る（後勝ちで上書きされない）。
    expect(invoiceRow(invoice.id).issued_hash).toBe('h-new-1');
  });

  it('発行が先にリースを取ったら、途中で始めた孤児削除は正規PDFを消せない（P1-02）', async () => {
    const invoice = await readyInvoice();
    const ownerId = Number((db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number }).id);
    const key = `issued/${ownerId}/${invoice.id}/${'a'.repeat(64)}.pdf`;
    const before = (await repo.getInvoice(database, ownerId, invoice.id))!;
    const kv = {
      list: async () => ({
        keys: [...store.keys()].filter((name) => name.startsWith(`issued/${ownerId}/`)).map((name) => ({ name })),
        list_complete: true,
      }),
      delete: async (name: string) => { store.delete(name); },
    };

    // 発行の再現: `store`（リースの中で KV に置く）の中で孤児削除を始める。
    // 旧実装では置く作業がリースの外にあったため、削除がこの間に割り込めた。
    // 新実装では削除はリースが空くまで待つので、登録済みとして判定され消えない。
    let deleting: Promise<{ deleted: string[] }> | undefined;
    await repo.markIssued(database, ownerId, invoice.id, { hash: 'a'.repeat(64), key }, before.revision ?? 1, {
      requireDraft: true,
      store: async () => {
        store.set(key, new TextEncoder().encode('%PDF-issued'));
        deleting = repo.deleteOrphanPdfs(kv, database, ownerId, [key]);
      },
      discard: async () => { store.delete(key); },
    });
    const swept = await deleting!;

    expect(swept.deleted).not.toContain(key);
    const row = invoiceRow(invoice.id);
    expect(row.issued_pdf_key).toBe(key);
    expect(new TextDecoder().decode(store.get(key)!)).toBe('%PDF-issued');
  });

  it('孤児削除が先にリースを取ったら、発行はその後に置いて登録するので消えたファイルへ登録しない（P1-02）', async () => {
    const invoice = await readyInvoice();
    const ownerId = Number((db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number }).id);
    const key = `issued/${ownerId}/${invoice.id}/${'b'.repeat(64)}.pdf`;
    const before = (await repo.getInvoice(database, ownerId, invoice.id))!;
    // 90日ルールでは最終発行から90日以上経ったものしか削除できないため、古い発行日にする。
    db.prepare('UPDATE invoices SET issued_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', invoice.id);
    // 削除対象の残骸として先に置いておく。
    store.set(key, new TextEncoder().encode('%PDF-stale'));

    // 削除の `delete`（リースの中）の中で発行を始める。発行はリースを待ってから
    // 置き直し登録するので、DB のキーに対応するファイルが必ず存在する。
    let issuing: Promise<void> | undefined;
    const swept = await repo.deleteOrphanPdfs(
      {
        list: async () => ({
          keys: [...store.keys()].filter((name) => name.startsWith(`issued/${ownerId}/`)).map((name) => ({ name })),
          list_complete: true,
        }),
        delete: async (name: string) => {
          store.delete(name);
          issuing = repo.markIssued(database, ownerId, invoice.id, { hash: 'b'.repeat(64), key }, before.revision ?? 1, {
            requireDraft: true,
            store: async () => { store.set(key, new TextEncoder().encode('%PDF-issued')); },
            discard: async () => { store.delete(key); },
          });
        },
      },
      database,
      ownerId,
      [key],
    );
    expect(swept.deleted).toContain(key);
    await issuing!;

    const row = invoiceRow(invoice.id);
    expect(row.issued_pdf_key).toBe(key);
    expect(new TextDecoder().decode(store.get(key)!)).toBe('%PDF-issued');
  });

  it('孤児削除の途中でリースを奪われたら、KV を消さずに止まる', async () => {
    const invoice = await readyInvoice();
    const ownerId = Number((db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number }).id);
    const key = `issued/${ownerId}/${invoice.id}/${'d'.repeat(64)}.pdf`;
    // 90日ルールでは最終発行から90日以上経ったものしか削除できないため、古い発行日にする。
    db.prepare('UPDATE invoices SET issued_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', invoice.id);
    store.set(key, new TextEncoder().encode('%PDF-stale'));
    let listed = false;
    const deleted: string[] = [];

    await expect(
      repo.deleteOrphanPdfs(
        {
          list: async () => {
            if (!listed) {
              listed = true;
              // 一覧の後に TTL 切れで別の操作がリースを取った状況を作る。
              db.prepare("UPDATE audit_lease SET token = 'stolen', expires_at = ? WHERE owner_id = ?").run(
                Date.now() + 10_000,
                ownerId,
              );
            }
            return {
              keys: [...store.keys()].filter((name) => name.startsWith(`issued/${ownerId}/`)).map((name) => ({ name })),
              list_complete: true,
            };
          },
          delete: async (name: string) => {
            deleted.push(name);
            store.delete(name);
          },
        },
        database,
        ownerId,
        [key],
      ),
    ).rejects.toBeInstanceOf(repo.AuditLeaseLostError);

    expect(deleted).toEqual([]);
    expect(store.has(key)).toBe(true);
  });

  it('登録に失敗したら、リースの中で置いたPDFを消す（P1-02）', async () => {
    const invoice = await readyInvoice();
    const ownerId = Number((db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number }).id);
    const key = `issued/${ownerId}/${invoice.id}/${'c'.repeat(64)}.pdf`;

    // 存在しない revision を渡すと登録が競合で失敗する。
    await expect(
      repo.markIssued(database, ownerId, invoice.id, { hash: 'c'.repeat(64), key }, 9999, {
        requireDraft: true,
        store: async () => { store.set(key, new TextEncoder().encode('%PDF-issued')); },
        discard: async () => { store.delete(key); },
      }),
    ).rejects.toThrow(repo.InvoiceConflictError);
    expect(store.has(key)).toBe(false);
    expect(invoiceRow(invoice.id).issued_pdf_key).toBeNull();
  });

  it('宛名が空なら発行しない', async () => {
    const created = (await (await request('/api/invoices', { method: 'POST' })).json()) as { id: number };
    const response = await request(`/api/invoices/${created.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(400);
    expect(renderState.count).toBe(0);
  });
});
