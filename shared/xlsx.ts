/**
 * 依存を増やさずに `.xlsx`（Office Open XML）を組み立てる。
 *
 * 無料枠の CPU とバンドルサイズを増やさないため、ZIP は無圧縮（STORE）で自前の
 * ローカルヘッダ・中央ディレクトリ・EOCD を書き、シートは共有文字列を使わない
 * インライン文字列（`t="inlineStr"`）で持つ。
 */

/** `.xlsx` のセル値。文字列はインライン文字列、数値は数値セル、null は空セル。 */
export type XlsxCell = string | number | null;

/** シートの見た目の指定。省略すると Excel 既定の列幅になる。 */
export interface XlsxOptions {
  /** 1列目から順の列幅。指定しない列（undefined や 0 以下）は既定幅のまま。 */
  columnWidths?: number[];
}

/** XML 1.0 で使えない制御文字（タブ・LF・CR を除く）。混ざると Excel がファイルを開けない。 */
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
/** Excel のシート名に使えない文字。 */
const INVALID_SHEET_CHARS = /[[\]:*?/\\]/g;
const MAX_SHEET_NAME = 31;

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

function cellXml(cell: XlsxCell, ref: string): string {
  if (cell === null) return '';
  if (typeof cell === 'number') {
    // 数値でない値（NaN / Infinity）は Excel が壊れたファイルとして扱うので書かない。
    return Number.isFinite(cell) ? `<c r="${ref}"><v>${cell}</v></c>` : '';
  }
  if (cell === '') return '';
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell)}</t></is></c>`;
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

function sheetXml(rows: XlsxCell[][], columnWidths: number[] = []): string {
  const sheetData = rows
    .map((row, rowIndex) => {
      const cells = row.map((cell, columnIndex) => cellXml(cell, `${columnName(columnIndex)}${rowIndex + 1}`)).join('');
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join('');

  // 1行目は見出しの想定なので固定する（一覧が長くても見出しが残る）。
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0">' +
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
    '</sheetView></sheetViews>' +
    colsXml(columnWidths) +
    `<sheetData>${sheetData}</sheetData>` +
    '</worksheet>'
  );
}

function workbookXml(sheetName: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>'
  );
}

/** Excel のシート名の制約（31文字以内、`[]:*?/\` を含まない）に合わせる。 */
function sanitizeSheetName(sheetName: string): string {
  const cleaned = sheetName.replace(INVALID_SHEET_CHARS, '').trim().slice(0, MAX_SHEET_NAME);
  return cleaned || 'Sheet1';
}

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
  '</Types>';

const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  '</Relationships>';

const WORKBOOK_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
  '</Relationships>';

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

/** ZIP（圧縮方式 0 = 無圧縮）を組み立てる。部品は5つだけなので中央ディレクトリも自前で書く。 */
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

/**
 * 表を `.xlsx` のバイト列にする。`rows[0]` を見出し行として固定表示する。
 * シート名は Excel の制約に合わせて無害化する（長すぎる・使えない文字は落とす）。
 * 列幅は `options.columnWidths` で指定する（省略時は Excel 既定）。
 */
export function createXlsx(rows: XlsxCell[][], sheetName = 'Sheet1', options: XlsxOptions = {}): Uint8Array {
  const name = sanitizeSheetName(sheetName);
  return zip([
    { name: '[Content_Types].xml', data: ENCODER.encode(CONTENT_TYPES) },
    { name: '_rels/.rels', data: ENCODER.encode(ROOT_RELS) },
    { name: 'xl/workbook.xml', data: ENCODER.encode(workbookXml(name)) },
    { name: 'xl/_rels/workbook.xml.rels', data: ENCODER.encode(WORKBOOK_RELS) },
    { name: 'xl/worksheets/sheet1.xml', data: ENCODER.encode(sheetXml(rows, options.columnWidths)) },
  ]);
}
