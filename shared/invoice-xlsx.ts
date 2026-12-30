import { computeTotals, formatDateJa, formatMoney, formatQuantity, lineAmount, lineTaxIncluded } from './calc';
import type { Invoice, InvoiceLine, Settings } from './types';
import type { CellStyle, SheetRow, SheetSpec, StyledCell, XlsxCell } from './xlsx';

/**
 * 請求書1件の Excel を、PDF 帳票（`server/template.ts`）と同じ構成の A4 1枚に組む。
 *
 * 8列（A〜H）: タイトル・請求書番号・宛先/発行元・ご請求金額・明細・小計/消費税/合計・
 * 備考/振込先。セル結合・罫線・フォント・金額書式・印刷設定まで `SheetSpec` で指定し、
 * `createStyledXlsx` が `.xlsx` にする。金額は数値セル（`¥#,##0`）なので Excel で再計算できる。
 */

/** 品目名の列幅。折り返し行数の見積もりにも使う。 */
const NAME_WIDTH = 28;
/** 列幅。A=No、B=品目、C=数量、D=単位、E=単価、F=金額、G=税率、H=金額（税込）（合計欄の金額もここ）。 */
const COLUMN_WIDTHS = [5, NAME_WIDTH, 9, 6, 12, 14, 8, 14];
/** A〜F を結合したときの幅（備考・振込先の折り返し行数を見積もる）。 */
const NOTE_WIDTH = COLUMN_WIDTHS.slice(0, 6).reduce((total, width) => total + width, 0);

const MONEY_FORMAT = '¥#,##0';
const QUANTITY_FORMAT = '0.###';
const PERCENT_FORMAT = '0%';

const INK = '1A1F26';
const MUTED = '5C6673';
const FAINT = '7A828C';
const BAND = 'EEF1F5';
const STRIPE = 'FAFBFC';
const GRAND = 'F3F5F8';

/** 帳票の税率欄と同じ表記（`server/template.ts` の `rateLabel`）にそろえる。 */
function taxLabel(line: InvoiceLine): string {
  if (line.tax_rate === 0) return line.tax_category || '非課税';
  if (line.tax_rate === 8) return '8%（軽減）';
  return `${line.tax_rate}%`;
}

function styled(value: XlsxCell, style?: CellStyle): StyledCell {
  return { value, style };
}

/** 数式セル。`cached` は計算結果のキャッシュ（null なら書かず Excel に計算させる）。 */
function formulaCell(formula: string, cached: XlsxCell, style?: CellStyle): StyledCell {
  return { value: cached, style, formula };
}

/** 全角を2、半角を1として数えた表示幅。Excel の列幅は既定フォントの '0' の幅が1。 */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) < 0x1100 ? 1 : 2;
  return width;
}

/**
 * 折り返し表示の行の高さ（ポイント）を見積もる。
 * Excel は保存された高さをそのまま使うので、長い品目名や備考はここで伸ばしておく。
 */
function wrappedHeight(text: string, columnWidth: number, minHeight: number, lineHeight: number): number {
  const lines = text
    .split('\n')
    .reduce(
      (total, line) => total + Math.max(1, Math.ceil(displayWidth(line) / Math.max(columnWidth - 1, 1))),
      0,
    );
  return Math.max(minHeight, lines * lineHeight + 4);
}

// --- 見た目（帳票の CSS に相当） -------------------------------------------

const TITLE: CellStyle = { font: { bold: true, size: 24 }, valign: 'center' };
const TITLE_EN: CellStyle = { font: { size: 8, color: FAINT }, valign: 'center' };
const META_LABEL: CellStyle = { font: { size: 8, color: MUTED }, align: 'right', valign: 'center' };
const META_VALUE: CellStyle = { font: { bold: true, size: 9 }, align: 'right', valign: 'center' };

