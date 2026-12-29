import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import {
  createInvoice,
  getInvoice,
  InvoiceConflictError,
  markIssuedLocal,
  saveInvoice,
} from '../server/repo';
import type { InvoiceInput } from '../shared/types';

/**
 * ローカル版の楽観ロック（VULN-01）。
 *
 * PDF 生成中に同じ請求書が更新された場合、描画前に読んだ版と DB の版が食い違うため
 * `markIssuedLocal` が発行せず、DB と PDF の内容が食い違う証憑を作らない。
 */

let dir = '';
let db: ReturnType<typeof openDb>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-local-revision-'));
  db = openDb(dir);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function inputFor(number: string, note: string): InvoiceInput {
  return {
    number,
    issue_date: '2026-12-08',
    due_date: '2027-01-31',
    status: 'draft',
    customer: { name: '株式会社テスト', department: '', honorific: '御中', postal_code: '', address: '', email: '' },
    note,
    lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10, tax_category: '' }],
  };
}

describe('ローカル版の revision', () => {
  it('作成直後は revision 1 で、保存するたびに増える', () => {
    const created = createInvoice(db, '2026-12-08');
    expect(created.revision).toBe(1);

    const saved = saveInvoice(db, created.id, inputFor(created.number, '初回保存'), created.revision ?? 1);
    expect(saved.revision).toBe(2);
    expect(getInvoice(db, created.id)?.revision).toBe(2);
  });

  it('古い revision での保存は 409 相当の競合エラーになり、内容を上書きしない', () => {
    const created = createInvoice(db, '2026-12-08');
    saveInvoice(db, created.id, inputFor(created.number, '新しい内容'), 1);

    expect(() => saveInvoice(db, created.id, inputFor(created.number, '古い画面'), 1)).toThrow(InvoiceConflictError);
    expect(getInvoice(db, created.id)?.note).toBe('新しい内容');
  });

  it('描画中に更新された請求書は発行しない（PDF と DB の不一致を防ぐ）', () => {
    const created = createInvoice(db, '2026-12-08');
    saveInvoice(db, created.id, inputFor(created.number, '描画前の内容'), 1);
    const drawnRevision = getInvoice(db, created.id)?.revision ?? 1;

    // PDF 生成中に別リクエストで内容が変わった想定。
    saveInvoice(db, created.id, inputFor(created.number, '描画中の変更'), drawnRevision);

    expect(() =>
      markIssuedLocal(db, created.id, { hash: 'deadbeef', key: 'issued/x/deadbeef.pdf' }, drawnRevision),
    ).toThrow(InvoiceConflictError);

    const after = getInvoice(db, created.id);
    expect(after?.status).toBe('draft');
    expect(after?.note).toBe('描画中の変更');
    expect(after?.issued_hash).toBeNull();
  });

  it('描画中に2回更新されても発行しない', () => {
    const created = createInvoice(db, '2026-12-08');
    saveInvoice(db, created.id, inputFor(created.number, '描画前'), 1);
    const drawnRevision = getInvoice(db, created.id)?.revision ?? 1;
    saveInvoice(db, created.id, inputFor(created.number, '1回目'), drawnRevision);
    saveInvoice(db, created.id, inputFor(created.number, '2回目'), drawnRevision + 1);

    expect(() =>
      markIssuedLocal(db, created.id, { hash: 'deadbeef', key: 'issued/x/deadbeef.pdf' }, drawnRevision),
    ).toThrow(InvoiceConflictError);
    expect(getInvoice(db, created.id)?.status).toBe('draft');
  });

  it('再発行は描画前に読んだ issued_hash が変わっていたら失敗する', () => {
    const created = createInvoice(db, '2026-12-08');
    saveInvoice(db, created.id, inputFor(created.number, '発行内容'), 1);
    const revision = getInvoice(db, created.id)?.revision ?? 1;
    markIssuedLocal(db, created.id, { hash: 'hash-a', key: 'issued/x/hash-a.pdf' }, revision);
    const issued = getInvoice(db, created.id)!;
    // 別の再発行が先に成功した状態を作る（revision は変わらない）。
    markIssuedLocal(db, created.id, { hash: 'hash-b', key: 'issued/x/hash-b.pdf' }, issued.revision ?? 1, {
      requireDraft: false,
      expectedIssuedHash: issued.issued_hash,
    });

    // 古い発行済みハッシュを読んだ再発行は失敗し、今の発行済みを上書きしない。
    expect(() =>
      markIssuedLocal(db, created.id, { hash: 'hash-c', key: 'issued/x/hash-c.pdf' }, issued.revision ?? 1, {
        requireDraft: false,
        expectedIssuedHash: 'hash-a',
      }),
    ).toThrow(InvoiceConflictError);
    expect(getInvoice(db, created.id)?.issued_hash).toBe('hash-b');
  });

  it('発行時の設定スナップショットを保存する（発行済み Excel の固定用）', () => {
    const created = createInvoice(db, '2026-12-08');
    saveInvoice(db, created.id, inputFor(created.number, '内容'), 1);
    const revision = getInvoice(db, created.id)?.revision ?? 1;
    const settings = {
      company_name: '発行時の会社',
      address: '東京都',
      tel: '03-0000-0000',
      email: '',
      registration_no: '',
      bank_info: '発行時の銀行',
      default_note: '',
      show_net_amount: 0,
      logo_file: null,
      hanko_file: null,
    };

    markIssuedLocal(db, created.id, { hash: 'cafe', key: 'issued/x/cafe.pdf', settings }, revision);

    expect(getInvoice(db, created.id)?.issued_settings).toMatchObject({
      company_name: '発行時の会社',
      bank_info: '発行時の銀行',
    });
  });

  it('設定を渡さない再発行では、発行時の設定スナップショットを保つ', () => {
    const created = createInvoice(db, '2026-12-08');
    saveInvoice(db, created.id, inputFor(created.number, '内容'), 1);
    const revision = getInvoice(db, created.id)?.revision ?? 1;
    const settings = {
      company_name: '発行時の会社',
      address: '東京都',
      tel: '03-0000-0000',
      email: '',
      registration_no: '',
      bank_info: '発行時の銀行',
      default_note: '',
      show_net_amount: 0,
      logo_file: null,
      hanko_file: null,
    };
    markIssuedLocal(db, created.id, { hash: 'h1', key: 'issued/x/h1.pdf', settings }, revision);
    const issued = getInvoice(db, created.id)!;

    markIssuedLocal(db, created.id, { hash: 'h2', key: 'issued/x/h2.pdf' }, issued.revision ?? 1, {
      requireDraft: false,
      expectedIssuedHash: issued.issued_hash,
    });

    expect(getInvoice(db, created.id)?.issued_settings).toMatchObject({
      company_name: '発行時の会社',
      bank_info: '発行時の銀行',
    });
  });

  it('現在の revision で発行すれば発行済みになる', () => {
    const created = createInvoice(db, '2026-12-08');
    saveInvoice(db, created.id, inputFor(created.number, '発行内容'), 1);
    const revision = getInvoice(db, created.id)?.revision ?? 1;

    markIssuedLocal(db, created.id, { hash: 'cafe', key: 'issued/x/cafe.pdf' }, revision);

    expect(getInvoice(db, created.id)?.status).toBe('issued');
  });
});
