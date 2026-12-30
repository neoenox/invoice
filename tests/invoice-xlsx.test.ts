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

function build(invoice: Invoice = INVOICE, settings: Settings = SETTINGS): Uint8Array {
  return createStyledXlsx(invoiceXlsxSpec(invoice, settings), '請求書');
}

describe('invoiceXlsxSpec', () => {
  it('8列・A4縦・1ページ幅・フッタにページ番号を指定する', () => {
    const spec = invoiceXlsxSpec(INVOICE, SETTINGS);

    expect(spec.columnWidths).toEqual([5, 28, 9, 6, 12, 14, 8, 14]);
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

    // 5〜8行目: 左が宛先、右が発行元。
    expect(text('A5')).toBe('株式会社テスト 御中');
    expect(text('A6')).toBe('購買部');
    expect(text('A7')).toBe('〒100-0001 東京都千代田区千代田1-1');
    expect(text('A8')).toBe('buyer@example.com');
    expect(text('G5')).toBe('自社株式会社');
    expect(text('G6')).toBe('東京都渋谷区1-2-3');
    expect(text('G7')).toBe('TEL 03-1234-5678');
    expect(text('G8')).toBe('登録番号：T1234567890122');

    // 10行目: ご請求金額（税込合計は数値セル）。
    expect(text('A10')).toBe('ご請求金額');
    expect(text('D10')).toBe('（税込）');
    expect(number('G10')).toBe(29920);

    // 12行目が見出し、13行目から明細。
    expect([
      text('A12'),
      text('B12'),
      text('C12'),
      text('D12'),
      text('E12'),
      text('F12'),
      text('G12'),
      text('H12'),
    ]).toEqual(['No', '品目', '数量', '単位', '単価（税抜）', '金額（税抜）', '税率', '金額（税込）']);
    expect([
      number('A13'),
      text('B13'),
      number('C13'),
      text('D13'),
      number('E13'),
      number('F13'),
      text('G13'),
      number('H13'),
    ]).toEqual([1, '作業', 2.5, '式', 10000, 25000, '10%', 27500]);
    expect(text('G14')).toBe('8%（軽減）');
    expect(text('G15')).toBe('非課税');
    // 税込金額は行ごとに税額を出して足す（10%: 27500 / 8%: 1620 / 非課税: 800）。
    expect([number('H13'), number('H14'), number('H15')]).toEqual([27500, 1620, 800]);

    // 16行目が空行、17行目から小計・税率ごとの対価額と税額・合計（右）と備考・振込先（左）。
    expect([text('G17'), number('H17')]).toEqual(['小計（税抜）', 27300]);
    // 適格請求書の「税率ごとに区分して合計した対価の額」と税額（issue #118）。
    expect([text('G18'), number('H18')]).toEqual(['10%対象（税抜）', 25000]);
    expect([text('G19'), number('H19')]).toEqual(['消費税（10%）', 2500]);
    expect([text('G20'), number('H20')]).toEqual(['8%対象（税抜）', 1500]);
    expect([text('G21'), number('H21')]).toEqual(['消費税（8%）', 120]);
    expect([text('G22'), number('H22')]).toEqual(['非課税対象', 800]);
    expect([text('G23'), number('H23')]).toEqual(['合計（税込）', 29920]);
    expect([text('A17'), text('A18')]).toEqual(['備考', 'お世話になっております。']);
    expect([text('A20'), text('A21')]).toEqual(['お振込先', 'みずほ銀行 本店 普通 1234567']);

    // 末尾の注記。
    expect(text('A24')).toBe('※ 消費税は税率ごとに対価額を合計し、1円未満を切り捨てております。');
    expect(text('A25')).toBe('※ 明細の金額（税込）は1行ごとに1円未満を切り捨てております。');
  });

  it('セル結合を帳票の区切りに合わせて指定する', () => {
    const merged = [...partOf(build(), 'xl/worksheets/sheet1.xml').matchAll(/<mergeCell ref="([^"]+)"\/>/g)].map(
      (match) => match[1],
    );

    expect(merged).toEqual([
      'A1:D1',
      'F1:H1',
      'A2:D2',
      'F2:H2',
      'F3:H3',
      'A5:F5',
      'G5:H5',
      'A6:F6',
      'G6:H6',
      'A7:F7',
      'G7:H7',
      'A8:F8',
      'G8:H8',
      'A10:C10',
      'D10:F10',
      'G10:H10',
      'A17:F17',
      'A18:F18',
      'A20:F20',
      'A21:F21',
      'A24:H24',
      'A25:H25',
    ]);
  });

  it('長い品目名と備考は折り返しに合わせて行を伸ばす', () => {
    const longName = 'とても長い品目名の確認用の文章です。'.repeat(3);
    const spec = invoiceXlsxSpec(
      { ...INVOICE, lines: [{ ...LINES[0]!, name: longName }], totals: computeTotals([LINES[0]!]) },
      SETTINGS,
    );
    // 13行目が明細（品目名で伸びる）、16行目が備考の本文。
    expect(spec.rowHeights?.[12]).toBeGreaterThan(18);
    expect(spec.merges).toContain('A16:F16');
    expect(spec.rowHeights?.[15]).toBeGreaterThan(15);
  });

  it('消費税がないときは消費税の行と注記を出さない', () => {
    const line: InvoiceLine = { item_id: null, name: '値引き', quantity_milli: 1000, unit: '式', unit_price: 100, tax_rate: 0 };
    const invoice = { ...INVOICE, lines: [line], note: '', totals: computeTotals([line]) };
    const sheet = partOf(build(invoice), 'xl/worksheets/sheet1.xml');

    expect(sheet).not.toContain('消費税（');
    expect(sheet).not.toContain('※ 消費税は');
    // 明細1行 → 13行目が明細、14行目が空行、15行目が小計・16行目が非課税対象・17行目が合計。
    const cells = cellsOf(sheet);
    expect([cells.get('G15')?.text, cells.get('H15')?.number]).toEqual(['小計（税抜）', 100]);
    expect([cells.get('G16')?.text, cells.get('H16')?.number]).toEqual(['非課税対象', 100]);
    expect([cells.get('G17')?.text, cells.get('H17')?.number]).toEqual(['合計（税込）', 100]);
    // 備考が空なので備考の見出しは出さず、振込先だけを A:F に結合する。
    expect(sheet).not.toContain('備考');
    expect(cells.get('A15')?.text).toBe('お振込先');
    expect(cells.get('A16')?.text).toBe('みずほ銀行 本店 普通 1234567');
  });

  it('0% は税区分ごとに対価額を出す（PDF と同じ）', () => {
    const lines: InvoiceLine[] = [
      { item_id: null, name: '非課税A', quantity_milli: 1000, unit: '式', unit_price: 100, tax_rate: 0, tax_category: '非課税' },
      { item_id: null, name: '免税B', quantity_milli: 1000, unit: '式', unit_price: 200, tax_rate: 0, tax_category: '免税' },
      { item_id: null, name: '不課税C', quantity_milli: 1000, unit: '式', unit_price: 300, tax_rate: 0, tax_category: '不課税' },
    ];
    const invoice = { ...INVOICE, lines, note: '', totals: computeTotals(lines) };
    const cells = cellsOf(partOf(build(invoice), 'xl/worksheets/sheet1.xml'));

    // 明細3行（13-15）→ 16 空行 → 17 小計 → 18-20 区分 → 21 合計
    expect([cells.get('G17')?.text, cells.get('H17')?.number]).toEqual(['小計（税抜）', 600]);
    expect([cells.get('G18')?.text, cells.get('H18')?.number]).toEqual(['非課税対象', 100]);
    expect([cells.get('G19')?.text, cells.get('H19')?.number]).toEqual(['免税対象', 200]);
    expect([cells.get('G20')?.text, cells.get('H20')?.number]).toEqual(['不課税対象', 300]);
    expect([cells.get('G21')?.text, cells.get('H21')?.number]).toEqual(['合計（税込）', 600]);
  });
});

