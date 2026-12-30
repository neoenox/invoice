import { describe, expect, it } from 'vitest';
import { createStyledXlsx, createXlsx, type XlsxCell } from '../shared/xlsx';

/**
 * `shared/xlsx.ts` が作る ZIP/XML を、Excel 相当の最小パーサ（EOCD → 中央ディレクトリ →
 * ローカルヘッダ）で読み直して確かめる。依存を足さずに `.xlsx` を作る以上、
 * 構造（無圧縮・CRC・各パート）が崩れていないことをここで担保する。
 */

interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Uint8Array;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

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

const decoder = new TextDecoder();

function readZip(bytes: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // EOCD はコメントなしの前提で末尾 22 バイトから探す。
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === SIG_EOCD) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('EOCD が見つかりません');

  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries = new Map<string, ZipEntry>();

  for (let index = 0; index < count; index += 1) {
    if (view.getUint32(offset, true) !== SIG_CENTRAL) throw new Error('中央ディレクトリの署名が不正です');
    const method = view.getUint16(offset + 10, true);
    const crc = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));

    if (view.getUint32(localOffset, true) !== SIG_LOCAL) throw new Error(`${name}: ローカルヘッダの署名が不正です`);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    entries.set(name, {
      name,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      data: bytes.subarray(start, start + compressedSize),
    });

    offset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

function textOf(entries: Map<string, ZipEntry>, name: string): string {
  const entry = entries.get(name);
  if (!entry) throw new Error(`${name} がありません`);
  return decoder.decode(entry.data);
}

const PARTS = [
  '[Content_Types].xml',
  '_rels/.rels',
  'xl/workbook.xml',
  'xl/_rels/workbook.xml.rels',
  'xl/worksheets/sheet1.xml',
];

