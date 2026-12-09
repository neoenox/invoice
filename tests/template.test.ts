import { describe, expect, it } from 'vitest';
import { renderInvoiceHtml } from '../server/template';
import type { InvoiceInput, Settings } from '../shared/types';

/**
 * 適格請求書の記載要件（issue #20）。
 * 帳票に出る/出ないを、HTML の文字列で確認する。
 */

const settings: Settings = {
  company_name: 'テスト事務所',
  address: '東京都新宿区1-2-3',
  tel: '03-0000-0000',
  email: 'billing@example.com',
  registration_no: 'T1234567890123',
  bank_info: '',
  default_note: '',
  logo_file: null,
  hanko_file: null,
};

function invoice(lines: InvoiceInput['lines']): InvoiceInput {
  return {
    number: '202612-001',
    issue_date: '2026-12-08',
    due_date: '2027-01-31',
    status: 'draft',
    customer: {
      name: '株式会社テスト',
      department: '',
      honorific: '御中',
      postal_code: '',
      address: '',
      email: '',
    },
    note: '',
    lines,
  };
}

describe('帳票の記載要件', () => {
  it('登録番号・取引年月日・税率ごとの対価と税額を出す', () => {
    const html = renderInvoiceHtml(
      invoice([
        { item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 100_000, tax_rate: 10 },
      ]),
      settings,
    );
    expect(html).toContain('登録番号：T1234567890123');
    expect(html).toContain('2026年12月8日');
    expect(html).toContain('消費税（10%）');
    expect(html).toContain('10,000');
  });

  it('軽減税率（8%）の明細には ※ を付け、注記を出す', () => {
    const html = renderInvoiceHtml(
      invoice([
        { item_id: null, name: '食品', quantity_milli: 1000, unit: '個', unit_price: 1000, tax_rate: 8 },
      ]),
      settings,
    );
    expect(html).toContain('8%※');
    expect(html).toContain('軽減税率（8%）対象');
  });

  it('0% は税区分（非課税・不課税・免税・対象外）を出し分ける', () => {
    const html = renderInvoiceHtml(
      invoice([
        { item_id: null, name: '免税品', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 0, tax_category: '免税' },
        { item_id: null, name: '対象外', quantity_milli: 1000, unit: '式', unit_price: 2000, tax_rate: 0, tax_category: '対象外' },
      ]),
      settings,
    );
    expect(html).toContain('免税対象');
    expect(html).toContain('対象外対象');
    expect(html).not.toContain('非課税対象');
  });

  it('税区分が未設定の 0% は従来どおり非課税として出す', () => {
    const html = renderInvoiceHtml(
      invoice([{ item_id: null, name: '非課税品', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 0 }]),
      settings,
    );
    expect(html).toContain('非課税対象');
  });

  it('登録番号が空なら未登録事業者と明示する', () => {
    const html = renderInvoiceHtml(
      invoice([{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 10 }]),
      { ...settings, registration_no: '' },
    );
    expect(html).toContain('未登録事業者');
    expect(html).not.toContain('登録番号：');
  });

  it('HTML に埋め込む顧客名はエスケープする', () => {
    const html = renderInvoiceHtml(
      invoice([{ item_id: null, name: '<script>alert(1)</script>', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 10 }]),
      settings,
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });
});