const TO_NAME: CellStyle = { font: { bold: true, size: 16 }, border: { bottom: 'medium' }, valign: 'bottom' };
const TO_LINE: CellStyle = { font: { size: 9, color: INK }, valign: 'center' };
const FROM_NAME: CellStyle = { font: { bold: true, size: 11 }, align: 'right', valign: 'center' };
const FROM_LINE: CellStyle = { font: { size: 8.5, color: MUTED }, valign: 'center' };

const AMOUNT_BAND: CellStyle['border'] = { top: 'medium', bottom: 'thin' };

const HEADER: CellStyle = {
  font: { bold: true, size: 9 },
  fill: BAND,
  border: 'thin',
  align: 'center',
  valign: 'center',
};
const HEADER_LEFT: CellStyle = { ...HEADER, align: 'left' };

const DETAIL_NO: CellStyle = { font: { size: 9, color: FAINT }, align: 'center', valign: 'center', border: 'thin' };
const DETAIL_NAME: CellStyle = { font: { size: 9 }, align: 'left', valign: 'center', wrap: true, border: 'thin' };
const DETAIL_QTY: CellStyle = {
  font: { size: 9 },
  align: 'right',
  valign: 'center',
  numFmt: QUANTITY_FORMAT,
  border: 'thin',
};
const DETAIL_UNIT: CellStyle = { font: { size: 9, color: MUTED }, align: 'center', valign: 'center', border: 'thin' };
const DETAIL_MONEY: CellStyle = {
  font: { size: 9 },
  align: 'right',
  valign: 'center',
  numFmt: MONEY_FORMAT,
  border: 'thin',
};
const DETAIL_RATE: CellStyle = { font: { size: 9, color: MUTED }, align: 'center', valign: 'center', border: 'thin' };
/** テンプレートの税率欄。数式で使えるよう数値のパーセント表示（10% は 0.1）にする。 */
const TEMPLATE_RATE: CellStyle = { ...DETAIL_RATE, numFmt: PERCENT_FORMAT };
const DETAIL_BLANK: CellStyle = { border: 'thin' };
const DETAIL_EMPTY: CellStyle = { font: { size: 9, color: FAINT }, align: 'center', valign: 'center', border: 'thin' };

const TOTAL_LABEL: CellStyle = { font: { size: 9, color: MUTED }, align: 'left', border: { bottom: 'thin' } };
const TOTAL_VALUE: CellStyle = {
  font: { size: 9 },
  align: 'right',
  numFmt: MONEY_FORMAT,
  border: { bottom: 'thin' },
};
const GRAND_LABEL: CellStyle = {
  font: { bold: true, size: 11 },
  fill: GRAND,
  align: 'left',
  border: { top: 'medium', bottom: 'medium' },
};
const GRAND_VALUE: CellStyle = {
  font: { bold: true, size: 11 },
  fill: GRAND,
  align: 'right',
  numFmt: MONEY_FORMAT,
  border: { top: 'medium', bottom: 'medium' },
};

const SIDE_HEADING: CellStyle = { font: { bold: true, size: 9, color: INK } };
const SIDE_BODY: CellStyle = { font: { size: 9, color: MUTED }, wrap: true, valign: 'top' };
const FINE: CellStyle = { font: { size: 8, color: FAINT } };

const TAX_NOTE = '※ 消費税は税率ごとに対価額を合計し、1円未満を切り捨てております。';
const LINE_TAX_NOTE = '※ 明細の金額（税込）は1行ごとに1円未満を切り捨てております。';

/** 明細の1行。罫線は全辺 thin、偶数行（0始まりの奇数番目）は背景を敷く。 */
function detailRow(line: InvoiceLine, index: number): SheetRow {
  const shaded = index % 2 === 1;
  const withStripe = (style: CellStyle): CellStyle => (shaded ? { ...style, fill: STRIPE } : style);
  return [
    styled(index + 1, withStripe(DETAIL_NO)),
    styled(line.name, withStripe(DETAIL_NAME)),
    styled(Number(formatQuantity(line.quantity_milli)), withStripe(DETAIL_QTY)),
    styled(line.unit, withStripe(DETAIL_UNIT)),
    styled(line.unit_price, withStripe(DETAIL_MONEY)),
    styled(lineAmount(line.quantity_milli, line.unit_price), withStripe(DETAIL_MONEY)),
    styled(taxLabel(line), withStripe(DETAIL_RATE)),
    styled(
      lineTaxIncluded(line.quantity_milli, line.unit_price, line.tax_rate),
      withStripe(DETAIL_MONEY),
    ),
  ];
}

