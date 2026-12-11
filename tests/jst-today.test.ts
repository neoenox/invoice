import { afterEach, describe, expect, it, vi } from 'vitest';
import { todayISOJst } from '../shared/calc';
import { normalizeInvoice } from '../shared/validate';

/**
 * 日付の既定値は日本時間で決める。
 *
 * Cloudflare Workers は UTC で動くため、`getFullYear()` などのローカル時刻は
 * UTC になる。日本時間の 00:00〜09:00 は UTC では前日なので、素朴に今日を
 * 取ると 1 日前の発行日・ファイル名になる（issue #42 の追加対応）。
 */

/** 2026-12-10 15:30 UTC = 2026-12-11 00:30 JST。 */
const JST_NEXT_DAY = new Date('2026-12-10T15:30:00Z');

afterEach(() => {
  vi.useRealTimers();
});

describe('todayISOJst', () => {
  it('UTC の日付が前日でも、日本時間の日付を返す', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(JST_NEXT_DAY);

    expect(todayISOJst()).toBe('2026-12-11');
  });
});

describe('normalizeInvoice の発行日の既定値', () => {
  it('発行日が無いときは日本時間の今日を入れ、支払期限は翌月末にする', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(JST_NEXT_DAY);

    const input = normalizeInvoice({ customer: { name: '株式会社テスト' } });

    expect(input.issue_date).toBe('2026-12-11');
    expect(input.due_date).toBe('2027-01-31');
  });

  it('発行日が送られてきたらその日付をそのまま使う', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(JST_NEXT_DAY);

    const input = normalizeInvoice({ issue_date: '2026-12-01', customer: { name: '株式会社テスト' } });

    expect(input.issue_date).toBe('2026-12-01');
    expect(input.due_date).toBe('2027-01-31');
  });
});
