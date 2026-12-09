import { describe, expect, it } from 'vitest';
import { invalidQuantityLines, type Draft, type DraftLine } from '../src/draft';

function line(quantity: string): DraftLine {
  return { key: `key-${quantity}`, item_id: null, name: '品目', quantity, unit: '個', unit_price: '1000', tax_rate: 10 };
}

function draftOf(...quantities: string[]): Draft {
  return {
    number: '202612-001',
    issue_date: '2026-12-09',
    due_date: '2027-01-31',
    status: 'draft',
    customer: {
      name: '株式会社サンプル',
      department: '',
      honorific: '御中',
      postal_code: '',
      address: '',
      email: '',
    },
    note: '',
    lines: quantities.map(line),
  };
}

describe('invalidQuantityLines', () => {
  it('小数3桁までの数量は不正なし', () => {
    expect(invalidQuantityLines(draftOf('1', '1.5', '0.001', '10.25'))).toEqual([]);
  });

  it('読めない数量は該当行の index（0 始まり）を返す', () => {
    expect(invalidQuantityLines(draftOf(''))).toEqual([0]);
    expect(invalidQuantityLines(draftOf('1,000'))).toEqual([0]);
    expect(invalidQuantityLines(draftOf('1.2345'))).toEqual([0]);
    expect(invalidQuantityLines(draftOf('abc'))).toEqual([0]);
    expect(invalidQuantityLines(draftOf('-1'))).toEqual([0]);
    expect(invalidQuantityLines(draftOf('１'))).toEqual([0]);
  });

  it('複数行のうち不正な行だけを返す', () => {
    expect(invalidQuantityLines(draftOf('1', '1,000'))).toEqual([1]);
    expect(invalidQuantityLines(draftOf('1', '1.5', '1.2345'))).toEqual([2]);
    expect(invalidQuantityLines(draftOf('abc', '2', '1,000'))).toEqual([0, 2]);
  });

  it('明細が空なら不正なし', () => {
    expect(invalidQuantityLines(draftOf())).toEqual([]);
  });
});
