/**
 * 孤児 PDF キー回収（issue #155）の純粋な部分（ファイル操作・wrangler 呼び出しを含まない）。
 * `scripts/orphan-cleanup.mjs` から使い、テストはこのモジュールだけを import する。
 */

export const ISSUED_PREFIX = 'issued/';

const ISSUED_KEY = /^issued\/(\d+)\/(\d+)\/([^/]+)\.pdf$/;

/** `issued/<ownerId>/<invoiceId>/<hash>.pdf` を分解する。形式外なら null。 */
export function parseIssuedKey(key) {
  if (typeof key !== 'string') return null;
  const m = ISSUED_KEY.exec(key);
  if (!m) return null;
  return { ownerId: Number(m[1]), invoiceId: Number(m[2]), hash: m[3] };
}

/**
 * 孤児候補を選ぶ: `issued/` で始まり、DB が参照していないキーだけ。
 * 参照中のキーは入力に含まれていても絶対に返さない（issue #155 の受け入れ条件）。
 */
export function selectOrphanIssuedKeys(allKeys, referencedKeys) {
  const refs = new Set((referencedKeys ?? []).filter((k) => typeof k === 'string' && k !== ''));
  const seen = new Set();
  for (const key of allKeys ?? []) {
    if (typeof key === 'string' && key.startsWith(ISSUED_PREFIX) && !refs.has(key)) seen.add(key);
  }
  return [...seen].sort();
}

/** 候補を実行直前に再検証する。参照中と衝突したものを unsafe に分ける。 */
export function partitionByReferenced(candidates, referencedKeys) {
  const refs = new Set(referencedKeys ?? []);
  const safe = [];
  const unsafe = [];
  for (const key of candidates ?? []) (refs.has(key) ? unsafe : safe).push(key);
  return { safe, unsafe };
}

/**
 * 削除を実行してよい候補だけを選ぶ: 請求書の最終発行（issuedAt）から
 * minAgeDays 以上が経過したものだけ。issuedAt が無い候補（請求書が削除済み等）は
 * 日付が確定できないため、minAgeDays が 0 でも実行対象にしない（dry-run の一覧には残る）。
 */
export function selectExecutableCandidates(entries, now, minAgeDays) {
  const days = Number(minAgeDays ?? 0);
  const threshold = (Number.isFinite(days) && days > 0 ? days : 0) * 24 * 60 * 60 * 1000;
  const keys = [];
  for (const e of entries ?? []) {
    const at = e?.issuedAt ? Date.parse(e.issuedAt) : NaN;
    if (Number.isFinite(at) && now.getTime() - at >= threshold) keys.push(e.key);
  }
  return keys;
}

/** entries: [{ key, bytes }]（bytes は数値または null）。件数・合計・サイズ不明の件数。 */
export function summarizeCandidates(entries) {
  let totalBytes = 0;
  let unknownBytes = 0;
  for (const e of entries ?? []) {
    if (typeof e?.bytes === 'number') totalBytes += e.bytes;
    else unknownBytes += 1;
  }
  return { count: (entries ?? []).length, totalBytes, unknownBytes };
}

/** `issued/<owner>/<invoice>/...` 単位にまとめる。形式外は 'other' で、数値順の最後に置く。 */
export function groupCandidates(entries) {
  const groups = new Map();
  for (const e of entries ?? []) {
    const parsed = parseIssuedKey(e?.key);
    const id = parsed ? parsed.ownerId + '/' + parsed.invoiceId : 'other';
    if (!groups.has(id)) {
      groups.set(id, {
        group: id,
        ownerId: parsed?.ownerId ?? null,
        invoiceId: parsed?.invoiceId ?? null,
        count: 0,
        totalBytes: 0,
        unknownBytes: 0,
      });
    }
    const g = groups.get(id);
    g.count += 1;
    if (typeof e?.bytes === 'number') g.totalBytes += e.bytes;
    else g.unknownBytes += 1;
  }
  return [...groups.values()].sort((a, b) => {
    if (a.invoiceId === null && b.invoiceId !== null) return 1;
    if (a.invoiceId !== null && b.invoiceId === null) return -1;
    return (a.invoiceId ?? 0) - (b.invoiceId ?? 0);
  });
}