/** テンプレートに置く空の明細行の数。PDF の帳票と同じ見出し・罫線で、そのまま入力できる。 */
const TEMPLATE_LINES = 10;

/**
 * テンプレートの1行。入力するセルは空のまま、金額欄は数式にしておく。
 * 罫線・表示形式・しま模様は請求書の明細と同じ。
 *
 * - 金額（税抜）: floor(数量 × 単価)（`lineAmount` と同じ）
 * - 金額（税込）: 金額（税抜） + floor(金額（税抜） × 税率)（`lineTaxIncluded` と同じ）
 */
function templateLineRow(index: number, rowNumber: number): SheetRow {
  const shaded = index % 2 === 1;
  const withStripe = (style: CellStyle): CellStyle => (shaded ? { ...style, fill: STRIPE } : style);
  const row = rowNumber;
  const amount = `IF(OR(C${row}="",E${row}=""),"",ROUNDDOWN(ROUND(C${row}*E${row},6),0))`;
  const taxIncluded = `IF(F${row}="","",F${row}+ROUNDDOWN(ROUND(F${row}*N(G${row}),6),0))`;
  return [
    styled(index + 1, withStripe(DETAIL_NO)),
    styled(null, withStripe(DETAIL_NAME)),
    styled(null, withStripe(DETAIL_QTY)),
    styled(null, withStripe(DETAIL_UNIT)),
    styled(null, withStripe(DETAIL_MONEY)),
    formulaCell(amount, null, withStripe(DETAIL_MONEY)),
    styled(null, withStripe(TEMPLATE_RATE)),
    formulaCell(taxIncluded, null, withStripe(DETAIL_MONEY)),
  ];
}

