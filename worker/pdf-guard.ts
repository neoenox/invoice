import type { D1Database } from '@cloudflare/workers-types';

/**
 * PDF 生成の回数制限と同時実行制御（issue #15）。
 *
 * Browser Rendering の無料枠はアカウント共有で、連打されると全員の出力が止まる。
 * そのため
 *   - 1ユーザーあたり 1時間に PDF_RATE_LIMIT 回まで
 *   - 全体で PDF_MAX_CONCURRENCY 本まで（1ユーザーあたり同時に1本まで）
 * に絞る。KV は条件付き書き込みができないので、直列化される D1 を使う
 * （`INSERT OR IGNORE` が owner 単位のリースの取り合いを原子的に解決する）。
 */

export const PDF_RATE_LIMIT = 10;
export const PDF_RATE_WINDOW_MS = 60 * 60 * 1000;
export const PDF_MAX_CONCURRENCY = 2;
/** 生成中のリース。プロセスが落ちてもここで自動的に解放される。 */
export const PDF_LEASE_MS = 90 * 1000;

export type PdfSlot =
  | { ok: true; remaining: number; release: () => Promise<void> }
  | { ok: false; reason: 'rate-limit' | 'busy'; retryAt: number; message: string };

/**
 * PDF 生成の枠を取る。取れたら `release()` を必ず finally で呼ぶ。
 * 失敗時は 429（回数超過）か 503（混雑）に対応する理由と再試行時刻を返す。
 */
export async function acquirePdfSlot(
  db: D1Database,
  ownerId: number,
  now: number = Date.now(),
): Promise<PdfSlot> {
  // 落ちたリクエストのリースを回収してから判定する。
  await db.prepare('DELETE FROM pdf_leases WHERE expires_at <= ?').bind(now).run();
  // 窓の外の記録は判定に使わないので消す（issue #123: 行が増え続けるのを防ぐ）。
  await db.prepare('DELETE FROM pdf_render_log WHERE at <= ?').bind(now - PDF_RATE_WINDOW_MS).run();

  const windowStart = now - PDF_RATE_WINDOW_MS;
  const usage = await db
    .prepare('SELECT COUNT(*) AS used, MIN(at) AS oldest FROM pdf_render_log WHERE owner_id = ? AND at > ?')
    .bind(ownerId, windowStart)
    .first<{ used: number; oldest: number | null }>();
  const used = usage?.used ?? 0;
  if (used >= PDF_RATE_LIMIT) {
    return {
      ok: false,
      reason: 'rate-limit',
      retryAt: (usage?.oldest ?? now) + PDF_RATE_WINDOW_MS,
      message: `PDFの出力は1時間に${PDF_RATE_LIMIT}回までです。しばらく待ってからお試しください。`,
    };
  }

  // 枠の取得。`pdf_leases` は owner を主キーにしているので、同時リクエストで
  // 同じ owner が2枠取れることはない（1ユーザーあたり同時に1本まで）。
  // 全体の枠（PDF_MAX_CONCURRENCY）もこの1文で判定する（排他は D1 の直列化）。
  const expiresAt = now + PDF_LEASE_MS;
  const claim = await db
    .prepare(
      'INSERT OR IGNORE INTO pdf_leases (owner_id, expires_at) SELECT ?, ? WHERE (SELECT COUNT(*) FROM pdf_leases WHERE expires_at > ?) < ?',
    )
    .bind(ownerId, expiresAt, now, PDF_MAX_CONCURRENCY)
    .run();
  if ((claim.meta.changes ?? 0) === 0) {
    // 取れなかった理由を調べる。同じ owner のリースがあるか、全体の枠が埋まっているか。
    const mine = await db
      .prepare('SELECT expires_at AS expires_at FROM pdf_leases WHERE owner_id = ?')
      .bind(ownerId)
      .first<{ expires_at: number }>();
    if (mine) {
      return {
        ok: false,
        reason: 'busy',
        retryAt: mine.expires_at,
        message: 'このアカウントのPDF生成が進行中です。少し待ってからお試しください。',
      };
    }
    const next = await db
      .prepare('SELECT MIN(expires_at) AS next FROM pdf_leases WHERE expires_at > ?')
      .bind(now)
      .first<{ next: number | null }>();
    return {
      ok: false,
      reason: 'busy',
      retryAt: next?.next ?? now + 5_000,
      message: 'PDF生成がいま混み合っています。少し待ってからお試しください。',
    };
  }

  // 記録は描画が成功してから（`recordPdfRender`）。失敗した描画で枠を消費しない（issue #123）。
  return {
    ok: true,
    remaining: Math.max(0, PDF_RATE_LIMIT - used - 1),
    release: async () => {
      // 解放に失敗しても TTL で回収されるので、ここでは握りつぶす。
      await db
        .prepare('DELETE FROM pdf_leases WHERE owner_id = ? AND expires_at = ?')
        .bind(ownerId, expiresAt)
        .run()
        .catch(() => undefined);
    },
  };
}

/**
 * 描画が成功した1回分を記録する（issue #123）。
 *
 * 枠の同時実行制御は `pdf_leases` が担うので、回数の記録は成功後にまとめてよい。
 * 失敗（描画エラー・発行の競合）では呼ばない。
 */
export async function recordPdfRender(db: D1Database, ownerId: number, now: number = Date.now()): Promise<void> {
  await db.prepare('INSERT INTO pdf_render_log (owner_id, at) VALUES (?, ?)').bind(ownerId, now).run();
}

/** 429 / 503 応答に付ける `Retry-After`（秒）。 */
export function retryAfterSeconds(retryAt: number, now: number = Date.now()): number {
  return Math.max(1, Math.ceil((retryAt - now) / 1000));
}
