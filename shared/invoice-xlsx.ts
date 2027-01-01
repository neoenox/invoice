import { computeTotals, formatDateJa, formatMoney, formatQuantity, formatTradedAt, lineAmount, lineTaxIncluded } from './calc';
import type { Invoice, InvoiceLine, Settings } from './types';
import type { CellStyle, SheetRow, SheetSpec, StyledCell, XlsxCell } from './xlsx';

/**
 * 請求書1件の Excel を、PDF 帳票（`server/template.ts`）と同じ構成の A4 1枚に組む。
 *
 * 9列（A〜I）: タイトル・請求書番号・宛先/発行元・ご請求金額・明細・小計/消費税/合計・
 * 備考/振込先。PDF 帳票の CSS（罫線・余白・文字サイズ・色・行の流れ）に合わせ、
 * 表は横罫線だけ、金額帯と合計欄は PDF と同じ背景色・位置にする。
 * セル結合・フォント・金額書式・印刷設定まで `SheetSpec` で指定し、
 * `createStyledXlsx` が `.xlsx` にする。金額は数値セル（`¥#,##0`）なので Excel で再計算できる。
 */

/** 列幅。A=取引日時、B=No、C=品目、D=数量、E=単位、F=単価、G=金額（税抜）、H=税率、I=金額（税込）。 */
const COLUMN_WIDTHS = [17, 5, 27, 8, 7, 11, 12, 8, 14];
/** 品目名の列幅。折り返し行数の見積もりにも使う。 */
const NAME_WIDTH = COLUMN_WIDTHS[2] as number;
/** A〜E を結合したときの幅（備考・振込先・注記の折り返し行数を見積もる）。 */
const NOTE_WIDTH = COLUMN_WIDTHS.slice(0, 5).reduce((total, width) => total + width, 0);

const MONEY_FORMAT = '¥#,##0';
const QUANTITY_FORMAT = '0.###';
const PERCENT_FORMAT = '0%';

const INK = '1A1F26';
const DARK = '3D4652';
const MUTED = '5C6673';
const FAINT = '7A828C';
const FINE_INK = '8A929C';
const BAND = 'EEF1F5';
const STRIPE = 'FAFBFC';
const GRAND = 'F3F5F8';

