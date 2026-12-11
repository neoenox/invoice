import { describe, expect, it } from 'vitest';
import {
  duplicateLineAt,
  invalidQuantityLines,
  saveUntilCurrent,
  type Draft,
  type DraftLine,
  type SaveResult,
} from '../src/draft';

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

describe('duplicateLineAt', () => {
  it('指定した行をすぐ下に複製する', () => {
    const lines = [line('1'), line('2')];
    const next = duplicateLineAt(lines, 0);
    expect(next.map((entry) => entry.quantity)).toEqual(['1', '1', '2']);
    expect(next[1]!.key).not.toBe(next[0]!.key);
  });

  it('300行が上限で、それ以上は増やさない', () => {
    const full = Array.from({ length: 300 }, () => line('1'));
    expect(duplicateLineAt(full, 0)).toBe(full);
    expect(duplicateLineAt(full, 0)).toHaveLength(300);

    const almost = full.slice(0, 299);
    expect(duplicateLineAt(almost, 0)).toHaveLength(300);
  });
});

describe('saveUntilCurrent（保存中の編集）', () => {
  it('保存中に入力が変わったら、最新の内容でもう一度保存する', async () => {
    const first = draftOf('1');
    const second = draftOf('1', '2');
    let current: Draft | null = first;
    const saved: string[] = [];

    const result = await saveUntilCurrent(
      () => current,
      async (value) => {
        saved.push(value.lines.map((line) => line.quantity).join(','));
        // 1回目の保存中に2行目が増えた状況。
        if (value === first) {
          current = second;
          return 'stale';
        }
        return 'saved';
      },
    );

    expect(result).toBe('saved');
    expect(saved).toEqual(['1', '1,2']);
  });

  it('保存に失敗したら、古い内容のまま出力しない', async () => {
    const result = await saveUntilCurrent(
      () => draftOf('1'),
      async (): Promise<SaveResult> => 'failed',
    );
    expect(result).toBe('failed');
  });

  it('編集が続いて追いつけなければ stale を返す', async () => {
    let count = 0;
    const result = await saveUntilCurrent(
      () => draftOf(String((count += 1))),
      async (): Promise<SaveResult> => 'stale',
    );
    expect(result).toBe('stale');
  });
});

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
