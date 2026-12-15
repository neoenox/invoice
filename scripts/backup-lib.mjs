/**
 * バックアップスクリプトの純粋な部分（ファイル操作・wrangler 呼び出しを含まない）。
 * `scripts/backup.mjs` から使い、テストはこのモジュールだけを import する。
 */

import path from 'node:path';

const STAMP = /^\d{8}-\d{6}$/;

/** `YYYYMMDD-HHmmss`（ローカル時刻）。ディレクトリ名に使う。 */
export function formatStamp(date = new Date()) {
  const p = (value, width = 2) => String(value).padStart(width, '0');
  return [
    `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`,
    `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`,
  ].join('-');
}

/** `YYYYMMDD-HHmmss` を Date に戻す。形式や日付が不正なら null。 */
export function parseStamp(name) {
  if (typeof name !== 'string' || !STAMP.test(name)) return null;
  const [day, time] = name.split('-');
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(4, 6));
  const date = Number(day.slice(6, 8));
  const hour = Number(time.slice(0, 2));
  const minute = Number(time.slice(2, 4));
  const second = Number(time.slice(4, 6));
  const value = new Date(year, month - 1, date, hour, minute, second);
  // `20261301-...` のような繰り上がりを弾く（Date は月13を翌年1月にする）。
  const valid =
    value.getFullYear() === year &&
    value.getMonth() === month - 1 &&
    value.getDate() === date &&
    value.getHours() === hour &&
    value.getMinutes() === minute &&
    value.getSeconds() === second;
  return valid ? value : null;
}

/** `child` が `parent` の中（または同じ）か。別ドライブは false。 */
export function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * 保持数を超えた古いバックアップ名を返す（削除対象）。
 * 日時が読めない名前は対象外。新しい順に `keep` 個を残す。
 */
export function selectExpired(names, keep) {
  const stamps = names
    .map((name) => ({ name, date: parseStamp(name) }))
    .filter((entry) => entry.date !== null);
  stamps.sort((a, b) => b.date.getTime() - a.date.getTime());
  return stamps.slice(Math.max(0, keep)).map((entry) => entry.name);
}

/** 最新のバックアップ名（日時が読めるものだけ）。無ければ null。 */
export function newestStamp(names) {
  return (
    names
      .map((name) => ({ name, date: parseStamp(name) }))
      .filter((entry) => entry.date !== null)
      .sort((a, b) => b.date.getTime() - a.date.getTime())[0] ?? null
  );
}

/** 最新のバックアップが `maxAgeHours` より古いか（欠落も古い扱い）。 */
export function isStale(date, now, maxAgeHours) {
  if (!date) return true;
  return now.getTime() - date.getTime() > maxAgeHours * 60 * 60 * 1000;
}

/**
 * KV のキーをローカルの相対パスへ。`..` や空セグメントは `_` にして、
 * バックアップ先の外へ書き出さないようにする。
 */
export function kvKeyToPath(key) {
  const segments = String(key)
    .split('/')
    .map((segment) => {
      if (segment === '' || segment === '.' || segment === '..') return '_';
      return segment.replace(/[^A-Za-z0-9._-]/g, '_');
    });
  return segments.join(path.sep);
}


/** DB が参照する KV キー（発行済み PDF・ロゴ・印影）。orphan-cleanup.mjs と共有する（issue #155）。 */
export const REFERENCED_KEYS_SQL = [
  "SELECT issued_pdf_key AS key FROM invoices WHERE issued_pdf_key IS NOT NULL AND issued_pdf_key <> ''",
  "UNION SELECT 'image/' || user_id || '/' || logo_file FROM user_settings WHERE logo_file IS NOT NULL AND logo_file <> ''",
  "UNION SELECT 'image/' || user_id || '/' || hanko_file FROM user_settings WHERE hanko_file IS NOT NULL AND hanko_file <> ''",
].join(' ');

/**
 * D1 の参照キー一覧（`{ key }[]`）から、空文字と null を除いて重複を消す。
 * `SELECT … AS key` の結果をそのまま渡す想定（issue #43）。
 */
export function referencedKeys(rows) {
  const keys = new Set();
  for (const row of rows ?? []) {
    const key = row?.key;
    if (typeof key === 'string' && key !== '') keys.add(key);
  }
  return [...keys];
}

/**
 * 参照キーと取得済みキーの差。`missing` は DB が参照するが KV に無いキー、
 * `extra` は KV にあるが DB が参照しないキー。どちらもソートして返す。
 */
export function diffKeys(referenced, downloaded) {
  const refs = new Set(referenced);
  const got = new Set(downloaded);
  return {
    missing: [...refs].filter((key) => !got.has(key)).sort(),
    extra: [...got].filter((key) => !refs.has(key)).sort(),
  };
}

/** manifest.json の中身。パスはファイル名だけにして、環境依存を持ち込まない。 */
export function buildManifest({ stamp, createdAt, d1, kv, consistency }) {
  return {
    version: 1,
    stamp,
    createdAt,
    d1: {
      file: path.basename(d1.file),
      bytes: d1.bytes,
      sha256: d1.sha256,
    },
    kv: {
      count: kv.length,
      files: kv.map((entry) => ({
        key: entry.key,
        file: path.basename(entry.file),
        bytes: entry.bytes,
        sha256: entry.sha256,
      })),
    },
    // 参照切れの記録（issue #43）。欠落キーを残しておくと、後から原因を追える。
    consistency: {
      referenced: consistency?.referenced ?? [],
      missing: consistency?.missing ?? [],
      extra: consistency?.extra ?? [],
    },
  };
}
