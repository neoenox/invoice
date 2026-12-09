import type { Fetcher } from '@cloudflare/workers-types';

interface FontsEnv {
  ASSETS: Fetcher;
  /** アプリ本体のオリジン（カンマ区切り）。例: https://invoice.example.workers.dev */
  ALLOWED_ORIGINS?: string;
}

/**
 * フォント専用 Worker。
 *
 * アプリ本体は Cloudflare Access で守るが、PDF を作るヘッドレスブラウザは
 * Access のログイン画面に飛ばされてフォントを取得できない（→ 日本語が化ける）。
 * そこでフォントだけを Access の外に置き、必要なオリジンにだけ CORS を許可して配信する。
 * ワイルドカードは使わず、Origin が一致したときだけその値を返す。
 */
function allowedOrigin(request: Request, env: FontsEnv): string | null {
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  // setContent で作った PDF 用ページは opaque origin（Origin: null）になる。
  if (origin === 'null') return 'null';
  const allowed = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}

export default {
  async fetch(request: Request, env: FontsEnv): Promise<Response> {
    const response = await env.ASSETS.fetch(request);
    const headers = new Headers(response.headers);
    const origin = allowedOrigin(request, env);
    if (origin) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Vary', 'Origin');
    }
    if (response.ok) headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    return new Response(response.body, { status: response.status, headers });
  },
} satisfies ExportedHandler<FontsEnv>;
