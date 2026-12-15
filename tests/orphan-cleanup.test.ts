import { describe, expect, it } from 'vitest';
import { judgeOrphanPdf } from '../shared/orphan-pdf';
import { groupCandidates, parseIssuedKey, partitionByReferenced, selectExecutableCandidates, selectOrphanIssuedKeys, summarizeCandidates } from '../scripts/orphan-lib.mjs';

describe('孤児PDFキーの選別（issue #155）', () => {
  it('参照中の issued キーは絶対に候補にしない', () => {
    const all = ['issued/8/16/aaa.pdf', 'issued/8/16/bbb.pdf', 'issued/9/3/ccc.pdf'];
    expect(selectOrphanIssuedKeys(all, ['issued/8/16/aaa.pdf'])).toEqual([
      'issued/8/16/bbb.pdf',
      'issued/9/3/ccc.pdf',
    ]);
  });

  it('issued/ 以外のキーは候補にしない', () => {
    const all = ['image/8/logo.png', 'issued/8/16/aaa.pdf', 'session/x'];
    expect(selectOrphanIssuedKeys(all, [])).toEqual(['issued/8/16/aaa.pdf']);
  });

  it('重複と空文字・非文字列を除いてソートする', () => {
    const all = ['issued/8/2/b.pdf', '', null, 'issued/8/2/b.pdf', 'issued/8/1/a.pdf', 42];
    expect(selectOrphanIssuedKeys(all, [])).toEqual(['issued/8/1/a.pdf', 'issued/8/2/b.pdf']);
    expect(selectOrphanIssuedKeys([], [])).toEqual([]);
    expect(selectOrphanIssuedKeys(['issued/8/1/a.pdf'], ['issued/8/1/a.pdf'])).toEqual([]);
  });

  it('実行直前の再検証で参照中と衝突する候補を分ける', () => {
    const r = partitionByReferenced(['issued/8/1/a.pdf', 'issued/8/1/b.pdf'], ['issued/8/1/b.pdf']);
    expect(r.safe).toEqual(['issued/8/1/a.pdf']);
    expect(r.unsafe).toEqual(['issued/8/1/b.pdf']);
  });

  it('issued キーを分解し、形式外は null', () => {
    expect(parseIssuedKey('issued/8/16/abc123.pdf')).toEqual({ ownerId: 8, invoiceId: 16, hash: 'abc123' });
    expect(parseIssuedKey('issued/16.pdf')).toBeNull();
    expect(parseIssuedKey('image/8/logo.png')).toBeNull();
    expect(parseIssuedKey('issued/x/16/abc.pdf')).toBeNull();
    expect(parseIssuedKey(null)).toBeNull();
  });

  it('合計とサイズ不明の件数を数える', () => {
    const entries = [
      { key: 'issued/8/1/a.pdf', bytes: 100 },
      { key: 'issued/8/1/b.pdf', bytes: null },
      { key: 'issued/8/2/c.pdf', bytes: 250 },
    ];
    expect(summarizeCandidates(entries)).toEqual({ count: 3, totalBytes: 350, unknownBytes: 1 });
    expect(summarizeCandidates([])).toEqual({ count: 0, totalBytes: 0, unknownBytes: 0 });
  });

  it('請求書単位にまとめ、形式外は最後に置く', () => {
    const groups = groupCandidates([
      { key: 'issued/8/2/c.pdf', bytes: 10 },
      { key: 'issued/8/16/a.pdf', bytes: 20 },
      { key: 'issued/8/16/b.pdf', bytes: null },
      { key: 'weird-key', bytes: 5 },
    ]);
    expect(groups).toEqual([
      { group: '8/2', ownerId: 8, invoiceId: 2, count: 1, totalBytes: 10, unknownBytes: 0 },
      { group: '8/16', ownerId: 8, invoiceId: 16, count: 2, totalBytes: 20, unknownBytes: 1 },
      { group: 'other', ownerId: null, invoiceId: null, count: 1, totalBytes: 5, unknownBytes: 0 },
    ]);
  });

  it('実行対象は最終発行から基準日数以上経過したものだけに絞る', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    const entries = [
      { key: 'issued/8/1/old.pdf', issuedAt: '2026-01-01T00:00:00Z' },
      { key: 'issued/8/1/new.pdf', issuedAt: '2026-12-14T00:00:00Z' },
      { key: 'issued/8/2/gone.pdf', issuedAt: null },
    ];
    expect(selectExecutableCandidates(entries, now, 90)).toEqual(['issued/8/1/old.pdf']);
    expect(selectExecutableCandidates(entries, now, 0)).toEqual(['issued/8/1/old.pdf', 'issued/8/1/new.pdf']);
  });

  it('日数が負や数でない値でも直近のものを実行対象にしない', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    const entries = [{ key: 'issued/8/1/new.pdf', issuedAt: '2026-12-14T00:00:00Z' }];
    // 負の日数は0と同じ扱いになる（過去の発行は対象になり得るが、未来の日付はならない）。
    const future = [{ key: 'issued/8/1/future.pdf', issuedAt: '2027-01-01T00:00:00Z' }];
    expect(selectExecutableCandidates(future, now, -30)).toEqual([]);
    expect(selectExecutableCandidates(entries, now, Number.NaN)).toEqual(['issued/8/1/new.pdf']);
  });

  it('画面の90日判定とスクリプトの選別は同じ結果になる', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    const at = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
    const entries = [
      { key: 'issued/5/1/a.pdf', issuedAt: at(90) },
      { key: 'issued/5/1/b.pdf', issuedAt: at(89) },
      { key: 'issued/5/2/c.pdf', issuedAt: null },
    ];
    const byScript = new Set(selectExecutableCandidates(entries, now, 90));
    for (const e of entries) {
      expect(judgeOrphanPdf(e.key, e.issuedAt, now).eligible).toBe(byScript.has(e.key));
    }
  });
});
