/**
 * 残った発行済み PDF（孤児 PDF）を画面から削除できるかの共通ルール。
 *
 * 既存スクリプト `scripts/orphan-cleanup.mjs`（issue #155）と同じ条件にする:
 * - 最終発行（請求書の `issued_at`）から90日以上経ったものだけを削除できる。
 * - 最終発行の日付が分からないもの（請求書が無い・発行日時が無い）は削除できない。
 * 日付が分からないものを消さないのは、発行直後の新しい PDF を誤って消さないため。
 */

import type { OrphanPdfEntry } from './types';

/** 削除できるようになるまでの日数。`scripts/orphan-cleanup.mjs` の既定値と同じ。 */
export const ORPHAN_PDF_MIN_AGE_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;


/**
 * `issued/<ownerId>/<invoiceId>/<hash>.pdf`（Worker版）と
 * `issued/<invoiceId>/<hash>.pdf`（ローカル版）の両方の形式から請求書IDを取り出す。
 * 形式が合わなければ null。
 */
export function invoiceIdFromIssuedPdfKey(key: string): number | null {
  if (typeof key !== 'string') return null;
  const m = /^issued\/(?:\d+\/)?(\d+)\/[^/]+\.pdf$/.exec(key);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isInteger(id) ? id : null;
}

function dateLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(0, 10);
}

/**
 * 最終発行日時から、画面の残った PDF を削除してよいかと、その理由を返す。
 * スクリプトの `selectExecutableCandidates` と同じ計算（経過時間で比べる）。
 */
export function judgeOrphanPdf(
  key: string,
  issuedAt: string | null | undefined,
  now: Date = new Date(),
  minAgeDays: number = ORPHAN_PDF_MIN_AGE_DAYS,
): OrphanPdfEntry {
  const at = issuedAt ? Date.parse(issuedAt) : Number.NaN;
  if (!Number.isFinite(at)) {
    return { key, issuedAt: null, eligible: false, reason: '最終発行の日付が分からないため削除できません。' };
  }
  const iso = new Date(at).toISOString();
  if (now.getTime() - at >= minAgeDays * DAY_MS) {
    return { key, issuedAt: iso, eligible: true, reason: '' };
  }
  return {
    key,
    issuedAt: iso,
    eligible: false,
    reason: `最終発行（${dateLabel(iso)}）から${minAgeDays}日経っていないため削除できません。`,
  };
}

/** キーと発行日時の一覧から、削除可否の判定つき一覧を作る（一覧表示も削除時チェックもこれを使う）。 */
export function entriesForOrphans(
  keys: string[],
  issuedAt: Map<number, string | null>,
  now: Date = new Date(),
): OrphanPdfEntry[] {
  return keys.map((key) => {
    const id = invoiceIdFromIssuedPdfKey(key);
    return judgeOrphanPdf(key, id !== null ? (issuedAt.get(id) ?? null) : null, now);
  });
}
