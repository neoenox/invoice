import { describe, expect, it } from 'vitest';
import {
  computeTotals,
  formatMoney,
  formatQuantity,
  lineAmount,
  lineTaxIncluded,
  monthEnd,
  nextInvoiceNumber,
  parseQuantity,
  todayISO,
} from '../shared/calc';

describe('lineAmount', () => {
  it('数量×単価を切り捨てで円にする', () => {
    expect(lineAmount(1500, 333)).toBe(499);
    expect(lineAmount(1000, 1000)).toBe(1000);
    expect(lineAmount(2500, 1200)).toBe(3000);
    expect(lineAmount(999, 1)).toBe(0);
  });
});

describe('lineTaxIncluded', () => {
  it('行金額に税率をかけて1円未満を切り捨て、税込金額を返す', () => {
    expect(lineTaxIncluded(2500, 10000, 10)).toBe(27500);
    expect(lineTaxIncluded(3000, 500, 8)).toBe(1620);
    expect(lineTaxIncluded(1000, 800, 0)).toBe(800);
    // 行ごとに切り捨てる（1005 の 10% は 100）。
    expect(lineTaxIncluded(1000, 1005, 10)).toBe(1105);
  });
});

describe('computeTotals', () => {
  it('税率ごとに合計してから1回だけ税額を切り捨てる', () => {
    const totals = computeTotals([
      { quantity_milli: 1000, unit_price: 1005, tax_rate: 10 },
      { quantity_milli: 1000, unit_price: 1005, tax_rate: 10 },
      { quantity_milli: 1000, unit_price: 108000, tax_rate: 8 },
      { quantity_milli: 1000, unit_price: 10000, tax_rate: 0 },
    ]);

    expect(totals.subtotal).toBe(2010 + 108000 + 10000);
    expect(totals.taxGroups).toEqual([
      { rate: 10, base: 2010, tax: 201 },
      { rate: 8, base: 108000, tax: 8640 },
      { rate: 0, base: 10000, tax: 0 },
    ]);
    expect(totals.taxTotal).toBe(201 + 8640);
    expect(totals.total).toBe(totals.subtotal + 201 + 8640);
  });

  it('明細が空ならすべて0', () => {
    expect(computeTotals([])).toEqual({ subtotal: 0, taxGroups: [], taxTotal: 0, total: 0 });
  });
});

describe('数量', () => {
  it('小数3桁までを1/1000単位の整数として読む', () => {
    expect(parseQuantity('1')).toBe(1000);
    expect(parseQuantity('1.5')).toBe(1500);
    expect(parseQuantity('0.125')).toBe(125);
    expect(parseQuantity(' 2.05 ')).toBe(2050);
  });

  it('不正な入力は拒否する', () => {
    expect(parseQuantity('')).toBeNull();
    expect(parseQuantity('1.2345')).toBeNull();
    expect(parseQuantity('-1')).toBeNull();
    expect(parseQuantity('1,000')).toBeNull();
    expect(parseQuantity('abc')).toBeNull();
  });

  it('末尾ゼロを落として表示する', () => {
    expect(formatQuantity(1000)).toBe('1');
    expect(formatQuantity(1500)).toBe('1.5');
    expect(formatQuantity(1005)).toBe('1.005');
    expect(formatQuantity(0)).toBe('0');
  });
});

describe('表示', () => {
  it('金額を3桁区切りにする', () => {
    expect(formatMoney(1234567)).toBe('1,234,567');
    expect(formatMoney(0)).toBe('0');
    expect(formatMoney(-1234)).toBe('-1,234');
  });
});

describe('日付', () => {
  it('今日は日本時間で決める（UTC の Workers でも前日にならない）', () => {
    // 本番（Workers）は UTC で動く。ホストの TZ に左右されないよう UTC に固定して確かめる。
    // 旧実装（ローカル時刻）だと、この状態で 15:30Z が前日になる。
    const original = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      // 2026-12-12T15:30Z は JST の 2026-12-13 00:30。
      expect(todayISO(new Date('2026-12-12T15:30:00Z'))).toBe('2026-12-13');
      // JST の 2026-12-12 23:59（= 14:59Z）はまだ 12日。
      expect(todayISO(new Date('2026-12-12T14:59:00Z'))).toBe('2026-12-12');
      // 年跨ぎ: 2026-12-31T15:00Z は JST の 2027-01-01 00:00。
      expect(todayISO(new Date('2026-12-31T15:00:00Z'))).toBe('2027-01-01');
      // うるう日もそのまま。
      expect(todayISO(new Date('2028-02-28T15:00:00Z'))).toBe('2028-02-29');
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it('翌月末を返す', () => {
    expect(monthEnd('2026-01-15', 1)).toBe('2026-02-28');
    expect(monthEnd('2026-01-31', 1)).toBe('2026-02-28');
    expect(monthEnd('2028-01-15', 1)).toBe('2028-02-29');
    expect(monthEnd('2026-12-05', 1)).toBe('2027-01-31');
  });
});

describe('採番', () => {
  it('同月の最大番号+1を返す', () => {
    expect(nextInvoiceNumber([], '2026-12-08')).toBe('202612-001');
    expect(nextInvoiceNumber(['202612-001', '202612-003'], '2026-12-08')).toBe('202612-004');
    expect(nextInvoiceNumber(['202611-009'], '2026-12-08')).toBe('202612-001');
    expect(nextInvoiceNumber(['202701-002'], '2027-01-04')).toBe('202701-003');
  });
});
