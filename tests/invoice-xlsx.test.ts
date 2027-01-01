import { describe, expect, it } from 'vitest';
import { computeTotals } from '../shared/calc';
import { invoiceTemplateXlsxSpec, invoiceXlsxSpec } from '../shared/invoice-xlsx';
import type { Invoice, InvoiceLine, Settings } from '../shared/types';
import { createStyledXlsx } from '../shared/xlsx';

/**
 * 請求書1件の Excel（`shared/invoice-xlsx.ts` → `shared/xlsx.ts`）。
 *
 * 帳票（`server/template.ts`）と同じ構成になっているか、実際に作った `.xlsx` の
 * シート XML とスタイル XML を、`tests/xlsx.test.ts` と同じ最小の ZIP パーサで
 * 読み直して確かめる。セルの見た目は `s="<cellXfs の番号>"` をたどって解決する。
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

function partOf(bytes: Uint8Array, name: string): string {
  const part = readZip(bytes).get(name);
  if (!part) throw new Error(`${name} がありません`);
  return decoder.decode(part);
}

interface CellRecord {
  /** `cellXfs` の番号（`s` 属性）。スタイルなしは 0。 */
  styleId: number;
  /** 数値セルの値。文字列セルでは null。 */
  number: number | null;
  /** 文字列セルの値。数値セルでは null。 */
  text: string | null;
}

/** `<c r="A1" s="3" t="inlineStr">…</c>` を参照で引けるようにする。 */
function cellsOf(sheet: string): Map<string, CellRecord> {
  const cells = new Map<string, CellRecord>();
  for (const match of sheet.matchAll(/<c r="([A-Z]{1,3}\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const [, ref, attrs, inner = ''] = match;
    const styleId = / s="(\d+)"/.exec(attrs ?? '')?.[1];
    const number = /<v>([^<]*)<\/v>/.exec(inner)?.[1];
    const inlineText = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner)?.[1];
    // 数式セルの文字列キャッシュは t="str" の <v> に入る。
    const stringCache = /t="str"/.test(attrs ?? '') ? /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] : undefined;
    cells.set(ref as string, {
      styleId: Number(styleId ?? 0),
      number: number === undefined ? null : Number(number),
      text: inlineText ?? stringCache ?? null,
    });
  }
  return cells;
}

/** `<c r="F13" ...><f>…</f>…</c>` の数式を参照で引けるようにする。 */
function formulasOf(sheet: string): Map<string, string> {
  const formulas = new Map<string, string>();
  for (const match of sheet.matchAll(/<c r="([A-Z]{1,3}\d+)"[^>]*><f>([\s\S]*?)<\/f>/g)) {
    const formula = (match[2] as string)
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    formulas.set(match[1] as string, formula);
  }
  return formulas;
}

interface StyleTables {
  numFmts: Map<number, string>;
  fonts: string[];
  fills: string[];
  borders: string[];
  xfs: { numFmtId: number; fontId: number; fillId: number; borderId: number }[];
}

