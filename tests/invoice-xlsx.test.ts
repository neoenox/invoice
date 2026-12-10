import { describe, expect, it } from 'vitest';
import { computeTotals } from '../shared/calc';
import { invoiceXlsxColumnWidths, invoiceXlsxRows } from '../shared/invoice-xlsx';
import type { Invoice, InvoiceLine, Settings } from '../shared/types';
import { createXlsx } from '../shared/xlsx';

/**
 * 請求書1件の Excel（`shared/invoice-xlsx.ts`）。
 *
 * 行の組み立て（どの列に何が入るか）と、それが実際に `.xlsx` のシート XML に
 * なっているかを、`tests/xlsx.test.ts` と同じ最小の ZIP パーサで読み直して確かめる。
 */

const decoder = new TextDecoder();

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

/** 無圧縮（STORE）の ZIP だけを読める最小のパーサ。 */
function readZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === SIG_EOCD) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('EOCD が見つかりません');

  const count = view.getUint16(eocd + 10, true);
  const entries = new Map<string, Uint8Array>();
  let offset = view.getUint32(eocd + 16, true);

  for (let index = 0; index < count; index += 1) {
    if (view.getUint32(offset, true) !== SIG_CENTRAL) throw new Error('中央ディレクトリの署名が不正です');
    const method = view.getUint16(offset + 10, true);
    const size = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (method !== 0) throw new Error(`${name}: 無圧縮ではありません`);

    if (view.getUint32(localOffset, true) !== SIG_LOCAL) throw new Error(`${name}: ローカルヘッダの署名が不正です`);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    entries.set(name, bytes.subarray(start, start + size));

    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function sheetXmlOf(bytes: Uint8Array): string {
  const sheet = readZip(bytes).get('xl/worksheets/sheet1.xml');
  if (!sheet) throw new Error('xl/worksheets/sheet1.xml がありません');
  return decoder.decode(sheet);
}

const SETTINGS: Settings = {
  company_name: '自社株式会社',
  address: '東京都渋谷区1-2-3',
  tel: '03-1234-5678',
  email: 'info@example.com',
  registration_no: 'T1234567890123',
  bank_info: 'みずほ銀行 本店 普通 1234567',
  default_note: '',
  logo_file: null,
  hanko_file: null,
};

const LINES: InvoiceLine[] = [
  { item_id: null, name: '作業', quantity_milli: 2500, unit: '式', unit_price: 10000, tax_rate: 10 },
  { item_id: null, name: '飲食料品', quantity_milli: 3000, unit: '個', unit_price: 500, tax_rate: 8 },
  { item_id: null, name: '送料', quantity_milli: 1000, unit: '回', unit_price: 800, tax_rate: 0, tax_category: '非課税' },
];

const INVOICE: Invoice = {
  id: 1,
  number: '202612-001',
  issue_date: '2026-12-08',
  due_date: '2027-01-31',
  status: 'draft',
  customer: {
    name: '株式会社テスト',
    department: '購買部',
    honorific: '御中',
    postal_code: '100-0001',
    address: '東京都千代田区千代田1-1',
    email: 'buyer@example.com',
  },
  note: 'お世話になっております。',
  lines: LINES,
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:00.000Z',
  totals: computeTotals(LINES),
};

describe('invoiceXlsxRows', () => {
  it('宛先・請求書番号・日付・発行元を上部に置く', () => {
    const rows = invoiceXlsxRows(INVOICE, SETTINGS);

    expect(rows[0]).toEqual(['請求書']);
    expect(rows[1]).toEqual([
      '請求書番号',
      '202612-001',
      null,
      '発行日',
      '2026-12-08',
      null,
      '支払期限',
      '2027-01-31',
    ]);
    expect(rows[2]).toEqual(['宛先', '株式会社テスト 御中', null, '発行元', '自社株式会社']);
    expect(rows[3]).toEqual(['購買部', null, null, '東京都渋谷区1-2-3']);
    expect(rows[4]).toEqual(['〒100-0001', '東京都千代田区千代田1-1', null, '03-1234-5678']);
    expect(rows[5]).toEqual(['buyer@example.com', null, null, '登録番号：T1234567890123']);
    expect(rows[6]).toEqual([]);
  });

  it('明細は数値セル（No・数量・単価・金額）と税率の表記をそろえる', () => {
    const rows = invoiceXlsxRows(INVOICE, SETTINGS);

    expect(rows[7]).toEqual(['No', '品目', '数量', '単位', '単価', '金額', '税率', null]);
    expect(rows[8]).toEqual([1, '作業', 2.5, '式', 10000, 25000, '10%', null]);
    expect(rows[9]).toEqual([2, '飲食料品', 3, '個', 500, 1500, '8%（軽減）', null]);
    expect(rows[10]).toEqual([3, '送料', 1, '回', 800, 800, '非課税', null]);
  });

  it('小計・税率ごとの消費税・合計を G/H 列に置く', () => {
    const rows = invoiceXlsxRows(INVOICE, SETTINGS);

    expect(rows[11]).toEqual([]);
    // 小計 27300、消費税は 10% と 8% の2行、合計 29920。
    expect(rows[12]).toEqual([null, null, null, null, null, null, '小計', 27300]);
    expect(rows[13]).toEqual([null, null, null, null, null, null, '消費税（10%）', 2500]);
    expect(rows[14]).toEqual([null, null, null, null, null, null, '消費税（8%）', 120]);
    expect(rows[15]).toEqual([null, null, null, null, null, null, '合計', 29920]);
    expect(rows[16]).toEqual([]);
    expect(rows[17]).toEqual(['備考', 'お世話になっております。']);
    expect(rows[18]).toEqual(['お振込先', 'みずほ銀行 本店 普通 1234567']);
  });

  it('税区分が空の 0% 明細は「非課税」、非課税の行は消費税の行を作らない', () => {
    const line: InvoiceLine = { item_id: null, name: '値引き', quantity_milli: 1000, unit: '式', unit_price: 100, tax_rate: 0 };
    const rows = invoiceXlsxRows({ ...INVOICE, lines: [line], totals: computeTotals([line]) }, SETTINGS);

    expect(rows[8]?.[6]).toBe('非課税');
    // 明細1行 → 空行9行目、小計10行目。0% だけなので消費税の行は作らない。
    expect(rows[10]).toEqual([null, null, null, null, null, null, '小計', 100]);
    expect(rows[11]).toEqual([null, null, null, null, null, null, '合計', 100]);
  });
});

describe('invoiceXlsxRows + createXlsx', () => {
  it('シート XML に各セルが文字列（inlineStr）と数値で入り、列幅とシート名が付く', () => {
    const bytes = createXlsx(invoiceXlsxRows(INVOICE, SETTINGS), '請求書', {
      columnWidths: invoiceXlsxColumnWidths(),
    });
    const sheet = sheetXmlOf(bytes);

    // 文字列セル。
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t xml:space="preserve">請求書</t></is></c>');
    expect(sheet).toContain('<c r="B2" t="inlineStr"><is><t xml:space="preserve">202612-001</t></is></c>');
    expect(sheet).toContain(
      '<c r="B3" t="inlineStr"><is><t xml:space="preserve">株式会社テスト 御中</t></is></c>',
    );
    expect(sheet).toContain('<c r="B9" t="inlineStr"><is><t xml:space="preserve">作業</t></is></c>');
    expect(sheet).toContain('<c r="G9" t="inlineStr"><is><t xml:space="preserve">10%</t></is></c>');
    expect(sheet).toContain('<c r="G10" t="inlineStr"><is><t xml:space="preserve">8%（軽減）</t></is></c>');
    expect(sheet).toContain('<c r="G11" t="inlineStr"><is><t xml:space="preserve">非課税</t></is></c>');
    expect(sheet).toContain('<c r="G13" t="inlineStr"><is><t xml:space="preserve">小計</t></is></c>');
    expect(sheet).toContain('<c r="A18" t="inlineStr"><is><t xml:space="preserve">備考</t></is></c>');
    expect(sheet).toContain(
      '<c r="B18" t="inlineStr"><is><t xml:space="preserve">お世話になっております。',
    );
    expect(sheet).toContain(
      '<c r="B19" t="inlineStr"><is><t xml:space="preserve">みずほ銀行 本店 普通 1234567</t></is></c>',
    );

    // 数値セル（数値型。タグに t が付かない）。
    expect(sheet).toContain('<c r="A9"><v>1</v></c>');
    expect(sheet).toContain('<c r="C9"><v>2.5</v></c>');
    expect(sheet).toContain('<c r="E9"><v>10000</v></c>');
    expect(sheet).toContain('<c r="F9"><v>25000</v></c>');
    expect(sheet).toContain('<c r="H13"><v>27300</v></c>');
    expect(sheet).toContain('<c r="H14"><v>2500</v></c>');
    expect(sheet).toContain('<c r="H16"><v>29920</v></c>');
    // null のセルは書かない（税率の隣の H 列など）。
    expect(sheet).not.toContain('r="H9"');

    // 列幅は sheetViews の後、sheetData の前に置く。
    const cols = '<cols><col min="1" max="1" width="6" customWidth="1"/><col min="2" max="2" width="34" customWidth="1"/>';
    expect(sheet).toContain(cols);
    expect(sheet).toContain('<col min="8" max="8" width="14" customWidth="1"/>');
    expect(sheet.indexOf('</sheetViews>')).toBeLessThan(sheet.indexOf('<cols>'));
    expect(sheet.indexOf('</cols>')).toBeLessThan(sheet.indexOf('<sheetData>'));

    const workbook = readZip(bytes).get('xl/workbook.xml');
    expect(workbook && decoder.decode(workbook)).toContain('<sheet name="請求書" sheetId="1" r:id="rId1"/>');
  });

  it('列幅を渡さなければ cols を出さない（一覧の Excel は従来どおり）', () => {
    const sheet = sheetXmlOf(createXlsx([['請求書番号']], '請求書一覧'));

    expect(sheet).not.toContain('<cols>');
    expect(sheet).toContain('<sheetData><row r="1">');
  });
});