/** 帳票の税率欄と同じ表記（`server/template.ts` の `rateLabel`）にそろえる。 */
function taxLabel(line: InvoiceLine): string {
  if (line.tax_rate === 0) return line.tax_category || '非課税';
  if (line.tax_rate === 8) return '8%※';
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
const TITLE_EN: CellStyle = { font: { size: 7.5, color: FAINT }, valign: 'center' };
const META_LABEL: CellStyle = { font: { size: 8.5, color: MUTED }, align: 'right', valign: 'center' };
const META_VALUE: CellStyle = { font: { bold: true, size: 8.5 }, align: 'right', valign: 'center' };

const TO_NAME: CellStyle = { font: { bold: true, size: 15 }, border: { bottom: 'medium' }, valign: 'center' };
const TO_DEPT: CellStyle = { font: { size: 9.5, color: INK }, valign: 'center' };
const TO_LINE: CellStyle = { font: { size: 8.5, color: DARK }, valign: 'center' };
const FROM_NAME: CellStyle = { font: { bold: true, size: 10.5 }, align: 'right', valign: 'center' };
const FROM_LINE: CellStyle = { font: { size: 8.25, color: DARK }, align: 'right', valign: 'center' };

const AMOUNT_BAND: CellStyle['border'] = { top: 'medium', bottom: 'thin' };
const AMOUNT_LABEL: CellStyle = {
  fill: GRAND,
  border: AMOUNT_BAND,
  font: { size: 9, color: DARK },
  align: 'left',
  valign: 'center',
};
const AMOUNT_NOTE: CellStyle = {
  fill: GRAND,
  border: AMOUNT_BAND,
  font: { size: 8.25, color: MUTED },
  align: 'right',
  valign: 'center',
};
const AMOUNT_VALUE: CellStyle = {
  fill: GRAND,
  border: AMOUNT_BAND,
  font: { bold: true, size: 22.5 },
  align: 'right',
  valign: 'center',
  numFmt: MONEY_FORMAT,
};

/** 明細の見出し。PDF は横罫線だけ（下に濃い線）で、列ごとに文字位置が違う。 */
const HEADER_BASE: CellStyle = {
  font: { bold: true, size: 8.25 },
  fill: BAND,
  border: { bottom: 'medium' },
  valign: 'center',
};
const HEADER_LEFT: CellStyle = { ...HEADER_BASE, align: 'left' };
const HEADER_RIGHT: CellStyle = { ...HEADER_BASE, align: 'right' };
const HEADER_CENTER: CellStyle = { ...HEADER_BASE, align: 'center' };

/** 明細行は縦罫線なし・下罫線だけ（帳票の表と同じ）。 */
const DETAIL_ROW_BORDER: CellStyle['border'] = { bottom: 'thin' };
const DETAIL_TRADED: CellStyle = {
  font: { size: 8.5, color: DARK },
  align: 'left',
  valign: 'center',
  border: DETAIL_ROW_BORDER,
};
const DETAIL_NO: CellStyle = {
  font: { size: 9, color: FAINT },
  align: 'right',
  valign: 'center',
  border: DETAIL_ROW_BORDER,
};
const DETAIL_NAME: CellStyle = {
  font: { size: 9 },
  align: 'left',
  valign: 'center',
  wrap: true,
  border: DETAIL_ROW_BORDER,
};
const DETAIL_QTY: CellStyle = {
  font: { size: 9 },
  align: 'right',
  valign: 'center',
  numFmt: QUANTITY_FORMAT,
  border: DETAIL_ROW_BORDER,
};
const DETAIL_UNIT: CellStyle = {
  font: { size: 9, color: DARK },
  align: 'center',
  valign: 'center',
  border: DETAIL_ROW_BORDER,
};
const DETAIL_MONEY: CellStyle = {
  font: { size: 9 },
  align: 'right',
  valign: 'center',
  numFmt: MONEY_FORMAT,
  border: DETAIL_ROW_BORDER,
};
/** 金額（税抜）の列だけ太字（帳票の `td.strong`）。 */
const DETAIL_MONEY_STRONG: CellStyle = { ...DETAIL_MONEY, font: { bold: true, size: 9 } };
const DETAIL_RATE: CellStyle = {
  font: { size: 9, color: DARK },
  align: 'center',
  valign: 'center',
  border: DETAIL_ROW_BORDER,
};
/** テンプレートの税率欄。数式で使えるよう数値のパーセント表示（10% は 0.1）にする。 */
const TEMPLATE_RATE: CellStyle = { ...DETAIL_RATE, numFmt: PERCENT_FORMAT };
const DETAIL_EMPTY: CellStyle = {
  font: { size: 9, color: FINE_INK },
  align: 'center',
  valign: 'center',
  border: DETAIL_ROW_BORDER,
};

/** 合計欄。PDF は行の上にだけ罫線を引き、合計行だけ太字・大きめ・薄い背景。 */
const TOTAL_LABEL: CellStyle = { font: { size: 9, color: DARK }, align: 'left', valign: 'center' };
const TOTAL_VALUE: CellStyle = {
  font: { size: 9 },
  align: 'right',
  valign: 'center',
  numFmt: MONEY_FORMAT,
};
const GRAND_LABEL: CellStyle = {
  font: { bold: true, size: 11.25 },
  fill: GRAND,
  align: 'left',
  valign: 'center',
  border: { top: 'medium' },
};
const GRAND_VALUE: CellStyle = {
  font: { bold: true, size: 11.25 },
  fill: GRAND,
  align: 'right',
  valign: 'center',
  numFmt: MONEY_FORMAT,
  border: { top: 'medium' },
};

function totalStyles(index: number, grand: boolean): { label: CellStyle; value: CellStyle } {
  if (grand) return { label: GRAND_LABEL, value: GRAND_VALUE };
  if (index === 0) return { label: TOTAL_LABEL, value: TOTAL_VALUE };
  const top: CellStyle['border'] = { top: 'thin' };
  return { label: { ...TOTAL_LABEL, border: top }, value: { ...TOTAL_VALUE, border: top } };
}

const SIDE_HEADING: CellStyle = { font: { bold: true, size: 8.25, color: INK }, valign: 'bottom' };
/** お振込先は上に区切り線を引く（帳票の `.bank`）。 */
const BANK_HEADING: CellStyle = { ...SIDE_HEADING, border: { top: 'thin' } };
const SIDE_BODY: CellStyle = { font: { size: 8.5, color: DARK }, wrap: true, valign: 'top' };
const FINE: CellStyle = { font: { size: 7, color: FINE_INK }, wrap: true, valign: 'top' };

const TAX_NOTE = '※ 消費税は税率ごとに対価額を合計し、1円未満を切り捨てております。';
const LINE_TAX_NOTE = '※ 明細の金額（税込）は1行ごとに1円未満を切り捨てております。';
const REDUCED_RATE_NOTE = '※ は軽減税率（8%）対象の品目です。';

/** 明細の1行。罫線は下だけ thin、偶数行（0始まりの奇数番目）は背景を敷く。 */
function detailRow(line: InvoiceLine, index: number): SheetRow {
  const shaded = index % 2 === 1;
  const withStripe = (style: CellStyle): CellStyle => (shaded ? { ...style, fill: STRIPE } : style);
  return [
    styled(formatTradedAt(line.traded_at ?? ''), withStripe(DETAIL_TRADED)),
    styled(index + 1, withStripe(DETAIL_NO)),
    styled(line.name, withStripe(DETAIL_NAME)),
    styled(Number(formatQuantity(line.quantity_milli)), withStripe(DETAIL_QTY)),
    styled(line.unit, withStripe(DETAIL_UNIT)),
    styled(line.unit_price, withStripe(DETAIL_MONEY)),
    styled(lineAmount(line.quantity_milli, line.unit_price), withStripe(DETAIL_MONEY_STRONG)),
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
  const amount = `IF(OR(D${rowNumber}="",F${rowNumber}=""),"",ROUNDDOWN(ROUND(D${rowNumber}*F${rowNumber},6),0))`;
  const taxIncluded = `IF(G${rowNumber}="","",G${rowNumber}+ROUNDDOWN(ROUND(G${rowNumber}*N(H${rowNumber}),6),0))`;
  return [
    styled(null, withStripe(DETAIL_TRADED)),
    styled(index + 1, withStripe(DETAIL_NO)),
    styled(null, withStripe(DETAIL_NAME)),
    styled(null, withStripe(DETAIL_QTY)),
    styled(null, withStripe(DETAIL_UNIT)),
    styled(null, withStripe(DETAIL_MONEY)),
    formulaCell(amount, null, withStripe(DETAIL_MONEY_STRONG)),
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

/** 帳票の印刷設定（A4 縦・15mm 余白・1ページ幅に縮小・中央寄せ・右下にページ番号）。 */
const PAGE = {
  paperSize: 9,
  orientation: 'portrait' as const,
  margins: { top: 0.59, right: 0.59, bottom: 0.59, left: 0.59 },
  fitToWidth: true,
  centerHorizontally: true,
  footer: '&R&P / &N',
};

/** 1〜3行目: タイトルと請求書番号・発行日・支払期限（帳票のヘッダ）。 */
function pushHeaderRows(
  rows: SheetRow[],
  rowHeights: (number | undefined)[],
  merges: string[],
  values: {
    number: XlsxCell;
    issued: XlsxCell;
    due: XlsxCell;
    /** false なら発行日の行の中身を出さない（左側のタイトルは残す）。 */
    showIssue?: boolean;
    showDue?: boolean;
  },
): void {
  const showIssue = values.showIssue !== false;
  const showDue = values.showDue !== false;
  rows.push([
    styled('請 求 書', TITLE),
    null,
    null,
    null,
    styled('請求書番号', META_LABEL),
    styled(values.number, META_VALUE),
    null,
    null,
    null,
  ]);
  rowHeights.push(31);
  merges.push('A1:D1', 'F1:I1');

  rows.push([
    styled('INVOICE', TITLE_EN),
    null,
    null,
    null,
    showIssue ? styled('発行日', META_LABEL) : null,
    showIssue ? styled(values.issued, META_VALUE) : null,
    null,
    null,
    null,
  ]);
  rowHeights.push(12);
  merges.push('A2:D2', 'F2:I2');

  rows.push([
    null,
    null,
    null,
    null,
    showDue ? styled('支払期限', META_LABEL) : null,
    showDue ? styled(values.due, META_VALUE) : null,
    null,
    null,
    null,
  ]);
  rowHeights.push(12);
  merges.push('F3:I3');

  rows.push([]);
  rowHeights.push(14);
}

/** 明細の見出し行（13行目固定）。 */
function headerRow(): SheetRow {
  return [
    styled('取引日時', HEADER_LEFT),
    styled('No.', HEADER_RIGHT),
    styled('品目', HEADER_LEFT),
    styled('数量', HEADER_RIGHT),
    styled('単位', HEADER_CENTER),
    styled('単価（税抜）', HEADER_RIGHT),
    styled('金額（税抜）', HEADER_RIGHT),
    styled('税率', HEADER_CENTER),
    styled('金額（税込）', HEADER_RIGHT),
  ];
}

/** ご請求金額の帯（A:C ラベル、D:F 注記、G:H 金額）。 */
function amountRow(
  label: string,
  note: string,
  value: XlsxCell,
  style: CellStyle,
  formula?: string,
): SheetRow {
  const valueCell = formula ? formulaCell(formula, value, style) : styled(value, style);
  return [
    styled(label, AMOUNT_LABEL),
    null,
    null,
    styled(note, AMOUNT_NOTE),
    null,
    null,
    valueCell,
    null,
    null,
  ];
}

interface LeftBlockRow {
  cell: StyledCell;
  merge: boolean;
  height: number;
}

interface RightBlockRow {
  label: StyledCell;
  value: StyledCell;
  height: number;
}

/**
 * 右下の合計欄と左下の備考・振込先・注記を同じ行に並べる。
 * 右は F:G をラベル（結合）、H を金額。左は A:E を結合する。
 */
function pushSummaryBlock(
  rows: SheetRow[],
  rowHeights: (number | undefined)[],
  merges: string[],
  leftRows: LeftBlockRow[],
  rightRows: RightBlockRow[],
): void {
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
      right ? right.label : null,
      null,
      right ? right.value : null,
      null,
    ]);
    if (left?.merge) merges.push(`A${rowNumber}:E${rowNumber}`);
    if (right) merges.push(`F${rowNumber}:G${rowNumber}`);
    const height = Math.max(left?.height ?? 0, right?.height ?? 0);
    rowHeights.push(height > 0 ? height : undefined);
  }
}

/** 左の備考・お振込先・注記（PDF と同じ順番で、空の項目は出さない）。 */
function invoiceLeftRows(
  invoice: Invoice,
  settings: Settings,
  totals: ReturnType<typeof computeTotals>,
): LeftBlockRow[] {
  const leftRows: LeftBlockRow[] = [];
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
    leftRows.push({ cell: styled('お振込先', BANK_HEADING), merge: true, height: 20 });
    leftRows.push({
      cell: styled(settings.bank_info, SIDE_BODY),
      merge: true,
      height: wrappedHeight(settings.bank_info, NOTE_WIDTH, 15, 12),
    });
  }
  if (totals.taxTotal > 0) {
    for (const note of [TAX_NOTE, LINE_TAX_NOTE]) {
      leftRows.push({
        cell: styled(note, FINE),
        merge: true,
        height: wrappedHeight(note, NOTE_WIDTH, 12, 9),
      });
    }
  }
  if (invoice.lines.some((line) => line.tax_rate === 8)) {
    leftRows.push({
      cell: styled(REDUCED_RATE_NOTE, FINE),
      merge: true,
      height: wrappedHeight(REDUCED_RATE_NOTE, NOTE_WIDTH, 12, 9),
    });
  }
  return leftRows;
}

