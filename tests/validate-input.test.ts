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
