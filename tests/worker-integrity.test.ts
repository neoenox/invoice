import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Invoice, InvoiceInput } from '../shared/types';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { AuditLeaseLostError, InvoiceConflictError, InvoiceLockedError, getInvoice, markIssued, saveInvoice, verifyAuditChain, withAuditLease } from '../worker/repo';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 請求書の整合性（issue #41 / #42 / #40）を実 DB（`node:sqlite`）で確かめる。
 *
 * - #41: 保存は revision 条件付き UPDATE。競合したら 409 で、内容も明細も変えない。
 *   revision を送らない旧クライアントでも、読んだ後に別の保存が入れば 409（TOCTOU を閉じる）。
 * - #42: 監査鎖は所有者単位のリースで read+write を直列化し、分岐を防ぐ。
 * - #40: 発行は描画前に読んだ revision が変わっていないときだけ確定する。
 *
 * 方式は `tests/worker-invoice-revision.test.ts` と同じ（D1 は最小アダプタで代用）。
 * batch は D1 と同じく「その connection でまとめて実行」なので、トランザクション中は
 * 一切 await しない（文の間で別の保存が割り込まないようにする）。
 */

const renderState = vi.hoisted(() => ({ count: 0, onRender: null as null | (() => Promise<void>) }));

vi.mock('../worker/pdf', () => ({
  PdfUnavailableError: class PdfUnavailableError extends Error {},
  renderPdf: async () => {
    renderState.count += 1;
    if (renderState.onRender) await renderState.onRender();
    return new TextEncoder().encode(`%PDF-fake-${renderState.count}`);
  },
}));

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const EMAIL = 'admin@example.com';
const PASSWORD = 'Zx9-torikae-2026';
const CONFLICT_MESSAGE = '他の場所で更新されています。画面を再読み込みしてください。';

type SQLValue = string | number | bigint | null | Uint8Array;

interface BoundStatement {
  sql: string;
  values: SQLValue[];
  run: () => Promise<unknown>;
}