/**
 * 請求書テンプレート（空の請求書）の Excel。PDF 帳票と同じ見出し・罫線・印刷設定で、
 * 発行元と振込先は設定から入り、宛先・日付・明細は空のまま編集できることを確かめる。
 */
describe('invoiceTemplateXlsxSpec', () => {
  function buildTemplate(): Uint8Array {
    return createStyledXlsx(invoiceTemplateXlsxSpec(), '請求書テンプレート');
  }

  it('8列・A4縦・1ページ幅・フッタの印刷設定は請求書の Excel と同じ', () => {
    const spec = invoiceTemplateXlsxSpec();

    expect(spec.columnWidths).toEqual([5, 28, 9, 6, 12, 14, 8, 14]);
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
    expect([text('A5'), text('A6'), text('A7'), text('A8')]).toEqual([null, null, null, null]);
    expect([text('G5'), text('G6'), text('G7'), text('G8')]).toEqual([null, null, null, null]);
    for (const value of ['自社株式会社', 'TEL 03-1234-5678', '登録番号：T1234567890122', 'みずほ銀行 本店 普通 1234567', 'お世話になっております。']) {
      expect(sheet).not.toContain(value);
    }

    // ご請求金額の帯（金額は 0 の数値セル）。
    expect(text('A10')).toBe('ご請求金額');
    expect(text('D10')).toBe('（税込）');
    expect(number('G10')).toBe(0);

    // 明細の見出しは PDF と同じ。
    expect([
      text('A12'),
      text('B12'),
      text('C12'),
      text('D12'),
      text('E12'),
      text('F12'),
      text('G12'),
      text('H12'),
    ]).toEqual(['No', '品目', '数量', '単位', '単価（税抜）', '金額（税抜）', '税率', '金額（税込）']);

    // 13〜22行目は空の明細行（No だけ入る）。品目・金額は空。
    expect(number('A13')).toBe(1);
    expect(number('A22')).toBe(10);
    expect(text('B13')).toBe(null);
    expect(text('F13')).toBe(null);
    expect(text('H13')).toBe(null);
    expect(sheet).toContain('<c r="B13" s=');
    expect(sheet).toContain('<c r="H22" s=');
    expect(text('B23')).toBe(null);

    // 合計欄（24行目が小計、25行目が合計）。金額は 0。
    expect([text('G24'), number('H24')]).toEqual(['小計（税抜）', 0]);
    expect([text('G25'), number('H25')]).toEqual(['合計（税込）', 0]);
    // 左は備考とお振込先の見出しだけで、中身は空。
    expect([text('A24'), text('A25')]).toEqual(['備考', null]);
    expect([text('A27'), text('A28')]).toEqual(['お振込先', null]);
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
      'F1:H1',
      'A2:D2',
      'F2:H2',
      'F3:H3',
      'A5:F5',
      'G5:H5',
      'A6:F6',
      'G6:H6',
      'A7:F7',
      'G7:H7',
      'A8:F8',
      'G8:H8',
      'A10:C10',
      'D10:F10',
      'G10:H10',
      'A24:F24',
      'A25:F25',
      'A27:F27',
      'A28:F28',
    ]);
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

    expect(cells.get('B13')?.styleId).toBeGreaterThan(0);
    expect(style('B13').border).toContain('<left style="thin">');
    expect(style('B13').border).toContain('<bottom style="thin">');
    expect(style('B13').fill).not.toContain('solid');
    // 2行目（14行目）は薄い背景。
    expect(style('B14').fill).toContain('FFFAFBFC');
    expect(style('E13').numFmt).toBe('¥#,##0');
    expect(style('F13').numFmt).toBe('¥#,##0');
    expect(style('C13').numFmt).toBe('0.###');
    expect(style('H22').numFmt).toBe('¥#,##0');
    // 合計行は塗り + 太字。
    expect(style('G25').fill).toContain('FFF3F5F8');
    expect(style('G25').font).toContain('<b/>');
  });

  it('空の明細行は高さを固定しない（長い品目名を入れると Excel が行を伸ばせる）', () => {
    const spec = invoiceTemplateXlsxSpec();
    // 13〜22行目は高さ未指定、見出し（12行目）は従来どおり 18pt。
    expect(spec.rowHeights?.slice(12, 22)).toEqual(Array.from({ length: 10 }, () => undefined));
    expect(spec.rowHeights?.[11]).toBe(18);
    const sheet = partOf(buildTemplate(), 'xl/worksheets/sheet1.xml');
    expect(sheet).toContain('<row r="13">');
    expect(sheet).toContain('<row r="22">');
    expect(sheet).not.toContain('<row r="13" ht=');
    expect(sheet).not.toContain('<row r="22" ht=');
    expect(sheet).toContain('<row r="12" ht="18" customHeight="1">');
  });

  it('結合セルの罫線と書式を結合範囲の全セルに敷く（宛先の下線が途中で切れない）', () => {
    const bytes = buildTemplate();
    const cells = cellsOf(partOf(bytes, 'xl/worksheets/sheet1.xml'));
    const tables = styleTables(partOf(bytes, 'xl/styles.xml'));

    for (const ref of ['A5', 'B5', 'C5', 'D5', 'E5', 'F5']) {
      expect(styleOf(tables, cells.get(ref)!).border).toContain('<bottom style="medium">');
    }
    expect(cells.get('B5')?.text ?? null).toBe(null);
    // 発行元（右寄せ）も結合範囲の両セルに同じ書式。
    expect(styleOf(tables, cells.get('G5')!).font).toContain('<sz val="11"/>');
    expect(styleOf(tables, cells.get('H5')!).font).toContain('<sz val="11"/>');
  });

  it('明細・合計・ご請求金額に数式を入れる（数量×単価・税込・小計・合計）', () => {
    const bytes = buildTemplate();
    const sheet = partOf(bytes, 'xl/worksheets/sheet1.xml');
    const formulas = formulasOf(sheet);
    const cells = cellsOf(sheet);

    // 金額（税抜）= floor(数量 × 単価)、金額（税込）= 金額（税抜）+ floor(金額（税抜）× 税率)。
    expect(formulas.get('F13')).toBe('IF(OR(C13="",E13=""),"",ROUNDDOWN(ROUND(C13*E13,6),0))');
    expect(formulas.get('F22')).toBe('IF(OR(C22="",E22=""),"",ROUNDDOWN(ROUND(C22*E22,6),0))');
    expect(formulas.get('H13')).toBe('IF(F13="","",F13+ROUNDDOWN(ROUND(F13*N(G13),6),0))');
    expect(formulas.get('H22')).toBe('IF(F22="","",F22+ROUNDDOWN(ROUND(F22*N(G22),6),0))');
    // 入力前の行はキャッシュを書かない（Excel が開いたときに計算する）。
    expect(sheet).toContain('<c r="F13"');
    expect(sheet).not.toMatch(/<c r="F13"[^>]*><f>[^<]*<\/f><v>/);
    expect(cells.get('F13')?.text ?? null).toBe(null);

    // 税率は数値のパーセント表示（0%）。SUMIF で税率ごとに集計できる。
    expect(styleOf(styleTables(partOf(bytes, 'xl/styles.xml')), cells.get('G13')!).numFmt).toBe('0%');

    // 小計 = 明細の金額（税抜）の合計、合計 = 小計 + 税率ごとに切り捨てた消費税。
    expect(formulas.get('H24')).toBe('SUM(F13:F22)');
    expect(formulas.get('H25')).toBe(
      'H24+ROUNDDOWN(ROUND(SUMIF(G13:G22,0.1,F13:F22)*0.1,6),0)+ROUNDDOWN(ROUND(SUMIF(G13:G22,0.08,F13:F22)*0.08,6),0)',
    );
    expect(formulas.get('G10')).toBe('H25');
    expect([cells.get('H24')?.number, cells.get('H25')?.number, cells.get('G10')?.number]).toEqual([0, 0, 0]);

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
    // 太字・ポイント指定・罫線の太さ。
    expect(styles).toContain('<sz val="24"/>');
    expect(styles).toContain('<left style="thin">');
    expect(styles).toContain('<top style="medium">');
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
    // 宛先は 16pt 太字 + 下罫線 medium。
    expect(style('A5').font).toContain('<sz val="16"/>');
    expect(style('A5').border).toContain('<bottom style="medium">');
    // ご請求金額の帯は背景 EEF1F5、上罫線 medium・下罫線 thin。
    expect(style('A10').fill).toContain('FFEEF1F5');
    expect(style('A10').border).toContain('<top style="medium">');
    expect(style('H10').fill).toContain('FFEEF1F5');
    expect(style('A10').border).toContain('<bottom style="thin">');
    // 明細の見出しは太字 + 背景 + 全罫線。
    expect(style('B12').font).toContain('<b/>');
    expect(style('B12').fill).toContain('FFEEF1F5');
    expect(style('B12').border).toContain('<left style="thin">');
    expect(style('B12').border).toContain('<right style="thin">');
    // 明細は罫線だけのセルも含めて全辺 thin。偶数行は薄い背景。
    expect(style('H13').border).toContain('<bottom style="thin">');
    expect(style('B13').fill).not.toContain('solid');
    expect(style('B14').fill).toContain('FFFAFBFC');
    // 合計行は塗り + 上下 medium、11pt 太字（税率ごとの対価額が増えて 23 行目）。
    expect(style('G23').fill).toContain('FFF3F5F8');
    expect(style('G23').border).toContain('<top style="medium">');
    expect(style('G23').border).toContain('<bottom style="medium">');
    expect(style('G23').font).toContain('<b/>');
    expect(style('G23').font).toContain('<sz val="11"/>');

    // 金額・数量は数値セル + 表示形式。
    expect(cells.get('G10')).toMatchObject({ number: 29920, text: null });
    expect(style('G10').numFmt).toBe('¥#,##0');
    expect(style('F13').numFmt).toBe('¥#,##0');
    expect(style('H21').numFmt).toBe('¥#,##0');
    expect(style('C13').numFmt).toBe('0.###');
    expect(cells.get('C13')?.number).toBe(2.5);
  });

  it('列幅・行の高さ・印刷設定・フッタをシート XML に正しい順序で入れる', () => {
    const sheet = partOf(build(), 'xl/worksheets/sheet1.xml');

    expect(sheet).toContain('<col min="1" max="1" width="5" customWidth="1"/>');
    expect(sheet).toContain('<col min="2" max="2" width="28" customWidth="1"/>');
    expect(sheet).toContain('<col min="8" max="8" width="14" customWidth="1"/>');
    // 帳票の余白に合わせた行の高さ。
    expect(sheet).toContain('<row r="1" ht="34" customHeight="1">');
    expect(sheet).toContain('<row r="5" ht="24" customHeight="1">');
    expect(sheet).toContain('<row r="10" ht="30" customHeight="1">');
    expect(sheet).toContain('<row r="12" ht="18" customHeight="1">');
    expect(sheet).toContain('<row r="13" ht="18" customHeight="1">');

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

    expect(cells.get('A10')?.text ?? null).toBe('ご請求金額');
    expect(cells.get('D10')?.text ?? null).toBe('（税込）税抜 ¥27,300');
    expect(cells.get('G10')?.number ?? null).toBe(29920);
  });

  it('オフ（既定）なら税抜を出さない', () => {
    const cells = cellsOf(partOf(build(), 'xl/worksheets/sheet1.xml'));

    expect(cells.get('D10')?.text ?? null).toBe('（税込）');
  });
});

describe('登録番号が未設定のとき（#151）', () => {
  it('セルに登録番号も「未登録事業者」も出さない', () => {
    const cells = cellsOf(partOf(build(INVOICE, { ...SETTINGS, registration_no: '' }), 'xl/worksheets/sheet1.xml'));

    expect(cells.get('G8')?.text ?? '').toBe('');
    expect(cells.get('G8')?.text ?? '').not.toContain('未登録事業者');
    // 発行元の社名は従来どおり。
    expect(cells.get('G5')?.text ?? null).toBe('自社株式会社');
  });
});
