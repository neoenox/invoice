import { describe, expect, it } from 'vitest';
import { int, normalizeItemPatch, normalizeLines } from '../shared/validate';

/**
 * 数値の読み取り。`Number(null)` は 0、`Number('')` は 0 なので、
 * 未入力（null / 空文字 / 真偽値）を fallback ではなく 0 に落としていた。
 * 税率の既定は 10% なので、null を送ると 0%（非課税）で保存されていた。
 */
describe('数値の読み取り（int）', () => {
  it('null・空文字・真偽値は fallback を返す', () => {
    expect(int(null, 10)).toBe(10);
    expect(int(undefined, 10)).toBe(10);
    expect(int('', 10)).toBe(10);
    expect(int('   ', 10)).toBe(10);
    expect(int(false, 10)).toBe(10);
    expect(int(true, 10)).toBe(10);
  });

  it('数値と数値文字列は従来どおり読む', () => {
    expect(int(8, 10)).toBe(8);
    expect(int('8', 10)).toBe(8);
    expect(int(1.9, 10)).toBe(1);
    expect(int('abc', 10)).toBe(10);
  });
});

describe('取引日時の正規化', () => {
  it('YYYY-MM-DDTHH:mm と空文字を許す', () => {
    const lines = normalizeLines([
      { traded_at: '2026-12-31T14:30', name: '作業', quantity_milli: 1000, unit_price: 1000, tax_rate: 10 },
      { name: '送料', quantity_milli: 1000, unit_price: 100, tax_rate: 10 },
    ]);
    expect(lines.map((line) => line.traded_at)).toEqual(['2026-12-31T14:30', '']);
  });

  it('形式や日付が正しくなければ 400 にする', () => {
    const bad = ['2026-02-30T10:00', '2026-12-31 14:30', '2026-12-31T24:00', '<b>x</b>'];
    for (const traded_at of bad) {
      expect(() => normalizeLines([{ traded_at, name: '作業', quantity_milli: 1000, unit_price: 1000, tax_rate: 10 }])).toThrow(
        '取引日時が正しくありません',
      );
    }
  });
});

describe('税率の既定値（null を 0% にしない）', () => {
  it('明細の tax_rate が null なら 10% になる', () => {
    const [line] = normalizeLines([
      { name: '作業', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: null },
    ]);
    expect(line!.tax_rate).toBe(10);
  });

  it('品目の tax_rate が null なら 10% になり、税区分も空になる', () => {
    expect(normalizeItemPatch({ tax_rate: null, tax_category: '非課税' })).toMatchObject({
      tax_rate: 10,
      tax_category: '',
    });
  });
});
