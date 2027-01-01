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
  registration_no: 'T1234567890122',
  bank_info: '',
  default_note: '',
  show_net_amount: 0,
  show_issue_date: 1,
  show_due_date: 1,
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
    expect(html).toContain('登録番号：T1234567890122');
    expect(html).toContain('2026年12月8日');
    // 税率ごとの対価の額と税額の両方（issue #118）。
    expect(html).toContain('10%対象（税抜）');
    expect(html).toContain('消費税（10%）');
    expect(html).toContain('100,000');
    expect(html).toContain('10,000');
  });

  it('明細の先頭の列に取引日時を出す（未入力は空）', () => {
    const html = renderInvoiceHtml(
      invoice([
        { item_id: null, traded_at: '2026-12-31T14:30', name: '作業', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 10 },
        { item_id: null, name: '送料', quantity_milli: 1000, unit: '回', unit_price: 800, tax_rate: 10 },
      ]),
      settings,
    );
    // 見出しの最初が取引日時、データ行の最初も取引日時。
    expect(html.indexOf('<th class="c-traded">取引日時</th>')).toBeLessThan(html.indexOf('<th class="c-no">No.</th>'));
    expect(html).toContain('<td class="c-traded">2026/12/31 14:30</td>');
    expect(html).toContain('<td class="c-traded"></td>');
  });

  it('明細に税抜と税込の金額を並べて出す', () => {
    const html = renderInvoiceHtml(
      invoice([
        { item_id: null, name: '作業', quantity_milli: 2500, unit: '式', unit_price: 10000, tax_rate: 10 },
        { item_id: null, name: '飲食料品', quantity_milli: 1000, unit: '個', unit_price: 500, tax_rate: 8 },
        { item_id: null, name: '送料', quantity_milli: 1000, unit: '回', unit_price: 800, tax_rate: 0, tax_category: '非課税' },
      ]),
      settings,
    );

    expect(html).toContain('<th class="c-num">単価（税抜）</th>');
    expect(html).toContain('<th class="c-num">金額（税抜）</th>');
    expect(html).toContain('<th class="c-num">金額（税込）</th>');
    // 税抜金額と税込金額（行ごとに floor(金額×税率/100) を足す）。
    expect(html).toContain('<td class="c-num strong">25,000</td>');
    expect(html).toContain('<td class="c-num">27,500</td>');
    expect(html).toContain('<td class="c-num strong">500</td>');
    expect(html).toContain('<td class="c-num">540</td>');
    expect(html).toContain('<td class="c-num">800</td>');
    expect(html).toContain('※ 明細の金額（税込）は1行ごとに1円未満を切り捨てております。');
  });

  it('10% と 8% が混在しても、税率ごとの対価の額をそれぞれ出す（#118）', () => {
    const html = renderInvoiceHtml(
      invoice([
        { item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 100_000, tax_rate: 10 },
        { item_id: null, name: '食品', quantity_milli: 1000, unit: '個', unit_price: 50_000, tax_rate: 8 },
      ]),
      settings,
    );

    // 対価の額 → 税額の順で、税率ごとに並ぶ。
    expect(html).toContain('<th>10%対象（税抜）</th><td>100,000</td>');
    expect(html).toContain('<th>消費税（10%）</th><td>10,000</td>');
    expect(html).toContain('<th>8%対象（税抜）</th><td>50,000</td>');
    expect(html).toContain('<th>消費税（8%）</th><td>4,000</td>');
    // 対価の額の合計は小計と一致する。
    expect(html).toContain('<th>小計（税抜）</th><td>¥150,000</td>');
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

  it('登録番号が空なら、登録番号の行を出さない（#151）', () => {
    const html = renderInvoiceHtml(
      invoice([{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 10 }]),
      { ...settings, registration_no: '' },
    );
    // 適格請求書発行事業者でない者に登録番号の記載義務はなく、「未登録事業者」の明示も要らない。
    expect(html).not.toContain('登録番号：');
    expect(html).not.toContain('未登録事業者');
    // 発行元の社名は従来どおり出る。
    expect(html).toContain('テスト事務所');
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

/**
 * 差し込みのエスケープ（issue #23）。
 * タグや引用符を含む入力でも、生の HTML として解釈されないことを確かめる。
 */
describe('差し込みのエスケープ', () => {
  const evil = '<script>alert("x")</script>';

  function evilInvoice(): InvoiceInput {
    return {
      ...invoice([{ item_id: null, name: evil, quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 8 }]),
      issue_date: '2026-12-08',
      due_date: '2027-01-31',
      note: evil,
      customer: { name: evil, department: '', honorific: '御中', postal_code: '', address: '', email: '' },
    };
  }

  it('顧客名・備考・品目名のタグと引用符を実体参照にする', () => {
    const html = renderInvoiceHtml(evilInvoice(), settings);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });

  it('日付と税率はエスケープしても表示は従来どおり', () => {
    const html = renderInvoiceHtml(evilInvoice(), settings);
    expect(html).toContain('2026年12月8日');
    expect(html).toContain('2027年1月31日');
    expect(html).toContain('8%※');
    expect(html).toContain('消費税（8%）');
  });

  it('想定外の日付文字列もエスケープして出す', () => {
    const html = renderInvoiceHtml({ ...invoice([]), issue_date: '<img src=x onerror=alert(1)>' }, settings);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('税率欄は税区分もエスケープする', () => {
    const html = renderInvoiceHtml(
      invoice([
        { item_id: null, name: '免税品', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 0, tax_category: '<b>免税</b>' },
      ]),
      settings,
    );
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;免税&lt;/b&gt;');
  });
});

describe('税込・税抜の併記（設定のトグル）', () => {
  const lines: InvoiceInput['lines'] = [
    { item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 100_000, tax_rate: 10 },
  ];

  it('オフ（既定）なら税込だけを出し、税抜金額は出さない', () => {
    const html = renderInvoiceHtml(invoice(lines), { ...settings, show_net_amount: 0 });

    expect(html).toContain('¥110,000');
    expect(html).toContain('（税込）');
    // 合計欄の「小計（税抜）」は従来どおり出るが、金額を添えた併記はしない。
    expect(html).not.toContain('税抜 ¥');
  });

  it('オンならご請求金額に税抜金額を併記する', () => {
    const html = renderInvoiceHtml(invoice(lines), { ...settings, show_net_amount: 1 });

    // 税込は従来どおりで、その隣に税抜（小計）が出る。
    expect(html).toContain('¥110,000');
    expect(html).toContain('（税込）');
    expect(html).toContain('税抜 ¥100,000');
  });
});
