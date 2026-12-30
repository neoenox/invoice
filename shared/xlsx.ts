/**
 * 依存を増やさずに `.xlsx`（Office Open XML）を組み立てる。
 *
 * 無料枠の CPU とバンドルサイズを増やさないため、ZIP は無圧縮（STORE）で自前の
 * ローカルヘッダ・中央ディレクトリ・EOCD を書き、シートは共有文字列を使わない
 * インライン文字列（`t="inlineStr"`）で持つ。
 *
 * 一覧のような素の表は `createXlsx`、帳票のような見た目が必要なものは
 * `createStyledXlsx`（フォント・塗り・罫線・表示形式・セル結合・印刷設定）を使う。
 */

/** `.xlsx` のセル値。文字列はインライン文字列、数値は数値セル、null は空セル。 */
export type XlsxCell = string | number | null;

/** 罫線の太さ。 */
export type BorderLine = 'thin' | 'medium';

/** セル1つの見た目。指定しない項目は Excel の既定（游ゴシック 11pt・罫線なし）になる。 */
export interface CellStyle {
  font?: { bold?: boolean; size?: number; color?: string; name?: string; italic?: boolean };
  /** 背景色。6桁 HEX（例 'EEF1F5'）。 */
  fill?: string;
  border?:
    | BorderLine
    | 'none'
    | { top?: BorderLine; bottom?: BorderLine; left?: BorderLine; right?: BorderLine };
  align?: 'left' | 'center' | 'right';
  valign?: 'top' | 'center' | 'bottom';
  /** 折り返して表示する。行の高さは Excel が自動で伸ばさないので呼び出し側で決める。 */
  wrap?: boolean;
  /** 表示形式。'¥#,##0' や '0.###' など。 */
  numFmt?: string;
}

/** 値と見た目を持つセル。`value` が null でも罫線だけのセルとして書ける。 */
export interface StyledCell {
  value: XlsxCell;
  style?: CellStyle;
  /**
   * 数式（先頭の `=` を除いた Excel の式）。`value` は計算結果のキャッシュとして
   * 書き込む（null ならキャッシュを書かず Excel の再計算に任せる）。
   */
  formula?: string;
}

/** シートの1行。素の値と `StyledCell` を混ぜてよい。 */
export type SheetRow = (XlsxCell | StyledCell)[];

/** 印刷設定。Excel のページ設定と同じ意味（余白はインチ）。 */
export interface PageSpec {
  /** 9 = A4。 */
  paperSize?: number;
  orientation?: 'portrait' | 'landscape';
  margins?: { top?: number; right?: number; bottom?: number; left?: number };
  fitToWidth?: boolean;
  centerHorizontally?: boolean;
  /** 例 '&R&P / &N'（右寄せ・ページ番号 / 総ページ数）。 */
  footer?: string;
}

/** 1シート分の指定。 */
export interface SheetSpec {
  rows: SheetRow[];
  /** 1列目から順の列幅。指定しない列（undefined や 0 以下）は既定幅のまま。 */
  columnWidths?: number[];
  /** 1行目から順の行の高さ（ポイント）。undefined の行は Excel の既定高。 */
  rowHeights?: (number | undefined)[];
  /** 結合する範囲（例 'A1:F1'）。 */
  merges?: string[];
  /** 画面のグリッド線を隠す（帳票のように見せる）。印刷には元々出ない。 */
  hideGridLines?: boolean;
  /** 高さ未指定の行の既定の高さ（ポイント）。 */
  defaultRowHeight?: number;
  page?: PageSpec;
}

/** シートの見た目の指定。省略すると Excel 既定の列幅になる。 */
export interface XlsxOptions {
  /** 1列目から順の列幅。指定しない列（undefined や 0 以下）は既定幅のまま。 */
  columnWidths?: number[];
}

const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const DEFAULT_FONT_NAME = '游ゴシック';
const DEFAULT_FONT_SIZE = 11;
const DEFAULT_TEXT_COLOR = '1A1F26';
/** 細い罫線は表の区切りなので淡く、太い罫線は強調線なので濃く引く（帳票の見た目に合わせる）。 */
const THIN_BORDER_COLOR = 'DDE1E7';
const MEDIUM_BORDER_COLOR = '1A1F26';
const FIRST_CUSTOM_NUMFMT = 164;