/** 右下の小計・税率ごとの対価額と税額・0%区分・合計（PDF と同じ順）。 */
function invoiceRightRows(
  invoice: Invoice,
  totals: ReturnType<typeof computeTotals>,
): RightBlockRow[] {
  const lines: { label: string; amount: number; grand: boolean }[] = [
    { label: '小計（税抜）', amount: totals.subtotal, grand: false },
  ];
  for (const group of totals.taxGroups) {
    if (group.rate > 0) {
      lines.push({ label: `${group.rate}%対象（税抜）`, amount: group.base, grand: false });
      lines.push({ label: `消費税（${group.rate}%）`, amount: group.tax, grand: false });
    }
  }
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
    lines.push({ label: `${category}対象`, amount: base, grand: false });
  }
  lines.push({ label: '合計（税込）', amount: totals.total, grand: true });

  return lines.map((line, index) => {
    const styles = totalStyles(index, line.grand);
    return {
      label: styled(line.label, styles.label),
      value: styled(line.amount, styles.value),
      height: line.grand ? 28 : 21,
    };
  });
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

  pushHeaderRows(rows, rowHeights, merges, { number: null, issued: null, due: null, showIssue: true, showDue: true });

  // 5〜9行目: 左が宛先（5行）、右が発行元（5行）。どちらも空のまま。
  rows.push([styled(null, TO_NAME), null, null, null, null, styled(null, FROM_NAME), null, null, null]);
  rowHeights.push(26);
  merges.push('A5:C5', 'F5:I5');
  for (const rowNumber of [6, 7, 8, 9]) {
    rows.push([
      styled(null, rowNumber === 6 ? TO_DEPT : TO_LINE),
      null,
      null,
      null,
      null,
      styled(null, FROM_LINE),
      null,
      null,
      null,
    ]);
    rowHeights.push(14);
    merges.push(`A${rowNumber}:E${rowNumber}`, `F${rowNumber}:I${rowNumber}`);
  }

  rows.push([]);
  rowHeights.push(16);

  // 11行目: ご請求金額。合計（税込）を参照する数式。
  const headerRowNumber = 13;
  const firstDetailRow = headerRowNumber + 1;
  const lastDetailRow = firstDetailRow + lineCount - 1;
  const subtotalRow = lastDetailRow + 2;
  const totalRow = lastDetailRow + 3;

  rows.push(amountRow('ご請求金額', '（税込）', 0, AMOUNT_VALUE, `H${totalRow}`));
  rowHeights.push(46);
  merges.push('A11:C11', 'D11:F11', 'G11:I11');

  rows.push([]);
  rowHeights.push(12);

  // 13行目: 明細の見出し。
  rows.push(headerRow());
  rowHeights.push(23);

  // 14行目から空の明細行。高さは固定せず、シートの既定行高（24pt）に合わせて
  // Excel の自動調整に任せる（長い品目名を入力したときに折り返しへ合わせて行が伸びる）。
  for (let index = 0; index < lineCount; index += 1) {
    rows.push(templateLineRow(index, firstDetailRow + index));
    rowHeights.push(undefined);
  }

  rows.push([]);
  rowHeights.push(8);

  // 右に小計・合計、左に備考・振込先（見出しだけで中身は空）。
  // 小計は明細の金額（税抜）の合計、合計は小計 + 税率ごとに切り捨てた消費税（`computeTotals` と同じ）。
  const detailRange = (column: string): string => `${column}${firstDetailRow}:${column}${lastDetailRow}`;
  const subtotalFormula = `SUM(${detailRange('G')})`;
  const totalFormula =
    `H${subtotalRow}` +
    `+ROUNDDOWN(ROUND(SUMIF(${detailRange('H')},0.1,${detailRange('G')})*0.1,6),0)` +
    `+ROUNDDOWN(ROUND(SUMIF(${detailRange('H')},0.08,${detailRange('G')})*0.08,6),0)`;
  const rightStyles = [totalStyles(0, false), totalStyles(1, true)];
  const rightRows: RightBlockRow[] = [
    {
      label: styled('小計（税抜）', rightStyles[0]!.label),
      value: formulaCell(subtotalFormula, 0, rightStyles[0]!.value),
      height: 21,
    },
    {
      label: styled('合計（税込）', rightStyles[1]!.label),
      value: formulaCell(totalFormula, 0, rightStyles[1]!.value),
      height: 28,
    },
  ];

  const leftRows: LeftBlockRow[] = [
    { cell: styled('備考', SIDE_HEADING), merge: true, height: 15 },
    { cell: styled(null, SIDE_BODY), merge: true, height: 15 },
    { cell: styled(null), merge: false, height: 8 },
    { cell: styled('お振込先', BANK_HEADING), merge: true, height: 20 },
    { cell: styled(null, SIDE_BODY), merge: true, height: 15 },
  ];

  pushSummaryBlock(rows, rowHeights, merges, leftRows, rightRows);
  spreadMergedStyles(rows, merges);

  return {
    rows,
    columnWidths: [...COLUMN_WIDTHS],
    rowHeights,
    merges,
    hideGridLines: true,
    defaultRowHeight: 24,
    page: PAGE,
  };
}

