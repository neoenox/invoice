import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildManifest, formatStamp, isInside, isStale, kvKeyToPath, newestStamp, parseStamp, selectExpired } from '../scripts/backup-lib.mjs';

describe('バックアップの純粋ロジック（issue #25）', () => {
  it('日時のスタンプを往復できる', () => {
    const date = new Date(2026, 11, 9, 5, 4, 3);
    expect(formatStamp(date)).toBe('20261209-050403');
    expect(parseStamp('20261209-050403')?.getTime()).toBe(date.getTime());
  });

  it('形式外・存在しない日付は null', () => {
    expect(parseStamp('not-a-stamp')).toBeNull();
    expect(parseStamp('2026-12-09')).toBeNull();
    expect(parseStamp('20261301-000000')).toBeNull(); // 13月
    expect(parseStamp('20260231-000000')).toBeNull(); // 2/31
    expect(parseStamp('20261209-250000')).toBeNull(); // 25時
  });

  it('リポジトリ内かどうかを判定する', () => {
    const parent = path.join(os.tmpdir(), 'invoice-backup-test');
    expect(isInside(parent, path.join(parent, 'sub'))).toBe(true);
    expect(isInside(parent, parent)).toBe(true);
    expect(isInside(parent, path.join(os.tmpdir(), 'invoice-backup-test-2'))).toBe(false);
  });

  it('保持数を超えた古い世代だけを返す', () => {
    const names = ['20260101-000000', '20260102-000000', '20260103-000000', 'memo'];
    expect(selectExpired(names, 2)).toEqual(['20260101-000000']);
    expect(selectExpired(names, 3)).toEqual([]);
    expect(selectExpired(['20260103-000000'], 0)).toEqual(['20260103-000000']);
    expect(selectExpired([], 3)).toEqual([]);
  });

  it('最新のバックアップを選び、古さを判定する', () => {
    const names = ['20260101-000000', '20260103-000000', 'memo', '20260102-000000'];
    expect(newestStamp(names)?.name).toBe('20260103-000000');
    expect(newestStamp(['memo'])).toBeNull();

    const now = new Date(2026, 0, 4, 12, 0, 0);
    const latest = new Date(2026, 0, 3, 3, 0, 0);
    expect(isStale(latest, now, 36)).toBe(false); // 33時間
    expect(isStale(latest, now, 24)).toBe(true); // 33時間 > 24時間
    expect(isStale(null, now, 36)).toBe(true);
  });

  it('KV のキーを安全な相対パスにする（.. を作らない）', () => {
    expect(kvKeyToPath('image/1/logo.png')).toBe(path.join('image', '1', 'logo.png'));
    expect(kvKeyToPath('issued/1/a b.pdf')).toBe(path.join('issued', '1', 'a_b.pdf'));
    const escaped = kvKeyToPath('../../etc/passwd');
    expect(escaped.split(path.sep)).not.toContain('..');
    expect(escaped.endsWith(path.join('etc', 'passwd'))).toBe(true);
  });

  it('manifest はパスをファイル名だけにする', () => {
    const manifest = buildManifest({
      stamp: '20261209-050403',
      createdAt: '2026-12-09T05:04:03.000Z',
      d1: { file: '/x/invoice.sql', bytes: 10, sha256: 'a' },
      kv: [{ key: 'image/1/logo.png', file: '/x/kv/image/1/logo.png', bytes: 3, sha256: 'b' }],
    });
    expect(manifest).toMatchObject({
      version: 1,
      stamp: '20261209-050403',
      d1: { file: 'invoice.sql', bytes: 10, sha256: 'a' },
      kv: { count: 1, files: [{ key: 'image/1/logo.png', file: 'logo.png', bytes: 3, sha256: 'b' }] },
    });
  });
});