/** `xl/styles.xml` を「ID → XML」に開く（見た目の断言を `s=` から辿れるようにする）。 */
function styleTables(styles: string): StyleTables {
  const section = (name: string, item: string): string[] => {
    const body = new RegExp(`<${name} count="\\d+">([\\s\\S]*?)</${name}>`).exec(styles)?.[1] ?? '';
    return [...body.matchAll(new RegExp(`<${item}>[\\s\\S]*?</${item}>`, 'g'))].map((match) => match[0]);
  };
  const numFmts = new Map<number, string>();
  for (const match of styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]*)"\/>/g)) {
    numFmts.set(Number(match[1]), match[2] as string);
  }
  // cellStyleXfs の <xf> を拾わないよう、cellXfs の中だけを見る。
  const cellXfsBody = /<cellXfs count="\d+">([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? '';
  const xfs = [
    ...cellXfsBody.matchAll(
      /<xf numFmtId="(\d+)" fontId="(\d+)" fillId="(\d+)" borderId="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g,
    ),
  ].map((match) => ({
    numFmtId: Number(match[1]),
    fontId: Number(match[2]),
    fillId: Number(match[3]),
    borderId: Number(match[4]),
  }));
  return {
    numFmts,
    fonts: section('fonts', 'font'),
    fills: section('fills', 'fill'),
    borders: section('borders', 'border'),
    xfs,
  };
}

/** セルに実際に効いている見た目。 */
function styleOf(tables: StyleTables, cell: CellRecord) {
  const xf = tables.xfs[cell.styleId];
  if (!xf) throw new Error(`cellXfs[${cell.styleId}] がありません`);
  return {
    numFmt: tables.numFmts.get(xf.numFmtId) ?? null,
    font: tables.fonts[xf.fontId] ?? '',
    fill: tables.fills[xf.fillId] ?? '',
    border: tables.borders[xf.borderId] ?? '',
  };
}

const SETTINGS: Settings = {
  company_name: '自社株式会社',
  address: '東京都渋谷区1-2-3',
  tel: '03-1234-5678',
  email: 'info@example.com',
  registration_no: 'T1234567890122',
  bank_info: 'みずほ銀行 本店 普通 1234567',
  default_note: '',
  show_net_amount: 0,
  show_issue_date: 1,
  show_due_date: 1,
  logo_file: null,
  hanko_file: null,
};

const LINES: InvoiceLine[] = [
  { item_id: null, traded_at: '2026-12-31T14:30', name: '作業', quantity_milli: 2500, unit: '式', unit_price: 10000, tax_rate: 10 },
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

function build(invoice: Invoice = INVOICE, settings: Settings = SETTINGS): Uint8Array {
  return createStyledXlsx(invoiceXlsxSpec(invoice, settings), '請求書');
}

describe('invoiceXlsxSpec', () => {
  it('9列・A4縦・1ページ幅・フッタにページ番号を指定する', () => {
    const spec = invoiceXlsxSpec(INVOICE, SETTINGS);

    expect(spec.columnWidths).toEqual([17, 5, 27, 8, 7, 11, 12, 8, 14]);
    expect(spec.page).toEqual({
      paperSize: 9,
      orientation: 'portrait',
      margins: { top: 0.59, right: 0.59, bottom: 0.59, left: 0.59 },
      fitToWidth: true,
      centerHorizontally: true,
      footer: '&R&P / &N',
    });
  });

  it('帳票と同じ位置にセルを置く（タイトル・宛先・金額・明細・合計・振込先）', () => {
    const cells = cellsOf(partOf(build(), 'xl/worksheets/sheet1.xml'));
    const text = (ref: string): string | null => cells.get(ref)?.text ?? null;
    const number = (ref: string): number | null => cells.get(ref)?.number ?? null;

    // 1〜3行目: タイトルと請求書番号・発行日・支払期限。
    expect(text('A1')).toBe('請 求 書');
    expect(text('A2')).toBe('INVOICE');
    expect(text('E1')).toBe('請求書番号');
    expect(text('F1')).toBe('202612-001');
    expect(text('E2')).toBe('発行日');
    expect(text('F2')).toBe('2026年12月8日');
    expect(text('E3')).toBe('支払期限');
    expect(text('F3')).toBe('2027年1月31日');

    // 5〜9行目: 左が宛先、右が発行元（空の項目は行ごと出さない）。
    expect(text('A5')).toBe('株式会社テスト 御中');
    expect(text('A6')).toBe('購買部');
    expect(text('A7')).toBe('〒100-0001');
    expect(text('A8')).toBe('東京都千代田区千代田1-1');
    expect(text('A9')).toBe('buyer@example.com');
    expect(text('F5')).toBe('自社株式会社');
    expect(text('F6')).toBe('東京都渋谷区1-2-3');
    expect(text('F7')).toBe('TEL 03-1234-5678');
    expect(text('F8')).toBe('info@example.com');
    expect(text('F9')).toBe('登録番号：T1234567890122');

    // 11行目: ご請求金額（税込合計は数値セル）。
    expect(text('A11')).toBe('ご請求金額');
    expect(text('D11')).toBe('（税込）');
    expect(number('G11')).toBe(29920);

    // 13行目が見出し、14行目から明細。
    expect([
      text('A13'),
      text('B13'),
      text('C13'),
      text('D13'),
      text('E13'),
      text('F13'),
      text('G13'),
      text('H13'),
      text('I13'),
    ]).toEqual(['取引日時', 'No.', '品目', '数量', '単位', '単価（税抜）', '金額（税抜）', '税率', '金額（税込）']);
    expect([
      text('A14'),
      number('B14'),
      text('C14'),
      number('D14'),
      text('E14'),
      number('F14'),
      number('G14'),
      text('H14'),
      number('I14'),
    ]).toEqual(['2026/12/31 14:30', 1, '作業', 2.5, '式', 10000, 25000, '10%', 27500]);
    expect(text('H15')).toBe('8%※');
    expect(text('H16')).toBe('非課税');
    // 税込金額は行ごとに税額を出して足す（10%: 27500 / 8%: 1620 / 非課税: 800）。
    expect([number('I14'), number('I15'), number('I16')]).toEqual([27500, 1620, 800]);

    // 17行目が空行、18行目から小計・税率ごとの対価額と税額・合計（右）と備考・振込先・注記（左）。
    expect([text('F18'), number('H18')]).toEqual(['小計（税抜）', 27300]);
    // 適格請求書の「税率ごとに区分して合計した対価の額」と税額（issue #118）。
    expect([text('F19'), number('H19')]).toEqual(['10%対象（税抜）', 25000]);
    expect([text('F20'), number('H20')]).toEqual(['消費税（10%）', 2500]);
    expect([text('F21'), number('H21')]).toEqual(['8%対象（税抜）', 1500]);
    expect([text('F22'), number('H22')]).toEqual(['消費税（8%）', 120]);
    expect([text('F23'), number('H23')]).toEqual(['非課税対象', 800]);
    expect([text('F24'), number('H24')]).toEqual(['合計（税込）', 29920]);
    expect([text('A18'), text('A19')]).toEqual(['備考', 'お世話になっております。']);
    expect([text('A21'), text('A22')]).toEqual(['お振込先', 'みずほ銀行 本店 普通 1234567']);

    // 末尾の注記。
    expect(text('A23')).toBe('※ 消費税は税率ごとに対価額を合計し、1円未満を切り捨てております。');
    expect(text('A24')).toBe('※ 明細の金額（税込）は1行ごとに1円未満を切り捨てております。');
    expect(text('A25')).toBe('※ は軽減税率（8%）対象の品目です。');
  });

  it('セル結合を帳票の区切りに合わせて指定する', () => {
    const merged = [...partOf(build(), 'xl/worksheets/sheet1.xml').matchAll(/<mergeCell ref="([^"]+)"\/>/g)].map(
      (match) => match[1],
    );

    expect(merged).toEqual([
      'A1:D1',
      'F1:I1',
      'A2:D2',
      'F2:I2',
      'F3:I3',
      'A5:C5',
      'F5:I5',
      'A6:E6',
      'F6:I6',
      'A7:E7',
      'F7:I7',
      'A8:E8',
      'F8:I8',
      'A9:E9',
      'F9:I9',
      'A11:C11',
      'D11:F11',
      'G11:I11',
      'A18:E18',
      'F18:G18',
      'A19:E19',
      'F19:G19',
      'F20:G20',
      'A21:E21',
      'F21:G21',
      'A22:E22',
      'F22:G22',
      'A23:E23',
      'F23:G23',
      'A24:E24',
      'F24:G24',
      'A25:E25',
    ]);
  });

  it('長い品目名と備考は折り返しに合わせて行を伸ばす', () => {
    const longName = 'とても長い品目名の確認用の文章です。'.repeat(3);
    const spec = invoiceXlsxSpec(
      { ...INVOICE, lines: [{ ...LINES[0]!, name: longName }], totals: computeTotals([LINES[0]!]) },
      SETTINGS,
    );
    // 14行目が明細（品目名で伸びる）、17行目が備考の本文。
    expect(spec.rowHeights?.[13]).toBeGreaterThan(24);
    expect(spec.merges).toContain('A17:E17');
    expect(spec.rowHeights?.[16]).toBeGreaterThan(15);
  });

  it('消費税がないときは消費税の行と注記を出さない', () => {
    const line: InvoiceLine = { item_id: null, name: '値引き', quantity_milli: 1000, unit: '式', unit_price: 100, tax_rate: 0 };
    const invoice = { ...INVOICE, lines: [line], note: '', totals: computeTotals([line]) };
    const sheet = partOf(build(invoice), 'xl/worksheets/sheet1.xml');

    expect(sheet).not.toContain('消費税（');
    expect(sheet).not.toContain('※ 消費税は');
    // 明細1行 → 14行目が明細、15行目が空行、16行目が小計・17行目が非課税対象・18行目が合計。
    const cells = cellsOf(sheet);
    expect([cells.get('F16')?.text, cells.get('H16')?.number]).toEqual(['小計（税抜）', 100]);
    expect([cells.get('F17')?.text, cells.get('H17')?.number]).toEqual(['非課税対象', 100]);
    expect([cells.get('F18')?.text, cells.get('H18')?.number]).toEqual(['合計（税込）', 100]);
    // 備考が空なので備考の見出しは出さず、振込先だけを A:E に結合する。
    expect(sheet).not.toContain('備考');
    expect(cells.get('A16')?.text).toBe('お振込先');
    expect(cells.get('A17')?.text).toBe('みずほ銀行 本店 普通 1234567');
  });

  it('0% は税区分ごとに対価額を出す（PDF と同じ）', () => {
    const lines: InvoiceLine[] = [
      { item_id: null, name: '非課税A', quantity_milli: 1000, unit: '式', unit_price: 100, tax_rate: 0, tax_category: '非課税' },
      { item_id: null, name: '免税B', quantity_milli: 1000, unit: '式', unit_price: 200, tax_rate: 0, tax_category: '免税' },
      { item_id: null, name: '不課税C', quantity_milli: 1000, unit: '式', unit_price: 300, tax_rate: 0, tax_category: '不課税' },
    ];
    const invoice = { ...INVOICE, lines, note: '', totals: computeTotals(lines) };
    const cells = cellsOf(partOf(build(invoice), 'xl/worksheets/sheet1.xml'));

    // 明細3行（14-16）→ 17 空行 → 18 小計 → 19-21 区分 → 22 合計
    expect([cells.get('F18')?.text, cells.get('H18')?.number]).toEqual(['小計（税抜）', 600]);
    expect([cells.get('F19')?.text, cells.get('H19')?.number]).toEqual(['非課税対象', 100]);
    expect([cells.get('F20')?.text, cells.get('H20')?.number]).toEqual(['免税対象', 200]);
    expect([cells.get('F21')?.text, cells.get('H21')?.number]).toEqual(['不課税対象', 300]);
    expect([cells.get('F22')?.text, cells.get('H22')?.number]).toEqual(['合計（税込）', 600]);
  });

  it('明細が0件のときは「明細が未入力です」を A:I に中央表示する', () => {
    const invoice = { ...INVOICE, lines: [], totals: computeTotals([]) };
    const spec = invoiceXlsxSpec(invoice, SETTINGS);
    const cells = cellsOf(partOf(build(invoice), 'xl/worksheets/sheet1.xml'));

    expect(cells.get('A14')?.text).toBe('明細が未入力です');
    expect(spec.merges).toContain('A14:I14');
    expect(spec.rowHeights?.[13]).toBe(36);
  });
});

/**
 * 請求書テンプレート（空の請求書）の Excel。PDF 帳票と同じ見出し・罫線・印刷設定で、
 * 設定の内容は入れず、宛先・発行元・日付・明細・備考・振込先は空のまま編集できることを確かめる。
 */
describe('invoiceTemplateXlsxSpec', () => {
  function buildTemplate(): Uint8Array {
    return createStyledXlsx(invoiceTemplateXlsxSpec(), '請求書テンプレート');
  }

  it('9列・A4縦・1ページ幅・フッタの印刷設定は請求書の Excel と同じ', () => {
    const spec = invoiceTemplateXlsxSpec();

    expect(spec.columnWidths).toEqual([17, 5, 27, 8, 7, 11, 12, 8, 14]);
    expect(spec.page).toEqual(invoiceXlsxSpec(INVOICE, SETTINGS).page);
  });

  it('見出しだけを入れ、発行元・宛先・日付・明細・備考・振込先の中身は空にする（設定の内容は入れない）', () => {
    const sheet = partOf(buildTemplate(), 'xl/worksheets/sheet1.xml');
    const cells = cellsOf(sheet);
    const text = (ref: string): string | null => cells.get(ref)?.text ?? null;
    const number = (ref: string): number | null => cells.get(ref)?.number ?? null;

    // タイトルとラベル（値は空）。
    expect(text('A1')).toBe('請 求 書');
    expect(text('A2')).toBe('INVOICE');
    expect([text('E1'), text('E2'), text('E3')]).toEqual(['請求書番号', '発行日', '支払期限']);
    expect([text('F1'), text('F2'), text('F3')]).toEqual([null, null, null]);

    // 宛先も発行元も空。
    expect([text('A5'), text('A6'), text('A7'), text('A8'), text('A9')]).toEqual([null, null, null, null, null]);
    expect([text('F5'), text('F6'), text('F7'), text('F8'), text('F9')]).toEqual([null, null, null, null, null]);
    for (const value of ['自社株式会社', 'TEL 03-1234-5678', '登録番号：T1234567890122', 'みずほ銀行 本店 普通 1234567', 'お世話になっております。']) {
      expect(sheet).not.toContain(value);
    }

    // ご請求金額の帯（金額は 0 の数値セル）。
    expect(text('A11')).toBe('ご請求金額');
    expect(text('D11')).toBe('（税込）');
    expect(number('G11')).toBe(0);

    // 明細の見出しは PDF と同じ。
    expect([
      text('A13'),
      text('B13'),
      text('C13'),
      text('D13'),
      text('E13'),
      text('F13'),
      text('G13'),
      text('H13'),
      text('I13'),
    ]).toEqual(['取引日時', 'No.', '品目', '数量', '単位', '単価（税抜）', '金額（税抜）', '税率', '金額（税込）']);

    // 14〜23行目は空の明細行（No だけ入る）。品目・金額は空。
    expect(number('B14')).toBe(1);
    expect(number('B23')).toBe(10);
    expect(text('C14')).toBe(null);
    expect(text('G14')).toBe(null);
    expect(text('I14')).toBe(null);
    expect(sheet).toContain('<c r="C14" s=');
    expect(sheet).toContain('<c r="I23" s=');
    expect(text('C24')).toBe(null);

    // 合計欄（25行目が小計、26行目が合計）。金額は 0。
    expect([text('F25'), number('H25')]).toEqual(['小計（税抜）', 0]);
    expect([text('F26'), number('H26')]).toEqual(['合計（税込）', 0]);
    // 左は備考とお振込先の見出しだけで、中身は空。
    expect([text('A25'), text('A26')]).toEqual(['備考', null]);
    expect([text('A28'), text('A29')]).toEqual(['お振込先', null]);
    // 請求書のデータは混ざらない。消費税の行も出さない。
    expect(sheet).not.toContain('株式会社テスト');
    expect(sheet).not.toContain('消費税（');
    expect(sheet).not.toContain('※ 消費税は');
  });

  it('セル結合と印刷設定を請求書の Excel と同じ位置に入れる', () => {
    const sheet = partOf(buildTemplate(), 'xl/worksheets/sheet1.xml');
    const merged = [...sheet.matchAll(/<mergeCell ref="([^"]+)"\/>/g)].map((match) => match[1]);

    expect(merged).toEqual([
      'A1:D1',
      'F1:I1',
      'A2:D2',
      'F2:I2',
      'F3:I3',
      'A5:C5',
      'F5:I5',
      'A6:E6',
      'F6:I6',
      'A7:E7',
      'F7:I7',
      'A8:E8',
      'F8:I8',
      'A9:E9',
      'F9:I9',
      'A11:C11',
      'D11:F11',
      'G11:I11',
      'A25:E25',
      'F25:G25',
      'A26:E26',
      'F26:G26',
      'A28:E28',
      'A29:E29',
    ]);
    expect(sheet).toContain('<sheetView showGridLines="0" workbookViewId="0"></sheetView>');
    expect(sheet).toContain('<sheetFormatPr defaultRowHeight="24"/>');
    expect(sheet).toContain('<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>');
    expect(sheet).toContain('<oddFooter>&amp;R&amp;P / &amp;N</oddFooter>');
    expect(partOf(buildTemplate(), 'xl/workbook.xml')).toContain(
      '<sheet name="請求書テンプレート" sheetId="1" r:id="rId1"/>',
    );
  });

  it('空の明細行にも罫線・金額書式・しま模様を付ける（入力しても帳票の見た目が崩れない）', () => {
    const bytes = buildTemplate();
    const cells = cellsOf(partOf(bytes, 'xl/worksheets/sheet1.xml'));
    const tables = styleTables(partOf(bytes, 'xl/styles.xml'));
    const style = (ref: string) => styleOf(tables, cells.get(ref)!);

    expect(cells.get('C14')?.styleId).toBeGreaterThan(0);
    expect(style('C14').border).not.toContain('<left style="thin">');
    expect(style('C14').border).toContain('<bottom style="thin">');
    expect(style('C14').fill).not.toContain('solid');
    // 2行目（15行目）は薄い背景。
    expect(style('C15').fill).toContain('FFFAFBFC');
    expect(style('F14').numFmt).toBe('¥#,##0');
    expect(style('G14').numFmt).toBe('¥#,##0');
    expect(style('D14').numFmt).toBe('0.###');
    expect(style('I23').numFmt).toBe('¥#,##0');
    // 見出しは下罫線だけ（縦罫線なし）。
    expect(style('C13').border).toContain('<bottom style="medium">');
    expect(style('C13').border).not.toContain('<left style="thin">');
    expect(style('C13').border).not.toContain('<right style="thin">');
    // 合計行は塗り + 太字。
    expect(style('F26').fill).toContain('FFF3F5F8');
    expect(style('F26').font).toContain('<b/>');
    expect(style('H26').fill).toContain('FFF3F5F8');
  });

  it('空の明細行は高さを固定しない（長い品目名を入れると Excel が行を伸ばせる）', () => {
    const spec = invoiceTemplateXlsxSpec();
    // 14〜23行目は高さ未指定、見出し（13行目）は 23pt。
    expect(spec.rowHeights?.slice(13, 23)).toEqual(Array.from({ length: 10 }, () => undefined));
    expect(spec.rowHeights?.[12]).toBe(23);
    const sheet = partOf(buildTemplate(), 'xl/worksheets/sheet1.xml');
    expect(sheet).toContain('<row r="14">');
    expect(sheet).toContain('<row r="23">');
    expect(sheet).not.toContain('<row r="14" ht=');
    expect(sheet).not.toContain('<row r="23" ht=');
    expect(sheet).toContain('<row r="13" ht="23" customHeight="1">');
  });

  it('結合セルの罫線と書式を結合範囲の全セルに敷く（宛先の下線が途中で切れない）', () => {
    const bytes = buildTemplate();
    const cells = cellsOf(partOf(bytes, 'xl/worksheets/sheet1.xml'));
    const tables = styleTables(partOf(bytes, 'xl/styles.xml'));

    for (const ref of ['A5', 'B5', 'C5']) {
      expect(styleOf(tables, cells.get(ref)!).border).toContain('<bottom style="medium">');
    }
    expect(cells.get('B5')?.text ?? null).toBe(null);
    expect(cells.get('D5')).toBeUndefined();
    // 発行元（右寄せ）も結合範囲の両セルに同じ書式。
    for (const ref of ['F5', 'G5', 'H5']) {
      expect(styleOf(tables, cells.get(ref)!).font).toContain('<sz val="10.5"/>');
    }
  });

  it('明細・合計・ご請求金額に数式を入れる（数量×単価・税込・小計・合計）', () => {
    const bytes = buildTemplate();
    const sheet = partOf(bytes, 'xl/worksheets/sheet1.xml');
    const formulas = formulasOf(sheet);
    const cells = cellsOf(sheet);

    // 金額（税抜）= floor(数量 × 単価)、金額（税込）= 金額（税抜）+ floor(金額（税抜）× 税率)。
    expect(formulas.get('G14')).toBe('IF(OR(D14="",F14=""),"",ROUNDDOWN(ROUND(D14*F14,6),0))');
    expect(formulas.get('G23')).toBe('IF(OR(D23="",F23=""),"",ROUNDDOWN(ROUND(D23*F23,6),0))');
    expect(formulas.get('I14')).toBe('IF(G14="","",G14+ROUNDDOWN(ROUND(G14*N(H14),6),0))');
    expect(formulas.get('I23')).toBe('IF(G23="","",G23+ROUNDDOWN(ROUND(G23*N(H23),6),0))');
    // 入力前の行はキャッシュを書かない（Excel が開いたときに計算する）。
    expect(sheet).toContain('<c r="G14"');
    expect(sheet).not.toMatch(/<c r="G14"[^>]*><f>[^<]*<\/f><v>/);
    expect(cells.get('G14')?.text ?? null).toBe(null);

    // 税率は数値のパーセント表示（0%）。SUMIF で税率ごとに集計できる。
    expect(styleOf(styleTables(partOf(bytes, 'xl/styles.xml')), cells.get('H14')!).numFmt).toBe('0%');

    // 小計 = 明細の金額（税抜）の合計、合計 = 小計 + 税率ごとに切り捨てた消費税。
    expect(formulas.get('H25')).toBe('SUM(G14:G23)');
    expect(formulas.get('H26')).toBe(
      'H25+ROUNDDOWN(ROUND(SUMIF(H14:H23,0.1,G14:G23)*0.1,6),0)+ROUNDDOWN(ROUND(SUMIF(H14:H23,0.08,G14:G23)*0.08,6),0)',
    );
    expect(formulas.get('G11')).toBe('H26');
    expect([cells.get('H25')?.number, cells.get('H26')?.number, cells.get('G11')?.number]).toEqual([0, 0, 0]);

    // 数式があるので、Excel を開いたときに再計算させる。
    expect(partOf(bytes, 'xl/workbook.xml')).toContain('<calcPr calcId="191029" fullCalcOnLoad="1"/>');
  });

});

describe('createStyledXlsx + invoiceXlsxSpec', () => {
  it('xl/styles.xml にフォント・塗り・罫線・表示形式を入れる', () => {
    const entries = readZip(build());
    expect([...entries.keys()]).toContain('xl/styles.xml');
    expect(decoder.decode(entries.get('[Content_Types].xml'))).toContain(
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    );
    expect(decoder.decode(entries.get('xl/_rels/workbook.xml.rels'))).toContain(
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"',
    );

    const styles = decoder.decode(entries.get('xl/styles.xml'));
    // カスタム表示形式は 164 以降。
    expect(styles).toContain('<numFmt numFmtId="164" formatCode="¥#,##0"/>');
    expect(styles).toContain('<numFmt numFmtId="165" formatCode="0.###"/>');
    // 見出し帯と合計の背景色。
    expect(styles).toContain('<fgColor rgb="FFEEF1F5"/>');
    expect(styles).toContain('<fgColor rgb="FFF3F5F8"/>');
    // 太字・ポイント指定・罫線（帳票と同じく横罫線だけ、細線は #dde1e7）。
    expect(styles).toContain('<sz val="24"/>');
    expect(styles).toContain('<top style="medium">');
    expect(styles).toContain('<bottom style="thin"><color rgb="FFDDE1E7"/></bottom>');
    expect(styles).not.toContain('<left style="thin">');
    expect(styles).not.toContain('<right style="thin">');
    // 必須の先頭2つの塗り（none / gray125）。
    expect(styles).toContain('<fill><patternFill patternType="none"/></fill>');
    expect(styles).toContain('<fill><patternFill patternType="gray125"/></fill>');
  });

  it('セルの s= からフォント・塗り・罫線・金額書式が引ける', () => {
    const bytes = build();
    const cells = cellsOf(partOf(bytes, 'xl/worksheets/sheet1.xml'));
    const tables = styleTables(partOf(bytes, 'xl/styles.xml'));
    const style = (ref: string) => styleOf(tables, cells.get(ref)!);

    // タイトルは 24pt 太字。
    expect(style('A1').font).toContain('<b/>');
    expect(style('A1').font).toContain('<sz val="24"/>');
    // 宛先は 15pt 太字 + 下罫線 medium。
    expect(style('A5').font).toContain('<sz val="15"/>');
    expect(style('A5').border).toContain('<bottom style="medium">');
    // ご請求金額の帯は背景 F3F5F8、上罫線 medium・下罫線 thin。
    expect(style('A11').fill).toContain('FFF3F5F8');
    expect(style('A11').border).toContain('<top style="medium">');
    expect(style('H11').fill).toContain('FFF3F5F8');
    expect(style('A11').border).toContain('<bottom style="thin">');
    // 明細の見出しは太字 + 背景 + 下罫線 medium だけ（縦罫線なし）。
    expect(style('C13').font).toContain('<b/>');
    expect(style('C13').fill).toContain('FFEEF1F5');
    expect(style('C13').border).toContain('<bottom style="medium">');
    expect(style('C13').border).not.toContain('<left style="thin">');
    expect(style('C13').border).not.toContain('<right style="thin">');
    // 明細は下罫線 thin だけ。偶数行（15行目）は薄い背景、金額（税抜）は太字。
    expect(style('I14').border).toContain('<bottom style="thin">');
    expect(style('I14').border).not.toContain('<left style="thin">');
    expect(style('C14').fill).not.toContain('solid');
    expect(style('C15').fill).toContain('FFFAFBFC');
    expect(style('G14').font).toContain('<b/>');
    // 合計行は塗り + 上罫線 medium、11.25pt 太字（24行目）。下罫線は引かない。
    expect(style('F24').fill).toContain('FFF3F5F8');
    expect(style('F24').border).toContain('<top style="medium">');
    expect(style('F24').border).not.toContain('<bottom style="medium">');
    expect(style('F24').font).toContain('<b/>');
    expect(style('F24').font).toContain('<sz val="11.25"/>');
    expect(style('H24').fill).toContain('FFF3F5F8');

    // 金額・数量は数値セル + 表示形式。
    expect(cells.get('G11')).toMatchObject({ number: 29920, text: null });
    expect(style('G11').numFmt).toBe('¥#,##0');
    expect(style('G14').numFmt).toBe('¥#,##0');
    expect(style('H23').numFmt).toBe('¥#,##0');
    expect(style('D14').numFmt).toBe('0.###');
    expect(cells.get('D14')?.number).toBe(2.5);
  });

  it('列幅・行の高さ・印刷設定・フッタをシート XML に正しい順序で入れる', () => {
    const sheet = partOf(build(), 'xl/worksheets/sheet1.xml');

    expect(sheet).toContain('<col min="1" max="1" width="17" customWidth="1"/>');
    expect(sheet).toContain('<col min="2" max="2" width="5" customWidth="1"/>');
    expect(sheet).toContain('<col min="3" max="3" width="27" customWidth="1"/>');
    expect(sheet).toContain('<col min="9" max="9" width="14" customWidth="1"/>');
    // 画面のグリッド線を隠して帳票らしく見せる。
    expect(sheet).toContain('<sheetView showGridLines="0" workbookViewId="0"></sheetView>');
    // 帳票の余白に合わせた行の高さ。
    expect(sheet).toContain('<row r="1" ht="31" customHeight="1">');
    expect(sheet).toContain('<row r="5" ht="26" customHeight="1">');
    expect(sheet).toContain('<row r="11" ht="46" customHeight="1">');
    expect(sheet).toContain('<row r="13" ht="23" customHeight="1">');
    expect(sheet).toContain('<row r="14" ht="24" customHeight="1">');

    expect(sheet).toContain('<printOptions horizontalCentered="1"/>');
    expect(sheet).toContain('<pageMargins left="0.59" right="0.59" top="0.59" bottom="0.59"');
    expect(sheet).toContain('<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>');
    expect(sheet).toContain('<headerFooter><oddFooter>&amp;R&amp;P / &amp;N</oddFooter></headerFooter>');
    // 幅を用紙に合わせるための sheetPr。
    expect(sheet).toContain('<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>');

    // 要素の順序（sheetViews → cols → sheetData → mergeCells → printOptions → pageMargins → pageSetup → headerFooter）。
    const order = [
      '<sheetPr>',
      '<sheetViews>',
      '<cols>',
      '<sheetData>',
      '</sheetData>',
      '<mergeCells',
      '<printOptions',
      '<pageMargins',
      '<pageSetup',
      '<headerFooter',
    ].map((tag) => sheet.indexOf(tag));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((position) => position >= 0)).toBe(true);

    expect(partOf(build(), 'xl/workbook.xml')).toContain('<sheet name="請求書" sheetId="1" r:id="rId1"/>');
  });

  it('スタイルを1つも使わなければ styles.xml を書かない（素の表のまま）', () => {
    const entries = readZip(createStyledXlsx({ rows: [['請求書番号', '金額'], ['INV-001', 11000]] }, '一覧'));

    expect([...entries.keys()]).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/worksheets/sheet1.xml',
    ]);
  });
});

