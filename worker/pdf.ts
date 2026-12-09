import puppeteer, { type Browser, type HTTPRequest, type Page } from '@cloudflare/puppeteer';
import type { Env } from './env';

/** PDF を作れないとき（1日のブラウザ時間切れなど）に投げる。呼び出し側で 503 にする。 */
export class PdfUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfUnavailableError';
  }
}

const FOOTER = `<div style="width:100%;margin:0 15mm;font-size:8px;color:#8a929c;font-family:sans-serif;text-align:right;">
  <span class="pageNumber"></span> / <span class="totalPages"></span>
</div>`;

async function launchBrowser(env: Env): Promise<Browser> {
  let lastMessage = '';
  // 無料枠は同時セッション数が少なく、一時的に 429 が返ることがあるため 1 回だけ再試行する。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await puppeteer.launch(env.BROWSER);
    } catch (error) {
      lastMessage = error instanceof Error ? error.message : String(error);
      if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }

  if (/429|rate|too many|limit|quota|hours/i.test(lastMessage)) {
    throw new PdfUnavailableError(
      'PDFをいま作れませんでした（1日の上限または同時実行の上限）。少し待ってから再度お試しください。上限は日本時間の朝9時にリセットされます。',
    );
  }
  throw new PdfUnavailableError(`PDF作成を開始できませんでした: ${lastMessage}`);
}

/** `new URL()` が使えない値は「許可するオリジンなし」として扱う。 */
function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** 常に許可するスキーム。埋め込み画像（data:）と setContent の about:blank だけを通す。 */
const ALWAYS_ALLOWED_SCHEMES = ['data:', 'about:', 'blob:'];

function isAllowedRequest(url: string, fontOrigin: string | null): boolean {
  if (ALWAYS_ALLOWED_SCHEMES.some((scheme) => url.startsWith(scheme))) return true;
  if (!fontOrigin) return false;
  try {
    return new URL(url).origin === fontOrigin;
  } catch {
    return false;
  }
}

/**
 * PDF 生成中のサブリクエストを、埋め込み済みの画像とフォント配信元だけに絞る（issue #23）。
 * interception が使えない環境では、PDF を空にしないよう制限せずに描画を続ける。
 * @returns 制限を有効にできたら true
 */
async function restrictSubrequests(page: Page, fontOrigin: string | null): Promise<boolean> {
  try {
    await page.setRequestInterception(true);
  } catch (error) {
    console.warn(`サブリクエストの制限を有効にできませんでした: ${messageOf(error)}`);
    return false;
  }

  page.on('request', (request: HTTPRequest) => {
    const action = isAllowedRequest(request.url(), fontOrigin) ? request.continue() : request.abort();
    action.catch(() => undefined);
  });
  return true;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function drawPdf(page: Page, html: string): Promise<Uint8Array<ArrayBuffer>> {
  // 画像は data URL、フォントはフォント配信Workerの絶対URLなので、Access に遮られない。
  await page.setContent(html, { waitUntil: 'load', timeout: 30_000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images).map((image) => image.decode().catch(() => undefined)));
  });
  const pdf = await page.pdf({
    format: 'A4',
    printBackground: true,
    margin: { top: '15mm', right: '15mm', bottom: '15mm', left: '15mm' },
    displayHeaderFooter: true,
    headerTemplate: '<div></div>',
    footerTemplate: FOOTER,
  });
  // Response のボディにそのまま渡せるよう、ArrayBuffer を裏付けにしたビューに揃える。
  return pdf instanceof Uint8Array ? new Uint8Array(pdf) : new Uint8Array(pdf);
}

/**
 * Cloudflare Browser Rendering で PDF を作る。
 * 無料枠は 1日10分までなので、成功・失敗にかかわらず毎回ブラウザを閉じる。
 */
export async function renderPdf(html: string, env: Env): Promise<Uint8Array<ArrayBuffer>> {
  const browser = await launchBrowser(env);
  try {
    const page = await browser.newPage();
    const restricted = await restrictSubrequests(page, originOf(env.FONT_BASE));
    try {
      return await drawPdf(page, html);
    } catch (error) {
      if (!restricted) throw error;
      // interception が原因で描画に失敗する環境への保険。制限なしで一度だけ作り直す。
      console.warn(`サブリクエスト制限下のPDF生成に失敗したため、制限なしで再試行します: ${messageOf(error)}`);
      const fallback = await browser.newPage();
      return await drawPdf(fallback, html);
    }
  } finally {
    await browser.close().catch(() => undefined);
  }
}
