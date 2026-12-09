import puppeteer, { type Browser } from '@cloudflare/puppeteer';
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

/**
 * Cloudflare Browser Rendering で PDF を作る。
 * 無料枠は 1日10分までなので、成功・失敗にかかわらず毎回ブラウザを閉じる。
 */
export async function renderPdf(html: string, env: Env): Promise<Uint8Array<ArrayBuffer>> {
  const browser = await launchBrowser(env);
  try {
    const page = await browser.newPage();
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
  } finally {
    await browser.close().catch(() => undefined);
  }
}
