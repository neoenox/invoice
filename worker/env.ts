import type { BrowserWorker } from '@cloudflare/puppeteer';
import type { D1Database, Fetcher, KVNamespace } from '@cloudflare/workers-types';

export interface Env {
  /** D1: 請求書・顧客・品目・設定・監査ログ */
  DB: D1Database;
  /** KV: ロゴ・印影（R2 を使わずに無料枠で済ませるため） */
  ASSETS_KV: KVNamespace;
  /** Static Assets: dist/（React アプリ） */
  ASSETS: Fetcher;
  /** Browser Rendering: PDF 生成 */
  BROWSER: BrowserWorker;
  /** フォント配信 Worker の URL（例: https://invoice-fonts.xxxx.workers.dev）。空なら同一オリジンの /fonts を使う。 */
  FONT_BASE?: string;
  /** `development` のときだけ、認証設定なしでも localhost からのアクセスを許す（ローカル開発用）。 */
  ENVIRONMENT?: string;
  /** Access のチームドメイン。POLICY_AUD と両方設定したときだけ Access に認証を任せる。 */
  TEAM_DOMAIN?: string;
  /** Access アプリケーションの Audience タグ。 */
  POLICY_AUD?: string;
  /** パスワードの鍵付きハッシュに使う秘密。wrangler secret で設定する。 */
  PASSWORD_PEPPER?: string;
  /** 初回のアカウント作成URLに必要なトークン。wrangler secret で設定する。 */
  SETUP_TOKEN?: string;
  /** ログイン Cookie の署名鍵。wrangler secret で設定する。 */
  SESSION_SECRET?: string;
}
