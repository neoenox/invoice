import fs from 'node:fs';
import puppeteer, { type Browser, type HTTPRequest, type Page } from 'puppeteer-core';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter((candidate): candidate is string => Boolean(candidate));

export function findChrome(): string {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'Chrome/Edge が見つかりません。CHROME_PATH 環境変数で実行ファイルを指定してください。',
  );
}

let browserPromise: Promise<Browser> | null = null;

/**
 * Linux の root 実行（コンテナ等）では Chrome のサンドボックスが動かないため無効化する。
 * Windows / macOS / 非 root では OS のサンドボックスを維持する。
 */
function sandboxArgs(): string[] {
  const isRootLinux = process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0;
  return isRootLinux ? ['--no-sandbox'] : [];
}

async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = puppeteer
      .launch({
        executablePath: findChrome(),
        headless: true,
        args: [...sandboxArgs(), '--disable-dev-shm-usage', '--hide-scrollbars'],
      })
      .catch((error) => {
        browserPromise = null;
        throw error;
      });
  }
  const browser = await browserPromise;
  if (!browser.connected) {
    browserPromise = null;
    return getBrowser();
  }
  return browser;
}

export async function closeBrowser(): Promise<void> {
  const pending = browserPromise;
  browserPromise = null;
  if (!pending) return;
  const browser = await pending.catch(() => null);
  await browser?.close().catch(() => undefined);
}

const FOOTER = `<div style="width:100%;margin:0 15mm;font-size:8px;color:#8a929c;font-family:sans-serif;text-align:right;">
  <span class="pageNumber"></span> / <span class="totalPages"></span>
</div>`;

/** 常に許可するスキーム。埋め込み画像（data:）と setContent の about:blank だけを通す。 */
const ALWAYS_ALLOWED_SCHEMES = ['data:', 'about:', 'blob:'];

function isAllowedRequest(url: string, baseOrigin: string | null): boolean {
  if (ALWAYS_ALLOWED_SCHEMES.some((scheme) => url.startsWith(scheme))) return true;
  if (!baseOrigin) return false;
  try {
    return new URL(url).origin === baseOrigin;
  } catch {
    return false;
  }
}

/**
 * PDF 生成中のサブリクエストを、埋め込み済みの画像と同一オリジン（フォントと base href）に絞る（issue #23）。
 * interception が使えない環境では、PDF を空にしないよう制限せずに描画を続ける。
 * @returns 制限を有効にできたら true
 */
async function restrictSubrequests(page: Page, baseOrigin: string | null): Promise<boolean> {
  try {
    await page.setRequestInterception(true);
  } catch (error) {
    console.warn(`サブリクエストの制限を有効にできませんでした: ${messageOf(error)}`);
    return false;
  }

  page.on('request', (request: HTTPRequest) => {
    const action = isAllowedRequest(request.url(), baseOrigin) ? request.continue() : request.abort();
    action.catch(() => undefined);
  });
  return true;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `new URL()` が使えない値は「許可するオリジンなし」として扱う。 */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

async function drawPdf(page: Page, html: string, safeBase: string): Promise<Buffer> {
  // 先に同一オリジンを確立しておく。以降の setContent は document.open/write なので
  // オリジンは http://127.0.0.1:8710 のままになり、フォントを CORS なしで読める。
  await page.goto(`${safeBase}/`, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
  const withBase = html.replace('<head>', `<head><base href="${safeBase}/">`);
  await page.setContent(withBase, { waitUntil: 'load', timeout: 30_000 });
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
  return Buffer.from(pdf);
}

export async function renderPdf(html: string, baseUrl: string): Promise<Buffer> {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    // baseUrl はサーバー側で検証済みのローカルURL。念のため属性を壊す文字を落とす。
    const safeBase = baseUrl.replace(/["'<>\s]/g, '');
    const baseOrigin = originOf(safeBase);
    const restricted = await restrictSubrequests(page, baseOrigin);
    try {
      return await drawPdf(page, html, safeBase);
    } catch (error) {
      if (!restricted) throw error;
      // interception が原因で描画に失敗した場合の保険。制限なしで一度だけ作り直す。
      console.warn(`サブリクエスト制限下のPDF生成に失敗したため、制限なしで再試行します: ${messageOf(error)}`);
      const fallback = await browser.newPage();
      try {
        return await drawPdf(fallback, html, safeBase);
      } finally {
        await fallback.close().catch(() => undefined);
      }
    }
  } finally {
    await page.close().catch(() => undefined);
  }
}