/** 列名（A, B, ...）を 0 始まりの列番号にする。 */
function columnIndex(name: string): number {
  let index = 0;
  for (const char of name) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

/**
 * 結合範囲の全セルに左上セルの書式を敷く。Excel は結合セルの罫線・塗りをセルごとに
 * 描くため、左上だけに付けると宛先の下線などが結合範囲の途中で切れる。値は左上にだけ残す。
 */
function spreadMergedStyles(rows: SheetRow[], merges: string[]): void {
  for (const ref of merges) {
    const match = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(ref);
    if (!match) continue;
    const [, fromCol, fromRow, toCol, toRow] = match;
    const firstRow = Number(fromRow) - 1;
    const lastRow = Number(toRow) - 1;
    const firstCol = columnIndex(fromCol as string);
    const lastCol = columnIndex(toCol as string);
    const origin = rows[firstRow]?.[firstCol];
    if (!origin || typeof origin !== 'object' || !origin.style) continue;
    for (let rowIndex = firstRow; rowIndex <= lastRow; rowIndex += 1) {
      const row = rows[rowIndex];
      if (!row) continue;
      for (let colIndex = firstCol; colIndex <= lastCol; colIndex += 1) {
        if (rowIndex === firstRow && colIndex === firstCol) continue;
        row[colIndex] = { value: null, style: origin.style };
      }
    }
  }
}

/**
 * 請求書テンプレート（空の請求書）の Excel を、PDF 帳票（`server/template.ts`）と同じ
 * 構成の A4 1枚に組む。設定の内容は入れず、発行元・宛先・請求書番号・日付・明細を
 * すべて空のまま残す（Excel でそのまま入力できる）。金額欄は数式にしておく。
 */
export function invoiceTemplateXlsxSpec(lineCount = TEMPLATE_LINES): SheetSpec {
  const rows: SheetRow[] = [];
  const rowHeights: (number | undefined)[] = [];
  const merges: string[] = [];
  // 13行目から明細、その次の空行の次が小計・合計（左の備考・振込先より右の行がある場合）。
  const lastDetailRow = 12 + lineCount;
  const subtotalRow = lastDetailRow + 2;
  const totalRow = lastDetailRow + 3;

  // 1〜3行目: タイトルと請求書番号・発行日・支払期限（値は空のまま）。
  rows.push([
    styled('請 求 書', TITLE),
    null,
    null,
    null,
    styled('請求書番号', META_LABEL),
    styled(null, META_VALUE),
    null,
    null,
  ]);
  rowHeights.push(34);
  merges.push('A1:D1', 'F1:H1');

  rows.push([
    styled('INVOICE', TITLE_EN),
    null,
    null,
    null,
    styled('発行日', META_LABEL),
    styled(null, META_VALUE),
    null,
    null,
  ]);
  rowHeights.push(15);
  merges.push('A2:D2', 'F2:H2');

  rows.push([
    null,
    null,
    null,
    null,
    styled('支払期限', META_LABEL),
    styled(null, META_VALUE),
    null,
    null,
  ]);
  rowHeights.push(15);
  merges.push('F3:H3');

  rows.push([]);
  rowHeights.push(12);

  // 5〜8行目: 左が宛先、右が発行元（どちらも空）。
  rows.push([
    styled(null, TO_NAME),
    null,
    null,
    null,
    null,
    null,
    styled(null, FROM_NAME),
    null,
  ]);
  rowHeights.push(24);
  merges.push('A5:F5', 'G5:H5');

  rows.push([
    styled(null, TO_LINE),
    null,
    null,
    null,
    null,
    null,
    styled(null, FROM_LINE),
    null,
  ]);
  rowHeights.push(14);
  merges.push('A6:F6', 'G6:H6');

  rows.push([
    styled(null, TO_LINE),
    null,
    null,
    null,
    null,
    null,
    styled(null, FROM_LINE),
    null,
  ]);
  rowHeights.push(14);
  merges.push('A7:F7', 'G7:H7');

  rows.push([
    styled(null, TO_LINE),
    null,
    null,
    null,
    null,
    null,
    styled(null, FROM_LINE),
    null,
  ]);
  rowHeights.push(14);
  merges.push('A8:F8', 'G8:H8');

  rows.push([]);
  rowHeights.push(14);

  // 10行目: ご請求金額。合計（税込）を参照する数式。
  const bandCell = (value: XlsxCell, extra: CellStyle = {}, formula?: string): StyledCell => {
    const style: CellStyle = { fill: BAND, border: AMOUNT_BAND, valign: 'center', ...extra };
    return formula ? formulaCell(formula, value, style) : styled(value, style);
  };
  rows.push([
    bandCell('ご請求金額', { font: { size: 10, color: MUTED }, align: 'left' }),
    bandCell(null),
    bandCell(null),
    bandCell('（税込）', { font: { size: 8, color: FAINT }, align: 'right' }),
    bandCell(null),
    bandCell(null),
    bandCell(0, { font: { bold: true, size: 18 }, align: 'right', numFmt: MONEY_FORMAT }, `H${totalRow}`),
    bandCell(null),
  ]);
  rowHeights.push(30);
  merges.push('A10:C10', 'D10:F10', 'G10:H10');

  rows.push([]);
  rowHeights.push(8);

  // 12行目: 明細の見出し。
  rows.push([
    styled('No', HEADER),
    styled('品目', HEADER_LEFT),
    styled('数量', HEADER),
    styled('単位', HEADER),
    styled('単価（税抜）', HEADER),
    styled('金額（税抜）', HEADER),
    styled('税率', HEADER),
    styled('金額（税込）', HEADER),
  ]);
  rowHeights.push(18);

  // 13行目から空の明細行。高さは固定せず Excel の自動調整に任せる（長い品目名を
  // 入力したときに折り返しへ合わせて行が伸びる。固定すると customHeight で切れる）。
  for (let index = 0; index < lineCount; index += 1) {
    rows.push(templateLineRow(index, 13 + index));
    rowHeights.push(undefined);
  }

  rows.push([]);
  rowHeights.push(8);

  // 右に小計・合計、左に備考・振込先（見出しだけで中身は空）。
  // 小計は明細の金額（税抜）の合計、合計は小計 + 税率ごとに切り捨てた消費税（`computeTotals` と同じ）。
  const detailRange = (column: string): string => `${column}13:${column}${lastDetailRow}`;
  const subtotalFormula = `SUM(${detailRange('F')})`;
  const totalFormula =
    `H${subtotalRow}` +
    `+ROUNDDOWN(ROUND(SUMIF(${detailRange('G')},0.1,${detailRange('F')})*0.1,6),0)` +
    `+ROUNDDOWN(ROUND(SUMIF(${detailRange('G')},0.08,${detailRange('F')})*0.08,6),0)`;
  const rightRows = [
    {
      label: styled('小計（税抜）', TOTAL_LABEL),
      value: formulaCell(subtotalFormula, 0, TOTAL_VALUE),
      height: 18,
    },
    {
      label: styled('合計（税込）', GRAND_LABEL),
      value: formulaCell(totalFormula, 0, GRAND_VALUE),
      height: 24,
    },
  ];

  const leftRows: { cell: StyledCell; merge: boolean; height: number }[] = [
    { cell: styled('備考', SIDE_HEADING), merge: true, height: 15 },
    { cell: styled(null, SIDE_BODY), merge: true, height: 15 },
    { cell: styled(null), merge: false, height: 8 },
    { cell: styled('お振込先', SIDE_HEADING), merge: true, height: 15 },
    { cell: styled(null, SIDE_BODY), merge: true, height: 15 },
  ];

  const blockCount = Math.max(leftRows.length, rightRows.length);
  for (let index = 0; index < blockCount; index += 1) {
    const left = leftRows[index];
    const right = rightRows[index];
    const rowNumber = rows.length + 1;
    rows.push([
      left ? left.cell : null,
      null,
      null,
      null,
      null,
      null,
      right ? right.label : null,
      right ? right.value : null,
    ]);
    if (left?.merge) merges.push(`A${rowNumber}:F${rowNumber}`);
    const height = Math.max(left?.height ?? 0, right?.height ?? 0);
    rowHeights.push(height > 0 ? height : undefined);
  }

  spreadMergedStyles(rows, merges);

  return {
    rows,
    columnWidths: [...COLUMN_WIDTHS],
    rowHeights,
    merges,
    page: {
      paperSize: 9,
      orientation: 'portrait',
      margins: { top: 0.59, right: 0.59, bottom: 0.59, left: 0.59 },
      fitToWidth: true,
      centerHorizontally: true,
      footer: '&R&P / &N',
    },
  };
}

export function invoiceXlsxSpec(invoice: Invoice, settings: Settings): SheetSpec {
  const customer = invoice.customer;
  const totals = computeTotals(invoice.lines);
  const addressee = `${customer.name} ${customer.honorific}`.trim();
  const toAddress = [customer.postal_code ? `〒${customer.postal_code}` : '', customer.address]
    .filter(Boolean)
    .join(' ');

  const rows: SheetRow[] = [];
  const rowHeights: (number | undefined)[] = [];
  const merges: string[] = [];

  // 1〜3行目: タイトルと請求書番号・発行日・支払期限（帳票のヘッダ）。
  rows.push([
    styled('請 求 書', TITLE),
    null,
    null,
    null,
    styled('請求書番号', META_LABEL),
    styled(invoice.number, META_VALUE),
    null,
    null,
  ]);
  rowHeights.push(34);
  merges.push('A1:D1', 'F1:H1');

  rows.push([
    styled('INVOICE', TITLE_EN),
    null,
    null,
    null,
    styled('発行日', META_LABEL),
    styled(formatDateJa(invoice.issue_date), META_VALUE),
    null,
    null,
  ]);
  rowHeights.push(15);
  merges.push('A2:D2', 'F2:H2');

  rows.push([
    null,
    null,
    null,
    null,
    styled('支払期限', META_LABEL),
    styled(formatDateJa(invoice.due_date), META_VALUE),
    null,
    null,
  ]);
  rowHeights.push(15);
  merges.push('F3:H3');

  rows.push([]);
  rowHeights.push(12);

  // 5〜8行目: 左が宛先、右が発行元。
  rows.push([
    styled(addressee, TO_NAME),
    null,
    null,
    null,
    null,
    null,
    styled(settings.company_name, FROM_NAME),
    null,
  ]);
  rowHeights.push(24);
  merges.push('A5:F5', 'G5:H5');

  rows.push([
    styled(customer.department, TO_LINE),
    null,
    null,
    null,
    null,
    null,
    styled(settings.address, FROM_LINE),
    null,
  ]);
  rowHeights.push(14);
  merges.push('A6:F6', 'G6:H6');

  rows.push([
    styled(toAddress, TO_LINE),
    null,
    null,
    null,
    null,
    null,
    styled(settings.tel ? `TEL ${settings.tel}` : '', FROM_LINE),
    null,
  ]);
  rowHeights.push(14);
  merges.push('A7:F7', 'G7:H7');

  rows.push([
    styled(customer.email, TO_LINE),
    null,
    null,
    null,
    null,
    null,
    // 登録番号が無ければ何も出さない（「未登録事業者」の明示は法令上の要求ではない。issue #151）。
    styled(settings.registration_no ? `登録番号：${settings.registration_no}` : '', FROM_LINE),
    null,
  ]);
  rowHeights.push(14);
  merges.push('A8:F8', 'G8:H8');

  rows.push([]);
  rowHeights.push(14);

  // 10行目: ご請求金額。A〜H 全体に帯を敷き、上下を罫線で挟む。
  const bandCell = (value: XlsxCell, extra: CellStyle = {}): StyledCell =>
    styled(value, { fill: BAND, border: AMOUNT_BAND, valign: 'center', ...extra });
  rows.push([
    bandCell('ご請求金額', { font: { size: 10, color: MUTED }, align: 'left' }),
    bandCell(null),
    bandCell(null),
    // 税抜併記のときは、税込の隣に「税抜 ¥100,000」を小さく並べる。
    bandCell(
      settings.show_net_amount ? `（税込）税抜 ¥${formatMoney(totals.subtotal)}` : '（税込）',
      { font: { size: 8, color: FAINT }, align: 'right' },
    ),
    bandCell(null),
    bandCell(null),
    bandCell(totals.total, { font: { bold: true, size: 18 }, align: 'right', numFmt: MONEY_FORMAT }),
    bandCell(null),
  ]);
  rowHeights.push(30);
  merges.push('A10:C10', 'D10:F10', 'G10:H10');

  rows.push([]);
  rowHeights.push(8);

  // 12行目: 明細の見出し。
  rows.push([
    styled('No', HEADER),
    styled('品目', HEADER_LEFT),
    styled('数量', HEADER),
    styled('単位', HEADER),
    styled('単価（税抜）', HEADER),
    styled('金額（税抜）', HEADER),
    styled('税率', HEADER),
    styled('金額（税込）', HEADER),
  ]);
  rowHeights.push(18);

  // 13行目から明細。品目が長ければ折り返しに合わせて行を伸ばす。
  if (invoice.lines.length === 0) {
    rows.push([
      styled(null, DETAIL_BLANK),
      styled('明細が未入力です', DETAIL_EMPTY),
      ...Array.from({ length: 6 }, () => styled(null, DETAIL_BLANK)),
    ]);
    rowHeights.push(18);
  }
  for (const [index, line] of invoice.lines.entries()) {
    rows.push(detailRow(line, index));
    rowHeights.push(wrappedHeight(line.name, NAME_WIDTH, 18, 12));
  }

  // 明細の次の空行の次から、右に小計・消費税・合計、左に備考・振込先を並べる。
  rows.push([]);
  rowHeights.push(8);

  const rightLines: { label: string; amount: number; grand: boolean }[] = [
    { label: '小計（税抜）', amount: totals.subtotal, grand: false },
  ];
  // 適格請求書の「税率ごとに区分して合計した対価の額」と税額（issue #118）。
  for (const group of totals.taxGroups) {
    if (group.rate > 0) {
      rightLines.push({ label: `${group.rate}%対象（税抜）`, amount: group.base, grand: false });
      rightLines.push({ label: `消費税（${group.rate}%）`, amount: group.tax, grand: false });
    }
  }
  // 0% は PDF と同じく税区分ごとに対価額を出す（非課税 / 不課税 / 免税 / 対象外）。
  const taxFreeByCategory = new Map<string, number>();
  for (const line of invoice.lines) {
    if (line.tax_rate !== 0) continue;
    const category = line.tax_category || '非課税';
    taxFreeByCategory.set(
      category,
      (taxFreeByCategory.get(category) ?? 0) + lineAmount(line.quantity_milli, line.unit_price),
    );
  }
  for (const [category, base] of taxFreeByCategory) {
    rightLines.push({ label: `${category}対象`, amount: base, grand: false });
  }
  rightLines.push({ label: '合計（税込）', amount: totals.total, grand: true });

  const rightRows = rightLines.map((line) => ({
    label: styled(line.label, line.grand ? GRAND_LABEL : TOTAL_LABEL),
    value: styled(line.amount, line.grand ? GRAND_VALUE : TOTAL_VALUE),
    height: line.grand ? 24 : 18,
  }));

  const leftRows: { cell: StyledCell; merge: boolean; height: number }[] = [];
  if (invoice.note) {
    leftRows.push({ cell: styled('備考', SIDE_HEADING), merge: true, height: 15 });
    leftRows.push({
      cell: styled(invoice.note, SIDE_BODY),
      merge: true,
      height: wrappedHeight(invoice.note, NOTE_WIDTH, 15, 12),
    });
  }
  if (settings.bank_info) {
    if (leftRows.length > 0) leftRows.push({ cell: styled(null), merge: false, height: 8 });
    leftRows.push({ cell: styled('お振込先', SIDE_HEADING), merge: true, height: 15 });
    leftRows.push({
      cell: styled(settings.bank_info, SIDE_BODY),
      merge: true,
      height: wrappedHeight(settings.bank_info, NOTE_WIDTH, 15, 12),
    });
  }

  const blockCount = Math.max(leftRows.length, rightRows.length);
  for (let index = 0; index < blockCount; index += 1) {
    const left = leftRows[index];
    const right = rightRows[index];
    const rowNumber = rows.length + 1;
    rows.push([
      left ? left.cell : null,
      null,
      null,
      null,
      null,
      null,
      right ? right.label : null,
      right ? right.value : null,
    ]);
    if (left?.merge) merges.push(`A${rowNumber}:F${rowNumber}`);
    const height = Math.max(left?.height ?? 0, right?.height ?? 0);
    rowHeights.push(height > 0 ? height : undefined);
  }

  // 末尾の注記。消費税がなければ出さない（帳票と同じ）。
  if (totals.taxTotal > 0) {
    const rowNumber = rows.length + 1;
    rows.push([styled(TAX_NOTE, FINE)]);
    rowHeights.push(15);
    merges.push(`A${rowNumber}:H${rowNumber}`);

    const lineNoteRow = rows.length + 1;
    rows.push([styled(LINE_TAX_NOTE, FINE)]);
    rowHeights.push(15);
    merges.push(`A${lineNoteRow}:H${lineNoteRow}`);
  }

  spreadMergedStyles(rows, merges);

  return {
    rows,
    columnWidths: [...COLUMN_WIDTHS],
    rowHeights,
    merges,
    page: {
      paperSize: 9,
      orientation: 'portrait',
      margins: { top: 0.59, right: 0.59, bottom: 0.59, left: 0.59 },
      fitToWidth: true,
      centerHorizontally: true,
      footer: '&R&P / &N',
    },
  };
}