/** D1 の `D1PreparedStatement` 互換（この経路で使う分だけ）。 */
function d1(db: DatabaseSync): D1Database {
  const execute = (sql: string, values: SQLValue[]) => {
    const result = db.prepare(sql).run(...values);
    return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
  };
  const statement = (sql: string, values: SQLValue[]) => ({
    sql,
    values,
    bind: (...bound: unknown[]) => statement(sql, bound as SQLValue[]),
    first: async <T,>() => (db.prepare(sql).get(...values) as T | undefined) ?? null,
    all: async <T,>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => execute(sql, values),
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    // 文を1つずつ await すると、その隙間に別の保存の batch が入ってトランザクションが
    // 入れ子になる。D1 と同じ「まとめて実行」にするため、ここでは同期実行する。
    batch: async (statements: BoundStatement[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((entry) => execute(entry.sql, entry.values));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

/**
 * `batch` に入る直前に、別の保存を1回だけ割り込ませる。
 * 「読んでから書くまで」の隙間に他の保存が入る状況（TOCTOU・並行保存）の再現。
 */
/**
 * `withAuditLease` がリースを取る直前に、別の保存を割り込ませる。
 * リース取得の INSERT を横取りするので、対抗の保存は先にリースを取り、本体は後から
 * 古い revision / 古いハッシュで書こうとして競合する（本来の並行状況に近い）。
 */
function withCompetingSave(database: D1Database, compete: () => Promise<unknown>): D1Database {
  let armed = true;
  return {
    prepare: (sql: string) => {
      if (armed && sql.includes('INSERT OR IGNORE INTO audit_lease')) {
        armed = false;
        return {
          bind: (...args: unknown[]) => ({
            run: async () => {
              await compete();
              return (database.prepare(sql) as unknown as { bind: (...values: unknown[]) => { run: () => Promise<unknown> } })
                .bind(...args)
                .run();
            },
          }),
        };
      }
      return database.prepare(sql);
    },
    batch: (statements: BoundStatement[]) =>
      (database.batch as unknown as (list: BoundStatement[]) => Promise<unknown[]>)(statements),
  } as unknown as D1Database;
}

let dir = '';
let db: DatabaseSync;
let database: D1Database;
let owner: number;
let cookie = '';
let kvStore: Map<string, Uint8Array>;
let kvDeleted: string[];
/** PDF を KV に置いた直後に呼ぶ（描画中に別のタブが保存した状況を作る）。 */
let onKvPut: (() => Promise<void>) | null;

beforeEach(async () => {
  renderState.count = 0;
  renderState.onRender = null;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-integrity-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  kvStore = new Map();
  kvDeleted = [];
  onKvPut = null;
  owner = (await createFirstAdmin(database, PASSWORD_PEPPER, EMAIL, PASSWORD))!;
  const context = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  cookie = (await sessionCookie(context, owner)).split(';')[0] ?? '';
  // 発行元の会社名が空だと発行できない（issue #109）。
  // この file は監査ログの行数を数えるので、API ではなく直接入れて監査を増やさない。
  db.prepare("INSERT OR REPLACE INTO user_settings (user_id, company_name) VALUES (?, 'テスト事務所')").run(owner);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function testEnv(): Env {
  return {
    DB: database,
    ASSETS_KV: {
      get: async (key: string) => kvStore.get(key)?.slice() ?? null,
      put: async (key: string, value: Uint8Array) => {
        kvStore.set(key, new Uint8Array(value));
        if (onKvPut) await onKvPut();
      },
      delete: async (key: string) => {
        kvDeleted.push(key);
        kvStore.delete(key);
      },
    },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

async function call(method: string, apiPath: string, body?: unknown): Promise<Response> {
  return app.request(
    `https://invoice.example.com${apiPath}`,
    {
      method,
      headers: body === undefined ? { Cookie: cookie } : { Cookie: cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    testEnv(),
  );
}

type InvoiceBody = Omit<InvoiceInput, 'lines'> & {
  revision?: number;
  lines: Omit<InvoiceInput['lines'][number], 'id'>[];
};

function invoiceBody(invoice: Invoice, overrides: Partial<InvoiceBody> = {}): InvoiceBody {
  return {
    number: invoice.number,
    issue_date: invoice.issue_date,
    due_date: invoice.due_date,
    status: invoice.status,
    customer: invoice.customer,
    note: invoice.note,
    lines: invoice.lines.map((line) => ({
      item_id: line.item_id,
      name: line.name,
      quantity_milli: line.quantity_milli,
      unit: line.unit,
      unit_price: line.unit_price,
      tax_rate: line.tax_rate,
    })),
    ...overrides,
  };
}

/** リポジトリ直呼び用の入力（status は保存されない）。 */
function invoiceInput(invoice: Invoice, overrides: Partial<InvoiceInput> = {}): InvoiceInput {
  return invoiceBody(invoice, overrides);
}

async function createDraft(): Promise<Invoice> {
  const response = await call('POST', '/api/invoices');
  expect(response.status).toBe(201);
  return (await response.json()) as Invoice;
}

const CUSTOMER = {
  name: '株式会社テスト',
  department: '',
  honorific: '御中',
  postal_code: '',
  address: '',
  email: '',
};

const LINE = { item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 };

/** 宛名と明細が入った下書き（PDF を出せる状態）を作る。 */
async function readyInvoice(): Promise<Invoice> {
  const invoice = await createDraft();
  const response = await call('PUT', `/api/invoices/${invoice.id}`, {
    ...invoiceBody(invoice, { customer: CUSTOMER, lines: [LINE] }),
    revision: invoice.revision ?? 1,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Invoice;
}

async function stored(id: number): Promise<Invoice> {
  const invoice = await getInvoice(database, owner, id);
  if (!invoice) throw new Error(`invoice ${id} not found`);
  return invoice;
}

function auditActions(): string[] {
  const rows = db.prepare('SELECT action FROM audit_log ORDER BY id').all() as unknown as { action: string }[];
  return rows.map((row) => row.action);
}

describe('revision 条件付きの保存（issue #41）', () => {
  it('同じ revision で二度保存すると 2回目は 409 になり、内容も revision も変わらない', async () => {
    const invoice = await createDraft();
    const first = await call('PUT', `/api/invoices/${invoice.id}`, {
      ...invoiceBody(invoice, { customer: CUSTOMER, note: '1回目', lines: [LINE] }),
      revision: 1,
    });
    expect(first.status).toBe(200);
    expect(((await first.json()) as Invoice).revision).toBe(2);

    const stale = await call('PUT', `/api/invoices/${invoice.id}`, {
      ...invoiceBody(invoice, {
        customer: CUSTOMER,
        note: '2回目（古い画面）',
        lines: [LINE, { ...LINE, name: '追加作業' }],
      }),
      revision: 1,
    });

    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: CONFLICT_MESSAGE });
    const after = await stored(invoice.id);
    expect(after.revision).toBe(2);
    expect(after.note).toBe('1回目');
    expect(after.lines).toHaveLength(1);
  });

  it('revision を送らない保存でも、読んだ後に別の保存が入ったら 409（TOCTOU を閉じる）', async () => {
    const invoice = await createDraft();
    // 対抗の保存は「同じ revision を読んだ別の画面」として実行する。
    let competitor: Invoice | null = null;
    const racing = withCompetingSave(database, async () => {
      const current = await stored(invoice.id);
      competitor = await saveInvoice(
        database,
        owner,
        invoice.id,
        invoiceInput(current, { customer: CUSTOMER, note: '別の画面', lines: [LINE, { ...LINE, name: '追加作業' }] }),
        null,
        current.revision ?? 1,
      );
    });

    // revision 未指定（旧クライアント）。読んだ revision = 1 を条件に使うので、
    // その後 revision が 2 に進んでいれば UPDATE は効かない。
    await expect(
      saveInvoice(racing, owner, invoice.id, invoiceInput(invoice, { customer: CUSTOMER, note: '古い画面', lines: [LINE] })),
    ).rejects.toBeInstanceOf(InvoiceConflictError);

    expect(competitor).not.toBeNull();
    const after = await stored(invoice.id);
    expect(after.revision).toBe(2);
    expect(after.note).toBe('別の画面');
    // 負けた側の明細で上書きされない（DELETE も条件付き）。
    expect(after.lines.map((line) => line.name)).toEqual(['作業', '追加作業']);
  });

  it('同じミリ秒に追い越された古い保存でも、明細と監査ログを書き換えない', async () => {
    const invoice = await createDraft();
    const competitorLines = [LINE, { ...LINE, name: '追加作業' }];
    const staleInput = invoiceInput(invoice, { customer: CUSTOMER, note: '古い画面', lines: [LINE] });

    vi.useFakeTimers();
    try {
      // 追い越す保存と古い保存の updated_at を同じ値にする（同一ミリ秒）。
      vi.setSystemTime(new Date('2026-12-26T00:00:00.000Z'));
      const racing = withCompetingSave(database, async () => {
        const current = await stored(invoice.id);
        await saveInvoice(
          database,
          owner,
          invoice.id,
          invoiceInput(current, { customer: CUSTOMER, note: '別の画面', lines: competitorLines }),
          null,
          current.revision ?? 1,
        );
      });

      await expect(
        saveInvoice(racing, owner, invoice.id, staleInput, null, invoice.revision ?? 1),
      ).rejects.toBeInstanceOf(InvoiceConflictError);
    } finally {
      vi.useRealTimers();
    }

    const after = await stored(invoice.id);
    expect(after.note).toBe('別の画面');
    expect(after.lines.map((line) => line.name)).toEqual(['作業', '追加作業']);
    const updates = db
      .prepare("SELECT after_json FROM audit_log WHERE action = 'update' ORDER BY id")
      .all() as unknown as { after_json: string }[];
    expect(updates).toHaveLength(1);
    expect(JSON.parse(updates[0]!.after_json).note).toBe('別の画面');
  });

  it('競合したとき監査ログにも保存の行を残さない', async () => {
    const invoice = await createDraft();
    const racing = withCompetingSave(database, async () => {
      const current = await stored(invoice.id);
      await saveInvoice(database, owner, invoice.id, invoiceInput(current, { note: '別の画面' }), null, current.revision ?? 1);
    });

    await expect(saveInvoice(racing, owner, invoice.id, invoiceInput(invoice, { note: '古い画面' }))).rejects.toBeInstanceOf(
      InvoiceConflictError,
    );

    const updates = db
      .prepare("SELECT after_json FROM audit_log WHERE action = 'update' ORDER BY id")
      .all() as unknown as { after_json: string }[];
    expect(updates).toHaveLength(1);
    expect(JSON.parse(updates[0]!.after_json).note).toBe('別の画面');
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });
});

describe('監査ログの鎖（issue #42）', () => {
  it('割り込みの保存が先に入っても、鎖を分岐させない', async () => {
    const first = await createDraft();
    const second = await createDraft();

    // 保存の batch に入る直前に、別の請求書の保存で鎖の末尾を進める。
    // 先に読んだ prev_hash は古くなるので、そのまま INSERT すると鎖が分岐する。
    const racing = withCompetingSave(database, async () =>
      saveInvoice(database, owner, second.id, invoiceInput(second, { note: '割り込み' }), null, second.revision ?? 1),
    );

    const saved = await saveInvoice(racing, owner, first.id, invoiceInput(first, { note: '本体' }), null, first.revision ?? 1);

    // 再試行で revision が2回進んでいたら、巻き戻せていない。
    expect(saved.note).toBe('本体');
    expect(saved.revision).toBe(2);
    expect((await stored(second.id)).note).toBe('割り込み');
    expect(await verifyAuditChain(database, owner)).toBeNull();
    expect(auditActions().filter((action) => action === 'update')).toHaveLength(2);
  });

  it('2つの請求書を同時に保存しても、どちらも成功して鎖は分岐しない', async () => {
    const invoices = await Promise.all([createDraft(), createDraft()]);

    await Promise.all(
      invoices.map((invoice) =>
        saveInvoice(database, owner, invoice.id, invoiceInput(invoice, { note: `保存 ${invoice.id}` }), null, invoice.revision ?? 1),
      ),
    );

    for (const invoice of invoices) {
      expect((await stored(invoice.id)).note).toBe(`保存 ${invoice.id}`);
    }
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('操作が終わるとリースが解放される', async () => {
    const invoice = await createDraft();
    await saveInvoice(database, owner, invoice.id, invoiceInput(invoice, { note: '解放' }), null, invoice.revision ?? 1);
    const leases = db.prepare('SELECT COUNT(*) AS c FROM audit_lease').get() as { c: number };
    expect(leases.c).toBe(0);
  });

  it('リースの期限が切れて別の操作が取ったら、古い操作は書き込まずに中断する', async () => {
    const invoice = await createDraft();
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const first = withAuditLease(database, owner, async (leased) => {
      entered();
      await gate;
      await leased.batch([
        leased.prepare('UPDATE invoices SET note = ? WHERE id = ? AND owner_id = ?').bind('古い操作', invoice.id, owner),
      ]);
    });
    await firstEntered;

    // 操作が TTL を超えた状況を作り、別の操作がリースを取り直す。
    db.prepare('UPDATE audit_lease SET expires_at = 0 WHERE owner_id = ?').run(owner);
    const second = await withAuditLease(database, owner, async () => '新しい操作');
    expect(second).toBe('新しい操作');

    releaseFirst();
    await expect(first).rejects.toBeInstanceOf(AuditLeaseLostError);
    expect((await stored(invoice.id)).note).toBe(invoice.note);
  });

  it('hash が空のチェーン導入前の行があっても検証できる', async () => {
    db.prepare(
      "INSERT INTO audit_log (owner_id, entity, action, at, prev_hash, hash) VALUES (?, 'invoice', 'legacy', ?, '', '')",
    ).run(owner, new Date().toISOString());

    const invoice = await createDraft();
    await saveInvoice(database, owner, invoice.id, invoiceInput(invoice, { note: '鎖の開始' }), null, invoice.revision ?? 1);

    expect(await verifyAuditChain(database, owner)).toBeNull();
  });
});

describe('発行の原子化（issue #40）', () => {
  const HASH = 'b'.repeat(64);

  it('古い revision で発行すると InvoiceConflictError になり、下書きのまま', async () => {
    const invoice = await createDraft();
    const before = await stored(invoice.id);
    // 描画の後に別の保存が入った状況（revision 1 → 2）。
    await saveInvoice(database, owner, invoice.id, invoiceInput(before, { note: 'あとから更新' }), null, 1);

    await expect(
      markIssued(database, owner, invoice.id, { hash: HASH, key: `issued/1/${invoice.id}/${HASH}.pdf` }, 1),
    ).rejects.toBeInstanceOf(InvoiceConflictError);

    const after = await stored(invoice.id);
    expect(after.status).toBe('draft');
    expect(after.revision).toBe(2);
    expect(after.issued_at).toBeNull();
    expect(after.issued_hash).toBeNull();
    expect(after.issued_pdf_key).toBeNull();
    expect(auditActions()).not.toContain('issue');
  });

  it('正しい revision なら発行済みになり、スナップショットと issue の監査が残る', async () => {
    const invoice = await createDraft();

    await markIssued(
      database,
      owner,
      invoice.id,
      { hash: HASH, key: `issued/1/${invoice.id}/${HASH}.pdf`, actor: EMAIL },
      invoice.revision ?? 1,
    );

    const after = await stored(invoice.id);
    expect(after.status).toBe('issued');
    expect(after.issued_hash).toBe(HASH);
    expect(after.issued_pdf_key).toBe(`issued/1/${invoice.id}/${HASH}.pdf`);
    expect(after.issued_by).toBe(EMAIL);

    const issue = db.prepare("SELECT after_json FROM audit_log WHERE action = 'issue'").all() as unknown as {
      after_json: string;
    }[];
    expect(issue).toHaveLength(1);
    expect(JSON.parse(issue[0]!.after_json).hash).toBe(HASH);
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('PDF 出力中に更新されたら 409 を返し、置いた PDF を残さない', async () => {
    const invoice = await readyInvoice();
    // 描画中に別のタブが保存した状況を作る。発行は描画後に現在の版を確認する。
    renderState.onRender = async () => {
      const current = await stored(invoice.id);
      await saveInvoice(database, owner, invoice.id, invoiceInput(current, { note: '別のタブ' }), null, current.revision ?? 1);
    };

    const response = await call('POST', `/api/invoices/${invoice.id}/pdf`);

    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toContain('再読み込み');
    // 新しい版で発行しないので、置く前に止める。置いた後に消す必要はない。
    expect(kvDeleted).toHaveLength(0);
    expect(kvStore.size).toBe(0);

    const after = await stored(invoice.id);
    expect(after.status).toBe('draft');
    expect(after.note).toBe('別のタブ');
    expect(auditActions()).not.toContain('issue');
  });

  it('同じ下書きを2回発行すると 2回目は InvoiceConflictError', async () => {
    const invoice = await createDraft();
    const before = await stored(invoice.id);
    await markIssued(database, owner, invoice.id, { hash: 'a'.repeat(64), key: 'issued/1/a.pdf' }, before.revision ?? 1);

    await expect(
      markIssued(database, owner, invoice.id, { hash: 'b'.repeat(64), key: 'issued/1/b.pdf' }, before.revision ?? 1),
    ).rejects.toBeInstanceOf(InvoiceConflictError);

    const row = db.prepare('SELECT status, issued_hash FROM invoices WHERE id = ?').get(invoice.id) as {
      status: string;
      issued_hash: string;
    };
    expect(row.status).toBe('issued');
    expect(row.issued_hash).toBe('a'.repeat(64));
  });

  it('同じ revision で同時に発行しても片方だけ成功する', async () => {
    const invoice = await createDraft();
    const before = await stored(invoice.id);

    const results = await Promise.allSettled([
      markIssued(database, owner, invoice.id, { hash: 'c'.repeat(64), key: 'issued/1/c.pdf' }, before.revision ?? 1),
      markIssued(database, owner, invoice.id, { hash: 'd'.repeat(64), key: 'issued/1/d.pdf' }, before.revision ?? 1),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('発行済みの税区分（#108）', () => {
  it('tax_category だけの変更でも InvoiceLockedError', async () => {
    const invoice = await createDraft();
    const line = {
      item_id: null,
      name: '送料',
      quantity_milli: 1000,
      unit: '式',
      unit_price: 800,
      tax_rate: 0,
      tax_category: '非課税',
    };
    const saved = await saveInvoice(
      database,
      owner,
      invoice.id,
      invoiceInput(invoice, { customer: CUSTOMER, lines: [line] }),
      null,
      invoice.revision ?? 1,
    );
    await markIssued(
      database,
      owner,
      invoice.id,
      { hash: 'e'.repeat(64), key: 'issued/1/e.pdf' },
      saved.revision ?? 1,
    );
    const issued = await stored(invoice.id);

    await expect(
      saveInvoice(
        database,
        owner,
        invoice.id,
        invoiceInput(issued, { customer: CUSTOMER, lines: [{ ...line, tax_category: '免税' }] }),
        null,
        issued.revision ?? 1,
      ),
    ).rejects.toBeInstanceOf(InvoiceLockedError);
  });
});