describe('税込・税抜の併記（設定のトグル）', () => {
  it('オンならご請求金額の帯に税抜金額を併記する', () => {
    const cells = cellsOf(partOf(build(INVOICE, { ...SETTINGS, show_net_amount: 1 }), 'xl/worksheets/sheet1.xml'));

    expect(cells.get('A11')?.text ?? null).toBe('ご請求金額');
    expect(cells.get('D11')?.text ?? null).toBe('（税込） 税抜 ¥27,300');
    expect(cells.get('G11')?.number ?? null).toBe(29920);
  });

  it('オフ（既定）なら税抜を出さない', () => {
    const cells = cellsOf(partOf(build(), 'xl/worksheets/sheet1.xml'));

    expect(cells.get('D11')?.text ?? null).toBe('（税込）');
  });
});

describe('登録番号が未設定のとき（#151）', () => {
  it('セルに登録番号も「未登録事業者」も出さない', () => {
    const sheet = partOf(build(INVOICE, { ...SETTINGS, registration_no: '' }), 'xl/worksheets/sheet1.xml');
    const cells = cellsOf(sheet);

    expect(cells.get('F9')?.text ?? '').toBe('');
    expect(sheet).not.toContain('登録番号');
    expect(sheet).not.toContain('未登録事業者');
    // 発行元の社名は従来どおり。
    expect(cells.get('F5')?.text ?? null).toBe('自社株式会社');
  });
});