describe('createXlsx', () => {
  it('必要なパートを無圧縮（method 0）で、CRC とサイズの合った状態で入れる', () => {
    const rows: XlsxCell[][] = [
      ['請求書番号', '顧客名', '金額'],
      ['INV-001', '株式会社テスト', 11000],
    ];
    const bytes = createXlsx(rows, '請求書一覧');

    // ZIP のローカルファイルヘッダで始まる。
    expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);

    const entries = readZip(bytes);
    expect([...entries.keys()]).toEqual(PARTS);
    for (const entry of entries.values()) {
      expect(entry.method).toBe(0);
      expect(entry.compressedSize).toBe(entry.uncompressedSize);
      expect(entry.uncompressedSize).toBe(entry.data.length);
      expect(entry.crc).toBe(crc32(entry.data));
    }
  });

  it('workbook と rels がシート名・rId1 で結び付いている', () => {
    const entries = readZip(createXlsx([['a']], '請求書一覧'));

    expect(textOf(entries, '[Content_Types].xml')).toContain(
      'PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"',
    );
    expect(textOf(entries, '_rels/.rels')).toContain('Target="xl/workbook.xml"');
    expect(textOf(entries, 'xl/workbook.xml')).toContain(
      '<sheet name="請求書一覧" sheetId="1" r:id="rId1"/>',
    );
    expect(textOf(entries, 'xl/_rels/workbook.xml.rels')).toContain(
      'Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"',
    );
  });

  it('文字列は inlineStr、数値は <v> で書き、見出し行を固定する', () => {
    const sheet = textOf(
      readZip(
        createXlsx([
          ['請求書番号', '数量', '金額'],
          ['INV-001', 2.5, 11000],
        ]),
      ),
      'xl/worksheets/sheet1.xml',
    );

    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t xml:space="preserve">請求書番号</t></is></c>');
    expect(sheet).toContain('<c r="B2"><v>2.5</v></c>');
    expect(sheet).toContain('<c r="C2"><v>11000</v></c>');
    expect(sheet).not.toContain('sharedStrings');
    // 1行目を見出しとして固定する。
    expect(sheet).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
  });

  it('XML の特殊文字をエスケープし、XML 1.0 で不正な制御文字を落とす', () => {
    const sheet = textOf(
      readZip(createXlsx([['A&B <"x"> \'y\'', 'tab\tok', 'ctl\u0000\u0007\u001f\u000b\u000c\u000e']])),
      'xl/worksheets/sheet1.xml',
    );

    expect(sheet).toContain('A&amp;B &lt;&quot;x&quot;&gt; &apos;y&apos;');
    // タブ・改行・復帰は XML で正当なので残す。
    expect(sheet).toContain('tab\tok');
    expect(sheet).toContain('<t xml:space="preserve">ctl</t>');
    expect(sheet).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  });

  it('null と空文字はセルを作らず、22列目以降は列名が繰り上がる', () => {
    const wide: XlsxCell[] = [null, '', ...Array.from({ length: 26 }, (_, index) => index + 1)];
    const sheet = textOf(readZip(createXlsx([wide])), 'xl/worksheets/sheet1.xml');

    expect(sheet).not.toContain('r="A1"');
    expect(sheet).not.toContain('r="B1"');
    expect(sheet).toContain('<c r="C1"><v>1</v></c>');
    expect(sheet).toContain('<c r="V1"><v>20</v></c>');
    expect(sheet).toContain('<c r="Z1"><v>24</v></c>');
    expect(sheet).toContain('<c r="AA1"><v>25</v></c>');
    expect(sheet).toContain('<c r="AB1"><v>26</v></c>');
  });

  it('シート名を Excel の制約（31文字・使えない記号）に合わせる', () => {
    const long = 'あ'.repeat(40);
    const workbook = textOf(readZip(createXlsx([['a']], `a[]:*?/\\b${long}`)), 'xl/workbook.xml');
    const name = /<sheet name="([^"]*)"/.exec(workbook)?.[1] ?? '';

    expect(name.startsWith('ab')).toBe(true);
    expect(name).toBe('ab'.concat('あ'.repeat(29)));

    // 使える文字が残らない名前は既定名にする。
    expect(textOf(readZip(createXlsx([['a']], '[]:*?/\\')), 'xl/workbook.xml')).toContain('name="Sheet1"');
  });

  it('行が空でも壊れない', () => {
    const sheet = textOf(readZip(createXlsx([])), 'xl/worksheets/sheet1.xml');
    expect(sheet).toContain('<sheetData></sheetData>');
  });

  it('数式セルは <f> とキャッシュを書き、開いたときに再計算させる', () => {
    const entries = readZip(
      createStyledXlsx({
        rows: [
          [
            { value: 25000, formula: 'C1*10000' },
            { value: '税込 25000', formula: '"税込 "&A1' },
            { value: null, formula: '1+1' },
          ],
        ],
      }),
    );
    const sheet = textOf(entries, 'xl/worksheets/sheet1.xml');

    expect(sheet).toContain('<c r="A1"><f>C1*10000</f><v>25000</v></c>');
    expect(sheet).toContain('<c r="B1" t="str"><f>&quot;税込 &quot;&amp;A1</f><v>税込 25000</v></c>');
    expect(sheet).toContain('<c r="C1"><f>1+1</f></c>');
    expect(textOf(entries, 'xl/workbook.xml')).toContain('<calcPr calcId="191029" fullCalcOnLoad="1"/>');
    // 数式がなければ再計算の指定は入らない。
    expect(textOf(readZip(createXlsx([['a']])), 'xl/workbook.xml')).not.toContain('<calcPr');
  });

  it('グリッド線を隠し、既定の行高を sheetViews の後・cols の前に書く', () => {
    const entries = readZip(
      createStyledXlsx({
        rows: [['a']],
        columnWidths: [10],
        hideGridLines: true,
        defaultRowHeight: 24,
      }),
    );
    const sheet = textOf(entries, 'xl/worksheets/sheet1.xml');

    expect(sheet).toContain('<sheetView showGridLines="0" workbookViewId="0"></sheetView>');
    expect(sheet).toContain('<sheetFormatPr defaultRowHeight="24"/>');
    expect(sheet.indexOf('<sheetViews>')).toBeLessThan(sheet.indexOf('<sheetFormatPr'));
    expect(sheet.indexOf('<sheetFormatPr')).toBeLessThan(sheet.indexOf('<cols>'));

    // 指定しないときは書かない（既定の表示・行高のまま）。
    const plain = textOf(readZip(createXlsx([['a']])), 'xl/worksheets/sheet1.xml');
    expect(plain).not.toContain('showGridLines');
    expect(plain).not.toContain('sheetFormatPr');
  });

  it('罫線は辺ごとに指定でき、細線は #DDE1E7 で引く（帳票の表と同じ横罫線）', () => {
    const entries = readZip(
      createStyledXlsx({
        rows: [[{ value: 'a', style: { border: { bottom: 'thin' } } }]],
      }),
    );
    const borders = textOf(entries, 'xl/styles.xml').match(/<border>[\s\S]*?<\/border>/g) ?? [];

    expect(borders).toContain(
      '<border><left/><right/><top/><bottom style="thin"><color rgb="FFDDE1E7"/></bottom><diagonal/></border>',
    );
    expect(borders.join('')).not.toContain('<left style=');
  });
});
