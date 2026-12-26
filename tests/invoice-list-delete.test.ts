import { describe, expect, it } from 'vitest';
import { nextPageAfterDelete } from '../src/pages/InvoiceListPage';

describe('一覧の削除後のページ（issue: 最終行を消したとき）', () => {
  it('今のページに残りが無ければ1つ前のページへ戻る', () => {
    expect(nextPageAfterDelete(1, 0)).toBe(0);
    expect(nextPageAfterDelete(2, 0)).toBe(1);
  });

  it('残りがあるとき・1ページ目ではページを変えない', () => {
    expect(nextPageAfterDelete(1, 1)).toBe(1);
    expect(nextPageAfterDelete(0, 0)).toBe(0);
  });
});
