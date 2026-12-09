import fs from 'node:fs';
import puppeteer, { type Browser } from 'puppeteer-core';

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

export async function renderPdf(html: string, baseUrl: string): Promise<Buffer> {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    // baseUrl はサーバー側で検証済みのローカルURL。念のため属性を壊す文字を落とす。
    const safeBase = baseUrl.replace(/["'<>\s]/g, '');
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
  } finally {
    await page.close().catch(() => undefined);
  }
}
