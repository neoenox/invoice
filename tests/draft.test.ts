import { describe, expect, it } from 'vitest';
import { invalidQuantityLines, reorderLines, sortLinesByTradedAt, type Draft, type DraftLine } from '../src/draft';

function line(quantity: string, traded_at = ''): DraftLine {
  return {
    key: `key-${quantity}`,
    item_id: null,
    traded_at,
    name: `品目${quantity}`,
    quantity,
    unit: '個',
    unit_price: '1000',
    tax_rate: 10,
    tax_category: '',
  };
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

describe('reorderLines', () => {
  it('行を前後へ移動する', () => {
    const lines = ['a', 'b', 'c', 'd'];
    expect(reorderLines(lines, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(reorderLines(lines, 3, 1)).toEqual(['a', 'd', 'b', 'c']);
  });

  it('同じ位置や範囲外は元の配列を返す', () => {
    const lines = ['a', 'b'];
    expect(reorderLines(lines, 1, 1)).toBe(lines);
    expect(reorderLines(lines, -1, 0)).toBe(lines);
    expect(reorderLines(lines, 0, 2)).toBe(lines);
    expect(reorderLines([], 0, 1)).toEqual([]);
  });
});

describe('sortLinesByTradedAt', () => {
  it('取引日時の早い順に並べ、未入力は末尾にする', () => {
    const lines = [line('1', ''), line('2', '2026-12-31T14:30'), line('3', '2026-12-31T09:00'), line('4', '')];
    expect(sortLinesByTradedAt(lines).map((entry) => entry.quantity)).toEqual(['3', '2', '1', '4']);
  });

  it('同じ日時と未入力どうしは元の順を保つ', () => {
    const lines = [line('1', '2026-12-31T09:00'), line('2', ''), line('3', '2026-12-31T09:00'), line('4', '')];
    expect(sortLinesByTradedAt(lines).map((entry) => entry.quantity)).toEqual(['1', '3', '2', '4']);
  });
});