/** XML 1.0 で使えない制御文字（タブ・LF・CR を除く）。混ざると Excel がファイルを開けない。 */
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
/** Excel のシート名に使えない文字。 */
const INVALID_SHEET_CHARS = /[[\]:*?/\\]/g;
const MAX_SHEET_NAME = 31;
const MERGE_REF = /^[A-Z]{1,3}[1-9]\d*:[A-Z]{1,3}[1-9]\d*$/;

/** ZIP の更新日時は固定（1980-01-01 00:00）。同じ内容なら毎回同じバイト列になる。 */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;

const ENCODER = new TextEncoder();

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function escapeXml(value: string): string {
  return value.replace(INVALID_XML_CHARS, '').replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

/** 0 始まりの列番号を Excel の列名にする（0→A, 25→Z, 26→AA, 701→ZZ, 702→AAA）。 */
function columnName(index: number): string {
  let name = '';
  let rest = index;
  while (rest >= 0) {
    name = String.fromCharCode(65 + (rest % 26)) + name;
    rest = Math.floor(rest / 26) - 1;
  }
  return name;
}

/** 6桁 HEX 以外（'#' 付きや短縮形）は既定色に落とす。Excel が解釈できない色を書かない。 */
function hexColor(value: string | undefined, fallback: string): string {
  const hex = (value ?? '').replace(/^#/, '').toUpperCase();
  return /^[0-9A-F]{6}$/.test(hex) ? hex : fallback;
}

function fontXml(font: CellStyle['font']): string {
  const name = escapeXml(font?.name ?? DEFAULT_FONT_NAME);
  const size = font?.size && font.size > 0 ? font.size : DEFAULT_FONT_SIZE;
  return (
    '<font>' +
    (font?.bold ? '<b/>' : '') +
    (font?.italic ? '<i/>' : '') +
    `<sz val="${size}"/>` +
    `<color rgb="FF${hexColor(font?.color, DEFAULT_TEXT_COLOR)}"/>` +
    `<name val="${name}"/><family val="2"/>` +
    '</font>'
  );
}

function fillXml(fill: string): string {
  return `<fill><patternFill patternType="solid"><fgColor rgb="FF${hexColor(fill, 'FFFFFF')}"/><bgColor indexed="64"/></patternFill></fill>`;
}

function borderXml(border: CellStyle['border']): string {
  const sides: Record<'left' | 'right' | 'top' | 'bottom', BorderLine | null> = {
    left: null,
    right: null,
    top: null,
    bottom: null,
  };
  if (border === 'thin' || border === 'medium') {
    for (const side of ['left', 'right', 'top', 'bottom'] as const) sides[side] = border;
  } else if (border && border !== 'none') {
    for (const side of ['left', 'right', 'top', 'bottom'] as const) sides[side] = border[side] ?? null;
  }
  const line = (side: 'left' | 'right' | 'top' | 'bottom'): string => {
    const style = sides[side];
    if (!style) return `<${side}/>`;
    const color = style === 'medium' ? MEDIUM_BORDER_COLOR : THIN_BORDER_COLOR;
    return `<${side} style="${style}"><color rgb="FF${color}"/></${side}>`;
  };
  // CT_Border の順序（left, right, top, bottom, diagonal）に合わせる。
  return `<border>${line('left')}${line('right')}${line('top')}${line('bottom')}<diagonal/></border>`;
}

function alignmentXml(style: CellStyle): string {
  const attrs: string[] = [];
  if (style.align) attrs.push(`horizontal="${style.align}"`);
  if (style.valign) attrs.push(`vertical="${style.valign}"`);
  if (style.wrap) attrs.push('wrapText="1"');
  return attrs.length ? `<alignment ${attrs.join(' ')}/>` : '';
}

interface StyleRegistry {
  /** セルのスタイルを登録し、`cellXfs` の番号を返す。スタイルなしは 0。 */
  cellXf(style?: CellStyle): number;
  /** `xl/styles.xml` の中身。使われたものだけを重複なく並べる。 */
  stylesXml(): string;
  /** スタイルが1つでも登録されたか（false なら styles.xml 自体を書かない）。 */
  hasStyles(): boolean;
}

/**
 * フォント・塗り・罫線・表示形式・セル書式を「使われたものだけ」集める。
 * 同じ XML になったものは同じ ID を返すので、`cellXfs` が行数分膨らまない。
 */
function createStyleRegistry(): StyleRegistry {
  const register = (list: string[], index: Map<string, number>, xml: string): number => {
    const known = index.get(xml);
    if (known !== undefined) return known;
    const id = list.length;
    list.push(xml);
    index.set(xml, id);
    return id;
  };

  const fonts = [fontXml(undefined)];
  const fontIndex = new Map<string, number>([[fonts[0] as string, 0]]);
  // fills の先頭2つ（none / gray125）は Excel が前提にしているので必ず持つ。
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  const fillIndex = new Map<string, number>([
    [fills[0] as string, 0],
    [fills[1] as string, 1],
  ]);
  const borders = [borderXml('none')];
  const borderIndex = new Map<string, number>([[borders[0] as string, 0]]);
  const numFmts: string[] = [];
  const numFmtIndex = new Map<string, number>();
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  const xfIndex = new Map<string, number>([[xfs[0] as string, 0]]);

  return {
    cellXf(style?: CellStyle): number {
      if (!style) return 0;

      const fontId = style.font ? register(fonts, fontIndex, fontXml(style.font)) : 0;
      const fillId = style.fill ? register(fills, fillIndex, fillXml(style.fill)) : 0;
      const borderId = style.border ? register(borders, borderIndex, borderXml(style.border)) : 0;

      let numFmtId = 0;
      if (style.numFmt) {
        const known = numFmtIndex.get(style.numFmt);
        if (known !== undefined) {
          numFmtId = known;
        } else {
          numFmtId = FIRST_CUSTOM_NUMFMT + numFmts.length;
          numFmts.push(style.numFmt);
          numFmtIndex.set(style.numFmt, numFmtId);
        }
      }

      const alignment = alignmentXml(style);
      const applies = [
        numFmtId ? 'applyNumberFormat="1"' : '',
        fontId ? 'applyFont="1"' : '',
        fillId ? 'applyFill="1"' : '',
        borderId ? 'applyBorder="1"' : '',
        alignment ? 'applyAlignment="1"' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const xf =
        `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"` +
        `${applies ? ` ${applies}` : ''}>${alignment}</xf>`;
      return register(xfs, xfIndex, xf);
    },

    hasStyles(): boolean {
      return xfs.length > 1;
    },

    stylesXml(): string {
      const numFmtXml = numFmts.length
        ? `<numFmts count="${numFmts.length}">${numFmts
            .map((code, index) => `<numFmt numFmtId="${FIRST_CUSTOM_NUMFMT + index}" formatCode="${escapeXml(code)}"/>`)
            .join('')}</numFmts>`
        : '';
      return (
        XML_HEADER +
        `<styleSheet xmlns="${MAIN_NS}">` +
        numFmtXml +
        `<fonts count="${fonts.length}">${fonts.join('')}</fonts>` +
        `<fills count="${fills.length}">${fills.join('')}</fills>` +
        `<borders count="${borders.length}">${borders.join('')}</borders>` +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>` +
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
        '<dxfs count="0"/>' +
        '<tableStyles count="0" defaultTableStyle="TableStyleMedium9" defaultPivotStyle="PivotStyleLight16"/>' +
        '</styleSheet>'
      );
    },
  };
}

/** `s` は `cellXfs` の番号。null のセルでもスタイルがあれば罫線・塗りだけのセルとして書く。 */
function cellXml(value: XlsxCell, ref: string, styleId: number, formula?: string): string {
  const attrs = styleId > 0 ? `r="${ref}" s="${styleId}"` : `r="${ref}"`;
  if (formula) {
    // キャッシュが数値ならそのまま、文字列なら t="str" で書く。null なら省略する。
    const cachedNumber = typeof value === 'number' && Number.isFinite(value);
    const cachedText = typeof value === 'string' && value !== '';
    const typeAttr = cachedText ? ' t="str"' : '';
    const cached = cachedNumber ? `<v>${value}</v>` : cachedText ? `<v>${escapeXml(value)}</v>` : '';
    return `<c ${attrs}${typeAttr}><f>${escapeXml(formula)}</f>${cached}</c>`;
  }
  if (value === null || value === '') return styleId > 0 ? `<c ${attrs}/>` : '';
  if (typeof value === 'number') {
    // 数値でない値（NaN / Infinity）は Excel が壊れたファイルとして扱うので書かない。
    if (!Number.isFinite(value)) return styleId > 0 ? `<c ${attrs}/>` : '';
    return `<c ${attrs}><v>${value}</v></c>`;
  }
  return `<c ${attrs} t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
}

/** `<cols>` は `<sheetViews>` の後、`<sheetData>` の前に置く決まり。 */
function colsXml(columnWidths: number[]): string {
  const cols = columnWidths
    .map((width, index) =>
      Number.isFinite(width) && width > 0
        ? `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`
        : '',
    )
    .join('');
  return cols ? `<cols>${cols}</cols>` : '';
}

/** printOptions → pageMargins → pageSetup → headerFooter の順で並べる。 */
function pageXml(page: PageSpec): string {
  const margin = (value: number | undefined): number => (value === undefined ? 0.7 : value);
  const margins = page.margins ?? {};
  const setup: string[] = [];
  if (page.paperSize) setup.push(`paperSize="${page.paperSize}"`);
  if (page.orientation) setup.push(`orientation="${page.orientation}"`);
  // 幅だけ用紙に合わせる（縦はページ数に任せる）。
  if (page.fitToWidth) setup.push('fitToWidth="1" fitToHeight="0"');

  return (
    (page.centerHorizontally ? '<printOptions horizontalCentered="1"/>' : '') +
    `<pageMargins left="${margin(margins.left)}" right="${margin(margins.right)}" ` +
    `top="${margin(margins.top)}" bottom="${margin(margins.bottom)}" header="0.3" footer="0.3"/>` +
    (setup.length ? `<pageSetup ${setup.join(' ')}/>` : '') +
    (page.footer ? `<headerFooter><oddFooter>${escapeXml(page.footer)}</oddFooter></headerFooter>` : '')
  );
}

function sheetXml(spec: SheetSpec, registry: StyleRegistry, freezeRows: number): string {
  const rowHeights = spec.rowHeights ?? [];
  const sheetData = spec.rows
    .map((row, rowIndex) => {
      const cells = row
        .map((cell, columnIndex) => {
          const ref = `${columnName(columnIndex)}${rowIndex + 1}`;
          if (cell !== null && typeof cell === 'object') {
            return cellXml(cell.value, ref, registry.cellXf(cell.style), cell.formula);
          }
          return cellXml(cell, ref, 0);
        })
        .join('');
      const height = rowHeights[rowIndex];
      const attrs = typeof height === 'number' && Number.isFinite(height) && height > 0
        ? ` ht="${height}" customHeight="1"`
        : '';
      return `<row r="${rowIndex + 1}"${attrs}>${cells}</row>`;
    })
    .join('');

  const pane = freezeRows > 0
    ? `<pane ySplit="${freezeRows}" topLeftCell="A${freezeRows + 1}" activePane="bottomLeft" state="frozen"/>`
    : '';
  // 幅を用紙に合わせるには sheetPr/pageSetUpPr が要る（pageSetup の fitToWidth だけでは効かない）。
  const sheetPr = spec.page?.fitToWidth ? '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' : '';
  const gridLines = spec.hideGridLines ? ' showGridLines="0"' : '';
  const defaultRowHeight =
    typeof spec.defaultRowHeight === 'number' && Number.isFinite(spec.defaultRowHeight) && spec.defaultRowHeight > 0
      ? `<sheetFormatPr defaultRowHeight="${spec.defaultRowHeight}"/>`
      : '';
  const merges = (spec.merges ?? []).filter((ref) => MERGE_REF.test(ref));
  const mergeXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
    : '';

  return (
    XML_HEADER +
    `<worksheet xmlns="${MAIN_NS}">` +
    sheetPr +
    `<sheetViews><sheetView${gridLines} workbookViewId="0">${pane}</sheetView></sheetViews>` +
    defaultRowHeight +
    colsXml(spec.columnWidths ?? []) +
    `<sheetData>${sheetData}</sheetData>` +
    mergeXml +
    (spec.page ? pageXml(spec.page) : '') +
    '</worksheet>'
  );
}

function workbookXml(sheetName: string, hasFormulas: boolean): string {
  return (
    XML_HEADER +
    `<workbook xmlns="${MAIN_NS}" ` +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    // 数式を含むときは開いたときに必ず再計算させる（キャッシュが古くても正しい値になる）。
    (hasFormulas ? '<calcPr calcId="191029" fullCalcOnLoad="1"/>' : '') +
    '</workbook>'
  );
}

/** Excel のシート名の制約（31文字以内、`[]:*?/\` を含まない）に合わせる。 */
function sanitizeSheetName(sheetName: string): string {
  const cleaned = sheetName.replace(INVALID_SHEET_CHARS, '').trim().slice(0, MAX_SHEET_NAME);
  return cleaned || 'Sheet1';
}

function contentTypesXml(styled: boolean): string {
  return (
    XML_HEADER +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    (styled
      ? '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      : '') +
    '</Types>'
  );
}

const ROOT_RELS =
  XML_HEADER +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  '</Relationships>';

function workbookRelsXml(styled: boolean): string {
  return (
    XML_HEADER +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    (styled
      ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
      : '') +
    '</Relationships>'
  );
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipPart {
  name: string;
  data: Uint8Array;
}

/** ZIP（圧縮方式 0 = 無圧縮）を組み立てる。部品は数個だけなので中央ディレクトリも自前で書く。 */
function zip(parts: ZipPart[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const part of parts) {
    const name = ENCODER.encode(part.name);
    const crc = crc32(part.data);

    const local = new Uint8Array(30 + name.length + part.data.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true); // ローカルファイルヘッダ
    localView.setUint16(4, 20, true); // 展開に必要なバージョン
    localView.setUint16(6, 0, true); // フラグ（名前は ASCII だけ）
    localView.setUint16(8, 0, true); // 圧縮方式 0 = STORE
    localView.setUint16(10, DOS_TIME, true);
    localView.setUint16(12, DOS_DATE, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, part.data.length, true);
    localView.setUint32(22, part.data.length, true);
    localView.setUint16(26, name.length, true);
    localView.setUint16(28, 0, true); // 拡張フィールドなし
    local.set(name, 30);
    local.set(part.data, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true); // 中央ディレクトリヘッダ
    centralView.setUint16(4, 20, true); // 作成したバージョン
    centralView.setUint16(6, 20, true); // 展開に必要なバージョン
    centralView.setUint16(8, 0, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, DOS_TIME, true);
    centralView.setUint16(14, DOS_DATE, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, part.data.length, true);
    centralView.setUint32(24, part.data.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint16(30, 0, true); // 拡張フィールド
    centralView.setUint16(32, 0, true); // コメント
    centralView.setUint16(34, 0, true); // 開始ディスク番号
    centralView.setUint16(36, 0, true); // 内部属性
    centralView.setUint32(38, 0, true); // 外部属性
    centralView.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralSize = centrals.reduce((total, part) => total + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true); // 中央ディレクトリ終端
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, parts.length, true);
  endView.setUint16(10, parts.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  endView.setUint16(20, 0, true); // コメントなし

  const out = new Uint8Array(offset + centralSize + end.length);
  let position = 0;
  for (const chunk of [...locals, ...centrals, end]) {
    out.set(chunk, position);
    position += chunk.length;
  }
  return out;
}

function buildWorkbook(spec: SheetSpec, sheetName: string, freezeRows: number): Uint8Array {
  const name = sanitizeSheetName(sheetName);
  const registry = createStyleRegistry();
  // シートを組む過程でスタイルが登録されるので、XML 化はその後で行う。
  const sheet = sheetXml(spec, registry, freezeRows);
  const styled = registry.hasStyles();
  const hasFormulas = sheet.includes('<f>');

  const parts: ZipPart[] = [
    { name: '[Content_Types].xml', data: ENCODER.encode(contentTypesXml(styled)) },
    { name: '_rels/.rels', data: ENCODER.encode(ROOT_RELS) },
    { name: 'xl/workbook.xml', data: ENCODER.encode(workbookXml(name, hasFormulas)) },
    { name: 'xl/_rels/workbook.xml.rels', data: ENCODER.encode(workbookRelsXml(styled)) },
    { name: 'xl/worksheets/sheet1.xml', data: ENCODER.encode(sheet) },
  ];
  if (styled) parts.push({ name: 'xl/styles.xml', data: ENCODER.encode(registry.stylesXml()) });
  return zip(parts);
}

/**
 * 表を `.xlsx` のバイト列にする。`rows[0]` を見出し行として固定表示する。
 * シート名は Excel の制約に合わせて無害化する（長すぎる・使えない文字は落とす）。
 * 列幅は `options.columnWidths` で指定する（省略時は Excel 既定）。
 * スタイルを付けたいときは `createStyledXlsx` を使う。
 */
export function createXlsx(rows: XlsxCell[][], sheetName = 'Sheet1', options: XlsxOptions = {}): Uint8Array {
  return buildWorkbook({ rows, columnWidths: options.columnWidths }, sheetName, 1);
}

/**
 * スタイル・セル結合・印刷設定を指定して `.xlsx` のバイト列を作る。
 * スタイルを1つも使わないときは `styles.xml` を書かない（素の表と同じ部品構成になる）。
 */
export function createStyledXlsx(spec: SheetSpec, sheetName = 'Sheet1'): Uint8Array {
  return buildWorkbook(spec, sheetName, 0);
}