export function invoiceXlsxSpec(invoice: Invoice, settings: Settings): SheetSpec {
  const customer = invoice.customer;
  const totals = computeTotals(invoice.lines);
  const addressee = `${customer.name} ${customer.honorific}`.trim();

  const rows: SheetRow[] = [];
  const rowHeights: (number | undefined)[] = [];
  const merges: string[] = [];

  pushHeaderRows(rows, rowHeights, merges, {
    number: invoice.number,
    issued: formatDateJa(invoice.issue_date),
    due: formatDateJa(invoice.due_date),
    showIssue: settings.show_issue_date !== 0,
    showDue: settings.show_due_date !== 0,
  });

  // 5行目から宛先（左）と発行元（右）。PDF と同じく空の項目は行ごと出さない。
  const toLines: { text: string; style: CellStyle }[] = [{ text: addressee, style: TO_NAME }];
  if (customer.department) toLines.push({ text: customer.department, style: TO_DEPT });
  if (customer.postal_code) toLines.push({ text: `〒${customer.postal_code}`, style: TO_LINE });
  if (customer.address) toLines.push({ text: customer.address, style: TO_LINE });
  if (customer.email) toLines.push({ text: customer.email, style: TO_LINE });

  const fromLines: { text: string; style: CellStyle }[] = [];
  if (settings.company_name) fromLines.push({ text: settings.company_name, style: FROM_NAME });
  if (settings.address) fromLines.push({ text: settings.address, style: FROM_LINE });
  if (settings.tel) fromLines.push({ text: `TEL ${settings.tel}`, style: FROM_LINE });
  if (settings.email) fromLines.push({ text: settings.email, style: FROM_LINE });
  // 登録番号が無ければ何も出さない（「未登録事業者」の明示は法令上の要求ではない。issue #151）。
  if (settings.registration_no) {
    fromLines.push({ text: `登録番号：${settings.registration_no}`, style: FROM_LINE });
  }

  const partyCount = Math.max(toLines.length, fromLines.length);
  for (let index = 0; index < partyCount; index += 1) {
    const rowNumber = rows.length + 1;
    const to = toLines[index];
    const from = fromLines[index];
    rows.push([
      to ? styled(to.text, to.style) : null,
      null,
      null,
      null,
      null,
      from ? styled(from.text, from.style) : null,
      null,
      null,
      null,
    ]);
    const height = index === 0 ? 26 : 14;
    rowHeights.push(height);
    if (to) {
      // 宛先の下線は名前の長さに合わせた幅（帳票の .to-name は min-width 60% なので A:C）。
      merges.push(index === 0 ? `A${rowNumber}:C${rowNumber}` : `A${rowNumber}:E${rowNumber}`);
    }
    if (from) merges.push(`F${rowNumber}:I${rowNumber}`);
  }

  rows.push([]);
  rowHeights.push(16);

  // ご請求金額。A:C ラベル、D:F 注記、G:H 金額。
  const note = settings.show_net_amount
    ? `（税込） 税抜 ¥${formatMoney(totals.subtotal)}`
    : '（税込）';
  const amountRowNumber = rows.length + 1;
  rows.push(amountRow('ご請求金額', note, totals.total, AMOUNT_VALUE));
  rowHeights.push(46);
  merges.push(
    `A${amountRowNumber}:C${amountRowNumber}`,
    `D${amountRowNumber}:F${amountRowNumber}`,
    `G${amountRowNumber}:I${amountRowNumber}`,
  );

  rows.push([]);
  rowHeights.push(12);

  // 明細の見出し。
  rows.push(headerRow());
  rowHeights.push(23);

  // 明細。品目が長ければ折り返しに合わせて行を伸ばす。
  if (invoice.lines.length === 0) {
    const rowNumber = rows.length + 1;
    rows.push([styled('明細が未入力です', DETAIL_EMPTY), null, null, null, null, null, null, null, null]);
    rowHeights.push(36);
    merges.push(`A${rowNumber}:I${rowNumber}`);
  }
  for (const [index, line] of invoice.lines.entries()) {
    rows.push(detailRow(line, index));
    rowHeights.push(wrappedHeight(line.name, NAME_WIDTH, 24, 14));
  }

  // 明細の次の空行の次から、右に小計・消費税・合計、左に備考・振込先・注記を並べる。
  rows.push([]);
  rowHeights.push(8);

  pushSummaryBlock(rows, rowHeights, merges, invoiceLeftRows(invoice, settings, totals), invoiceRightRows(invoice, totals));
  spreadMergedStyles(rows, merges);

  return {
    rows,
    columnWidths: [...COLUMN_WIDTHS],
    rowHeights,
    merges,
    hideGridLines: true,
    page: PAGE,
  };
}
