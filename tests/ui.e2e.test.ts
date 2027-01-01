import fs from 'node:fs';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser, type HTTPRequest, type Page } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { findChrome } from '../server/pdf';

/**
 * 画面を実ブラウザで確認する E2E（issue の振り返りで見つかった穴）。
 *
 * typecheck や build では、disabled の効き方・エラー表示・sandbox 属性は保証できない。
 * `npm run test:ui` は先に `npm run build` してからこのテストを実行する。
 */

let server: Server;
let db: DatabaseSync;
let browser: Browser;
let base = '';
let dataDir = '';
let issuedId = 0;
let draftId = 0;
/** スマホ表示のテスト専用の下書き（他のテストの入力に影響されないように別に作る）。 */
let mobileDraftId = 0;

async function jsonRequest<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(base + url, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!response.ok) {
    throw new Error(`${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function createInvoice(name: string): Promise<number> {
  const created = await jsonRequest<{ id: number; number: string }>('/api/invoices', { method: 'POST' });
  await jsonRequest(`/api/invoices/${created.id}`, {
    method: 'PUT',
    body: JSON.stringify({
      number: created.number,
      issue_date: '2026-12-08',
      due_date: '2027-01-31',
      status: 'draft',
      customer: {
        name,
        department: '',
        honorific: '御中',
        postal_code: '',
        address: '',
        email: '',
      },
      note: '',
      lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
    }),
  });
  return created.id;
}

async function open(hash: string): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(`${base}/${hash}`, { waitUntil: 'domcontentloaded' });
  return page;
}

/** スマホ幅（iPhone 12/13 相当）で開く。viewport は遷移前に決める。 */
async function openMobile(hash: string): Promise<Page> {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844 });
  await page.goto(`${base}/${hash}`, { waitUntil: 'domcontentloaded' });
  return page;
}

/** 実際に描画されているか（祖先の display: none も反映した computed style で見る）。 */
function isShown(page: Page, selector: string): Promise<boolean> {
  return page.$eval(
    selector,
    (element) => getComputedStyle(element).display !== 'none' && element.getClientRects().length > 0,
  );
}

/** ラベル文言でボタンを探して押す（文言が仕様なので、セレクタより先に見る）。 */
async function clickByText(page: Page, selector: string, label: string): Promise<void> {
  const handle = await page.evaluateHandle((sel: string, text: string) => {
    const elements = Array.from(document.querySelectorAll<HTMLElement>(sel));
    return elements.find((element) => (element.textContent ?? '').trim() === text) ?? null;
  }, selector, label);
  const element = handle.asElement();
  if (!element) {
    throw new Error(`${selector} に「${label}」が見つかりません`);
  }
  await element.click();
}

/** ページの外側で進む状態（保留したリクエストなど）を待つ。 */
async function waitUntil(check: () => boolean, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('待っていた条件が満たされませんでした');
}


beforeAll(async () => {
  if (!fs.existsSync(path.resolve('dist/index.html'))) {
    throw new Error('dist がありません。先に `npm run build` を実行してください（`npm run test:ui` なら自動で走ります）。');
  }

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-ui-'));
  const context = createApp(dataDir);
  db = context.db;
  server = context.app.listen(0, '127.0.0.1');
  const listening = Promise.withResolvers<void>();
  server.once('listening', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('no port');
  }
  base = `http://127.0.0.1:${address.port}`;

  issuedId = await createInvoice('発行済み商事');
  db.prepare("UPDATE invoices SET status = 'issued' WHERE id = ?").run(issuedId);
  draftId = await createInvoice('下書き商事');
  await jsonRequest('/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ company_name: 'テスト事務所', registration_no: 'T1234567890122' }),
  });
  mobileDraftId = await createInvoice('スマホ商事');

  browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}, 60_000);

afterAll(async () => {
  await browser?.close().catch(() => undefined);
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('請求書エディタ（実ブラウザ）', () => {
  it('発行済みは読み取り専用で、PDF の再出力は押せる', async () => {
    const page = await open(`#/invoices/${issuedId}`);
    await page.waitForSelector('.lock-banner', { timeout: 15_000 });

    expect(await page.$eval('fieldset.editor-form', (element) => (element as HTMLFieldSetElement).disabled)).toBe(true);
    expect(await page.$eval('button.btn.btn-primary', (element) => (element as HTMLButtonElement).disabled)).toBe(false);

    await page.close();
  }, 60_000);

  it('数量が不正ならエラーを出して保存せず、PDF を押せなくする', async () => {
    const page = await open(`#/invoices/${draftId}`);
    const input = await page.waitForSelector('table.lines-input tbody tr:first-child td.c-qty input', { timeout: 15_000 });
    if (!input) {
      throw new Error('数量の入力欄が見つかりません');
    }

    await input.click({ count: 3 });
    await input.type('1,000');

    await page.waitForSelector('.error-banner', { timeout: 10_000 });
    expect(await page.$eval('.error-banner', (element) => element.textContent ?? '')).toContain('数量は数字');
    expect(await page.$eval('button.btn.btn-primary', (element) => (element as HTMLButtonElement).disabled)).toBe(true);

    await page.close();
  }, 60_000);

  it('プレビューの iframe は sandbox 付きで描画される', async () => {
    const page = await open(`#/invoices/${draftId}`);
    await page.waitForSelector('.preview-pane iframe', { timeout: 15_000 });
    expect(await page.$eval('.preview-pane iframe', (element) => element.getAttribute('sandbox'))).toBe(
      'allow-same-origin',
    );
    await page.close();
  }, 60_000);

  it('下書きのPDF出力は確認ダイアログを出し、キャンセルすれば下書きのまま', async () => {
    const page = await open(`#/invoices/${draftId}`);
    const pdfButton = await page.waitForSelector('.editor-topbar button.btn-primary', { timeout: 15_000 });
    if (!pdfButton) {
      throw new Error('PDF出力ボタンが見つかりません');
    }
    await pdfButton.click();

    await page.waitForSelector('[role="dialog"]', { timeout: 10_000 });
    const summary = await page.$eval('.publish-dialog', (element) => element.textContent ?? '');
    expect(summary).toContain('下書き商事');
    expect(summary).toContain('11,000');
    expect(summary).toContain('発行すると編集できなくなります');

    await clickByText(page, '.publish-dialog button', 'キャンセル');
    await page.waitForFunction(() => document.querySelector('[role="dialog"]') === null, { timeout: 10_000 });

    const invoice = (await (await fetch(`${base}/api/invoices/${draftId}`)).json()) as { status: string };
    expect(invoice.status).toBe('draft');
    await page.close();
  }, 60_000);

  it('300行の上限では行を複製できない（#111）', async () => {
    // 上限ちょうどの明細を持つ下書きを API で作る。
    const created = await jsonRequest<{ id: number; number: string }>('/api/invoices', { method: 'POST' });
    const lines = Array.from({ length: 300 }, (_, index) => ({
      item_id: null,
      name: `行${index + 1}`,
      quantity_milli: 1000,
      unit: '式',
      unit_price: 100,
      tax_rate: 10,
    }));
    await jsonRequest(`/api/invoices/${created.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        number: created.number,
        issue_date: '2026-12-08',
        due_date: '2027-01-31',
        status: 'draft',
        customer: { name: '上限テスト商事', department: '', honorific: '御中', postal_code: '', address: '', email: '' },
        note: '',
        lines,
      }),
    });

    const page = await open(`#/invoices/${created.id}`);
    await page.waitForSelector('tbody tr', { timeout: 20_000 });

    const before = await page.$$eval('tbody tr', (rows) => rows.length);
    expect(before).toBe(300);

    // 1行目の複製ボタンを押しても増えない（ボタンは押せるが上限で弾く）。
    await page.evaluate(() => {
      const button = document.querySelector('tbody tr button[aria-label$="行目を複製"]');
      (button as HTMLButtonElement | undefined)?.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await page.$$eval('tbody tr', (rows) => rows.length)).toBe(300);

    // 行の追加も無効になっている。
    const addDisabled = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const add = buttons.find((button) => (button.textContent ?? '').includes('行を追加'));
      return (add as HTMLButtonElement | undefined)?.disabled ?? null;
    });
    expect(addDisabled).toBe(true);
    await page.close();
  }, 60_000);

  it('発行直後に余計な保存が走らない（#127）', async () => {
    // このテスト専用の下書きを API で作り、発行まで進める（他のテストの下書きを消費しない）。
    const created = await jsonRequest<{ id: number; number: string }>('/api/invoices', { method: 'POST' });
    await jsonRequest(`/api/invoices/${created.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        number: created.number,
        issue_date: '2026-12-08',
        due_date: '2027-01-31',
        status: 'draft',
        customer: { name: '発行テスト商事', department: '', honorific: '御中', postal_code: '', address: '', email: '' },
        note: '',
        lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
      }),
    });

    const page = await open(`#/invoices/${created.id}`);
    // 発行の前後で飛ぶ保存（PUT）を数える。発行前の同期保存が1回、
    // 発行後に余計な保存が走ると2回になる（issue #127）。
    const saves: number[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT' && request.url().includes(`/api/invoices/${created.id}`)) {
        saves.push(Date.now());
      }
    });

    const pdfButton = await page.waitForSelector('.editor-topbar button.btn-primary', { timeout: 15_000 });
    if (!pdfButton) {
      throw new Error('PDF出力ボタンが見つかりません');
    }
    await pdfButton.click();
    await page.waitForSelector('[role="dialog"]', { timeout: 10_000 });
    await clickByText(page, '.publish-dialog button', '発行してPDFを保存');

    await page.waitForFunction(
      () => (document.querySelector('.editor-notice')?.textContent ?? '').includes('発行済みにしました'),
      { timeout: 60_000 },
    );
    const afterNotice = saves.length;

    // 自動保存のデバウンス（700ms）を跨いでも、余計な保存は飛ばない。
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(afterNotice).toBe(1);
    expect(saves).toHaveLength(1);
    await page.close();
  }, 90_000);

  it('エディタに発行元の要約と設定への導線がある', async () => {
    const page = await open(`#/invoices/${draftId}`);
    await page.waitForSelector('.issuer-summary', { timeout: 15_000 });

    const summary = await page.$eval('.issuer-summary', (element) => element.textContent ?? '');
    expect(summary).toContain('テスト事務所');
    expect(summary).toContain('T1234567890122');
    expect(await page.$eval('.issuer-summary a', (element) => element.getAttribute('href'))).toBe('#/settings');

    await page.close();
  }, 60_000);

  it('未保存の間は「未保存」、保存が終わると「保存済み」と時刻を出す', async () => {
    const page = await open(`#/invoices/${draftId}`);
    const note = await page.waitForSelector('textarea.input.textarea', { timeout: 15_000 });
    if (!note) {
      throw new Error('備考の入力欄が見つかりません');
    }
    expect(await page.$eval('.save-state', (element) => element.getAttribute('aria-live'))).toBe('polite');

    await note.click();
    await note.type('e2e-check');
    await page.waitForFunction(
      () => (document.querySelector('.save-state')?.textContent ?? '').startsWith('保存済み'),
      { timeout: 15_000 },
    );
    await page.close();
  }, 60_000);
});

describe('保存の競合（実ブラウザ）', () => {
  it('保存中の編集は「保存済み」にせず、離脱時に警告する', async () => {
    const page = await browser.newPage();
    const held: HTTPRequest[] = [];
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.method() === 'PUT' && /\/api\/invoices\/\d+$/.test(request.url())) {
        held.push(request);
        return;
      }
      void request.continue();
    });

    await page.goto(`${base}/#/invoices/${draftId}`, { waitUntil: 'domcontentloaded' });
    const note = await page.waitForSelector('textarea.input.textarea', { timeout: 15_000 });
    if (!note) {
      throw new Error('備考の入力欄が見つかりません');
    }

    await note.click();
    await note.type('A');
    await waitUntil(() => held.length >= 1);
    await note.type('B');

    // 1回目を解放すると、2回目の保存が始まって保留になる。
    await held[0]!.continue();
    await waitUntil(() => held.length >= 2);

    const state = await page.$eval('.save-state', (element) => element.textContent ?? '');
    expect(state).not.toContain('保存済み');

    let dialogShown = false;
    page.once('dialog', async (dialog) => {
      dialogShown = true;
      await dialog.dismiss();
    });
    await page.click('button.back');
    await waitUntil(() => dialogShown);
    expect(await page.evaluate(() => location.hash)).toBe(`#/invoices/${draftId}`);

    await held[1]!.continue();
    await page.waitForFunction(
      () => (document.querySelector('.save-state')?.textContent ?? '').startsWith('保存済み'),
      { timeout: 15_000 },
    );
    await page.close();
  }, 60_000);
});

describe('スマホ表示（390×844・実ブラウザ）', () => {
  it('明細はカード表示になり、横スクロールせず、入力欄と操作ボタンが指で押せる大きさになる', async () => {
    const page = await openMobile(`#/invoices/${mobileDraftId}`);
    await page.waitForSelector('table.lines-input tbody tr:first-child td.c-qty input', { timeout: 15_000 });

    const widths = await page.$eval('.lines-scroll', (element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth + 1);

    // カード表示のラベルは td::before（content: attr(data-label)）が出す。
    const labels = await page.$$eval('table.lines-input tbody tr:first-child td', (cells) =>
      cells.map((cell) => cell.getAttribute('data-label')),
    );
    expect(labels).toEqual(['取引日時', '品目', '数量', '単位', '単価', '金額', '税率', '操作']);

    const inputHeight = await page.$eval('.c-qty .cell-input', (element) => element.getBoundingClientRect().height);
    expect(inputHeight).toBeGreaterThanOrEqual(40);

    const buttonSizes = await page.$$eval('.c-ops .icon-btn', (elements) =>
      elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return Math.min(rect.width, rect.height);
      }),
    );
    expect(buttonSizes.length).toBe(5);
    expect(Math.min(...buttonSizes)).toBeGreaterThanOrEqual(44);

    await page.close();
  }, 60_000);

  it('顧客は「＋ 新規」でフォームだけを表示し、「← 一覧へ」で一覧に戻る', async () => {
    await jsonRequest('/api/customers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'スマホ商店',
        department: '購買部',
        honorific: '御中',
        postal_code: '100-0001',
        address: '東京都千代田区',
        email: '',
      }),
    });

    const page = await openMobile('#/customers');
    await page.waitForSelector('[data-testid="customer-list"] table tbody tr', { timeout: 15_000 });
    expect(await isShown(page, '[data-testid="customer-form"]')).toBe(false);

    await page.click('[data-testid="customer-new"]');
    await page.waitForFunction(
      () => {
        const form = document.querySelector('[data-testid="customer-form"]');
        return form instanceof HTMLElement && form.getClientRects().length > 0;
      },
      { timeout: 10_000 },
    );
    expect(await isShown(page, '[data-testid="customer-list"]')).toBe(false);
    expect(await page.$eval('#customer-form-title', (element) => element.textContent)).toBe('新規顧客');

    await page.click('[data-testid="customer-cancel"]');
    await page.waitForFunction(
      () => {
        const list = document.querySelector('[data-testid="customer-list"]');
        return list instanceof HTMLElement && list.getClientRects().length > 0;
      },
      { timeout: 10_000 },
    );
    expect(await isShown(page, '[data-testid="customer-form"]')).toBe(false);

    // 行の編集は見出しに顧客名を出す（どの行を触っているか分かるように）。
    await page.click('[data-testid="customer-edit"]');
    await page.waitForFunction(
      () => {
        const form = document.querySelector('[data-testid="customer-form"]');
        return form instanceof HTMLElement && form.getClientRects().length > 0;
      },
      { timeout: 10_000 },
    );
    expect(await page.$eval('#customer-form-title', (element) => element.textContent ?? '')).toContain('スマホ商店');
    expect(await page.$eval('#customer-form-title', (element) => element.textContent ?? '')).toContain('顧客を編集');

    await page.close();
  }, 60_000);

  it('品目は「＋ 新規」でフォームだけを表示する', async () => {
    await jsonRequest('/api/items', {
      method: 'POST',
      body: JSON.stringify({ name: 'スマホ対応', unit: '式', unit_price: 5000, tax_rate: 10 }),
    });

    const page = await openMobile('#/items');
    await page.waitForSelector('[data-testid="item-list"] table tbody tr', { timeout: 15_000 });
    expect(await isShown(page, '[data-testid="item-form"]')).toBe(false);

    await page.click('[data-testid="item-new"]');
    await page.waitForFunction(
      () => {
        const form = document.querySelector('[data-testid="item-form"]');
        return form instanceof HTMLElement && form.getClientRects().length > 0;
      },
      { timeout: 10_000 },
    );
    expect(await isShown(page, '[data-testid="item-list"]')).toBe(false);
    expect(await page.$eval('#item-form-title', (element) => element.textContent)).toBe('新規品目');

    await page.close();
  }, 60_000);

  it('請求書一覧はカード表示になり、横スクロールしない', async () => {
    const page = await openMobile('#/invoices');
    await page.waitForSelector('.invoice-table tbody tr', { timeout: 15_000 });

    const layout = await page.evaluate(() => {
      const table = document.querySelector('.invoice-table');
      const parent = table?.parentElement;
      const head = table?.querySelector('thead');
      const row = table?.querySelector('tbody tr');
      if (!table || !parent || !head || !row) return null;
      return {
        noScroll: parent.scrollWidth <= parent.clientWidth + 1,
        headHidden: getComputedStyle(head).display === 'none',
        card: getComputedStyle(row).display === 'block',
      };
    });

    expect(layout).not.toBeNull();
    expect(layout!.headHidden).toBe(true);
    expect(layout!.card).toBe(true);
    expect(layout!.noScroll).toBe(true);

    await page.close();
  }, 60_000);
});

describe('請求書一覧（実ブラウザ）', () => {
  it('検索で0件になったときは「条件を解除」で元に戻せる', async () => {
    const page = await open('#/invoices');
    await page.waitForSelector('table.table tbody tr', { timeout: 15_000 });

    await page.type('#invoice-search', 'zzz該当なし');
    await page.waitForFunction(
      () => (document.querySelector('.empty-state .title')?.textContent ?? '') === '検索条件に一致する請求書がありません',
      { timeout: 10_000 },
    );

    await clickByText(page, '.empty-state button', '条件を解除');
    await page.waitForSelector('table.table tbody tr', { timeout: 10_000 });
    expect(await page.$eval('#invoice-search', (element) => (element as HTMLInputElement).value)).toBe('');
    await page.close();
  }, 60_000);

  it('件数が多いとページ送りが出て、次へで範囲が進む（#112）', async () => {
    // 一覧が1ページ（50件）に収まらない程度に作る。
    // 他のテストの行を押し出さないよう、専用の顧客名を付けて検索で絞り、
    // 発行日も古くして（一覧は発行日の新しい順）1ページ目を占有しないようにする。
    for (let index = 0; index < 55; index += 1) {
      const created = await jsonRequest<{ id: number; number: string }>('/api/invoices', { method: 'POST' });
      await jsonRequest(`/api/invoices/${created.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          number: created.number,
          issue_date: '2020-01-01',
          due_date: '2020-01-31',
          status: 'draft',
          customer: { name: 'ページ送り商事', department: '', honorific: '御中', postal_code: '', address: '', email: '' },
          note: '',
          lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 100, tax_rate: 10 }],
        }),
      });
    }

    const page = await open('#/invoices');
    await page.waitForSelector('#invoice-search', { timeout: 15_000 });
    await page.type('#invoice-search', 'ページ送り商事');
    const pager = await page.waitForSelector('.pager', { timeout: 20_000 });
    if (!pager) {
      throw new Error('ページ送りが見つかりません');
    }

    const state = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('.pager button'));
      return {
        range: document.querySelector('.pager .muted')?.textContent?.trim() ?? '',
        prevDisabled: (buttons[0] as HTMLButtonElement | undefined)?.disabled ?? null,
        nextDisabled: (buttons[1] as HTMLButtonElement | undefined)?.disabled ?? null,
      };
    });
    expect(state.range).toMatch(/全 \d+ 件中 1–50 件/);
    expect(state.prevDisabled).toBe(true);
    expect(state.nextDisabled).toBe(false);

    await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('.pager button'));
      (buttons[1] as HTMLButtonElement | undefined)?.click();
    });
    await page.waitForFunction(
      () => !(document.querySelector('.pager .muted')?.textContent ?? '').includes('1–50'),
      { timeout: 10_000 },
    );

    const after = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('.pager button'));
      return {
        range: document.querySelector('.pager .muted')?.textContent?.trim() ?? '',
        prevDisabled: (buttons[0] as HTMLButtonElement | undefined)?.disabled ?? null,
      };
    });
    expect(after.range).toMatch(/全 \d+ 件中 51–/);
    expect(after.prevDisabled).toBe(false);
    await page.close();
  }, 60_000);

  it('下書きは一覧から発行できず、編集画面へ移動する', async () => {
    const page = await open('#/invoices');
    await page.waitForSelector('table.table tbody tr', { timeout: 15_000 });

    const buttons = await page.evaluate((id) => {
      const rows = Array.from(document.querySelectorAll('table.table tbody tr'));
      const draft = rows.find((row) => row.querySelector(`a[href="#/invoices/${id}"]`));
      const issued = rows.find((row) => (row.textContent ?? '').includes('発行済み'));
      const texts = (row: Element | undefined) =>
        row ? Array.from(row.querySelectorAll('td.actions button')).map((button) => button.textContent?.trim() ?? '') : [];
      return { draft: texts(draft), issued: texts(issued) };
    }, draftId);

    expect(buttons.draft).toContain('開いて確認');
    expect(buttons.draft).not.toContain('PDF');
    expect(buttons.issued).toContain('PDF再出力');

    await page.evaluate((id) => {
      const rows = Array.from(document.querySelectorAll('table.table tbody tr'));
      const draft = rows.find((row) => row.querySelector(`a[href="#/invoices/${id}"]`));
      const button = Array.from(draft?.querySelectorAll('td.actions button') ?? []).find(
        (element) => element.textContent?.trim() === '開いて確認',
      );
      (button as HTMLButtonElement | undefined)?.click();
    }, draftId);

    await page.waitForFunction((id) => location.hash === `#/invoices/${id}`, { timeout: 15_000 }, draftId);
    const invoice = (await (await fetch(`${base}/api/invoices/${draftId}`)).json()) as { status: string };
    expect(invoice.status).toBe('draft');
    await page.close();
  }, 60_000);

  it('発行済みの行に削除ボタンはなく、API 直叩きも 409 で拒否される（#119）', async () => {
    const page = await open('#/invoices');
    await page.waitForSelector('table.table tbody tr', { timeout: 15_000 });

    const actions = await page.evaluate((ids) => {
      const rows = Array.from(document.querySelectorAll('table.table tbody tr'));
      const texts = (id: number) => {
        const row = rows.find((element) => element.querySelector(`a[href="#/invoices/${id}"]`));
        return Array.from(row?.querySelectorAll('td.actions button') ?? []).map((button) => button.textContent?.trim() ?? '');
      };
      return { issued: texts(ids.issued), draft: texts(ids.draft) };
    }, { issued: issuedId, draft: draftId });

    // 発行済みは証憑なので消せない（訂正は複製）。下書きは従来どおり消せる。
    expect(actions.issued).not.toContain('削除');
    expect(actions.draft).toContain('削除');

    // UI を迂回して API を直接叩いても拒否され、請求書は残る。
    const response = await fetch(`${base}/api/invoices/${issuedId}`, { method: 'DELETE' });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toContain('発行済み');
    const kept = (await (await fetch(`${base}/api/invoices/${issuedId}`)).json()) as { status: string };
    expect(kept.status).toBe('issued');
    await page.close();
  }, 60_000);
});

describe('ローカル API のエラー（実ブラウザなし）', () => {
  it('不正な画像は 500 ではなく 400 で返る（#125）', async () => {
    // 先頭が PNG/JPEG のマジックバイトでないデータ URL。
    const response = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company_name: 'テスト事務所', logo_data_url: 'data:image/png;base64,AAAA' }),
    });

    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain('画像');
  });

  it('4MB を超える画像も 400 で返る（#125）', async () => {
    const huge = `data:image/png;base64,${Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      Buffer.alloc(4 * 1024 * 1024 + 16),
    ]).toString('base64')}`;

    const response = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company_name: 'テスト事務所', logo_data_url: huge }),
    });

    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain('4MB');
  });
});

describe('キーボードと読み上げ（実ブラウザ）', () => {
  it('明細の操作ボタンは行番号付きの名前を持つ', async () => {
    const page = await open(`#/invoices/${draftId}`);
    await page.waitForSelector('table.lines-input tbody tr:first-child td.c-ops button', { timeout: 15_000 });

    const labels = await page.$$eval('table.lines-input tbody tr:first-child td.c-ops button', (elements) =>
      elements.map((element) => element.getAttribute('aria-label') ?? ''),
    );
    expect(labels).toHaveLength(5);
    expect(labels[0]).toContain('1行目');
    expect(labels[0]).toContain('ドラッグ');
    expect(labels[1]).toContain('1行目');
    expect(labels[1]).toContain('上へ移動');
    expect(labels[4]).toContain('1行目');
    expect(labels[4]).toContain('削除');
    expect(labels[3]).toContain('1行目');
    expect(labels[3]).toContain('複製');

    // アイコンだけでは分からないので、複製は文字ラベル付きで広い。
    const duplicate = await page.$eval(
      'table.lines-input tbody tr:first-child td.c-ops button:nth-child(4)',
      (element) => ({
        text: element.textContent ?? '',
        width: (element as HTMLElement).getBoundingClientRect().width,
      }),
    );
    expect(duplicate.text).toContain('複製');
    expect(duplicate.width).toBeGreaterThan(40);

    await page.close();
  }, 60_000);

  it('入力/プレビューのタブは ←→ と Home / End で切り替わる', async () => {
    // タブは狭い画面でだけ表示される（広い画面では常に入力とプレビューを並べる）。
    const page = await openMobile(`#/invoices/${draftId}`);
    await page.waitForSelector('#tab-form', { timeout: 15_000 });

    expect(await page.$eval('#tab-form', (element) => element.getAttribute('aria-controls'))).toBe('panel-form');
    expect(await page.$eval('#tab-preview', (element) => element.getAttribute('aria-controls'))).toBe('panel-preview');
    expect(await page.$eval('#tab-form', (element) => (element as HTMLButtonElement).tabIndex)).toBe(0);
    expect(await page.$eval('#tab-preview', (element) => (element as HTMLButtonElement).tabIndex)).toBe(-1);

    const selected = () =>
      page.evaluate(() => (document.querySelector('#tab-preview')?.getAttribute('aria-selected') ?? '') === 'true');
    const activeId = () => page.evaluate(() => document.activeElement?.id ?? '');

    await page.focus('#tab-form');
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () => document.querySelector('#tab-preview')?.getAttribute('aria-selected') === 'true',
      { timeout: 10_000 },
    );
    expect(await selected()).toBe(true);
    expect(await activeId()).toBe('tab-preview');

    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(
      () => document.querySelector('#tab-form')?.getAttribute('aria-selected') === 'true',
      { timeout: 10_000 },
    );
    expect(await activeId()).toBe('tab-form');

    await page.keyboard.press('End');
    await page.waitForFunction(
      () => document.querySelector('#tab-preview')?.getAttribute('aria-selected') === 'true',
      { timeout: 10_000 },
    );
    expect(await activeId()).toBe('tab-preview');

    await page.keyboard.press('Home');
    await page.waitForFunction(
      () => document.querySelector('#tab-form')?.getAttribute('aria-selected') === 'true',
      { timeout: 10_000 },
    );
    expect(await activeId()).toBe('tab-form');
    expect(await page.$eval('#tab-form', (element) => (element as HTMLButtonElement).tabIndex)).toBe(0);

    await page.close();
  }, 60_000);

  it('スマホでも入力中にプレビューが上に併記される', async () => {
    const page = await openMobile(`#/invoices/${draftId}`);
    await page.waitForSelector('#panel-form', { timeout: 15_000 });
    await page.waitForSelector('#panel-preview iframe', { timeout: 15_000 });

    const preview = await page.$eval('#panel-preview', (element) => {
      const style = getComputedStyle(element);
      return {
        display: style.display,
        position: style.position,
        height: element.getBoundingClientRect().height,
      };
    });
    expect(preview.display).not.toBe('none');
    expect(preview.position).toBe('sticky');
    expect(preview.height).toBeGreaterThan(100);

    // プレビューはフォームの上に置く（入力中も見える）。
    const tops = await page.evaluate(() => ({
      preview: document.getElementById('panel-preview')!.getBoundingClientRect().top,
      form: document.getElementById('panel-form')!.getBoundingClientRect().top,
    }));
    expect(tops.preview).toBeLessThan(tops.form);

    // プレビュータブに切り替えると、従来どおりフォームは隠れる。
    await page.click('#tab-preview');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('panel-form')!).display === 'none');

    await page.close();
  }, 60_000);

  it('複数ページの請求書はページ数と改ページ位置を表示する', async () => {
    const long = await jsonRequest<{ id: number; number: string }>('/api/invoices', { method: 'POST' });
    const lines = Array.from({ length: 60 }, (_, index) => ({
      item_id: null,
      name: `作業項目 ${index + 1}`,
      quantity_milli: 1000,
      unit: '式',
      unit_price: 10000,
      tax_rate: 10,
    }));
    await jsonRequest(`/api/invoices/${long.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        number: long.number,
        issue_date: '2026-12-10',
        due_date: '2027-01-31',
        status: 'draft',
        customer: {
          name: 'ページ確認商事',
          department: '',
          honorific: '御中',
          postal_code: '',
          address: '',
          email: '',
        },
        note: '',
        lines,
      }),
    });

    const page = await open(`#/invoices/${long.id}`);
    await page.waitForSelector('[data-testid="preview-page-count"]', { timeout: 20_000 });
    await page.waitForFunction(
      () => {
        const text = document.querySelector('[data-testid="preview-page-count"]')?.textContent ?? '';
        const match = /全 (\d+) ページ/.exec(text);
        return match ? Number(match[1]) > 1 : false;
      },
      { timeout: 20_000 },
    );

    const countText = await page.$eval('[data-testid="preview-page-count"]', (element) => element.textContent ?? '');
    expect(countText).toMatch(/全 \d+ ページ/);
    expect(await page.$$eval('.page-break', (elements) => elements.length)).toBeGreaterThan(0);
    expect(await page.$$eval('.page-badge', (elements) => elements.length)).toBeGreaterThan(1);

    await page.close();
  }, 60_000);

  it('Enter で次の入力欄へ移動し、最後の単価で行を追加する', async () => {
    const page = await open(`#/invoices/${draftId}`);
    await page.waitForSelector('[data-line="0"][data-field="quantity"]', { timeout: 15_000 });
    const lineCount = await page.$$eval('table.lines-input tbody tr', (rows) => rows.length);

    await page.focus('[data-line="0"][data-field="quantity"]');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-field') === 'unit', { timeout: 10_000 });

    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-field') === 'unit_price', {
      timeout: 10_000,
    });

    const lastIndex = lineCount - 1;
    await page.focus(`[data-line="${lastIndex}"][data-field="unit_price"]`);
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      (count) => document.querySelectorAll('table.lines-input tbody tr').length === count + 1,
      { timeout: 10_000 },
      lineCount,
    );

    const active = await page.waitForFunction(
      (expected) =>
        document.activeElement?.getAttribute('data-field') === 'name' &&
        document.activeElement?.getAttribute('data-line') === String(expected),
      { timeout: 10_000 },
      lineCount,
    );
    expect(active).not.toBeNull();

    await page.close();
  }, 60_000);

  it('発行前ダイアログはフォーカスを閉じ込め、閉じると元のボタンに戻る', async () => {
    const page = await open(`#/invoices/${draftId}`);
    const pdfButton = await page.waitForSelector('.editor-topbar button.btn-primary', { timeout: 15_000 });
    if (!pdfButton) {
      throw new Error('PDF出力ボタンが見つかりません');
    }
    await pdfButton.click();
    await page.waitForSelector('.publish-dialog', { timeout: 10_000 });

    const focusInDialog = () =>
      page.evaluate(() => {
        const dialog = document.querySelector('.publish-dialog');
        return dialog !== null && dialog.contains(document.activeElement);
      });
    expect(await focusInDialog()).toBe(true);

    for (let index = 0; index < 5; index += 1) {
      await page.keyboard.press('Tab');
      expect(await focusInDialog()).toBe(true);
    }
    await page.keyboard.down('Shift');
    await page.keyboard.press('Tab');
    await page.keyboard.up('Shift');
    expect(await focusInDialog()).toBe(true);

    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('.publish-dialog') === null, { timeout: 10_000 });
    expect(await page.evaluate(() => document.activeElement?.className ?? '')).toContain('btn-primary');

    await page.close();
  }, 60_000);

  it('数量エラーのバナーは role="alert" で読み上げられる', async () => {
    const page = await open(`#/invoices/${draftId}`);
    const input = await page.waitForSelector('table.lines-input tbody tr:first-child td.c-qty input', {
      timeout: 15_000,
    });
    if (!input) {
      throw new Error('数量の入力欄が見つかりません');
    }

    await input.click({ count: 3 });
    await input.type('1,000');
    await page.waitForSelector('.error-banner', { timeout: 10_000 });
    expect(await page.$eval('.error-banner', (element) => element.getAttribute('role'))).toBe('alert');
    expect(await page.$eval('.error-banner', (element) => element.textContent ?? '')).toContain('数量は数字');

    await page.close();
  }, 60_000);
});

describe('未保存の保護（実ブラウザ）', () => {
  it('設定は保存中に入力欄を無効化する', async () => {
    const page = await open('#/settings');
    const input = await page.waitForSelector('.settings-form input.input', { timeout: 15_000 });
    if (!input) {
      throw new Error('設定の入力欄が見つかりません');
    }

    let held: HTTPRequest | null = null;
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.method() === 'PUT' && request.url().includes('/api/settings')) {
        held = request;
        return;
      }
      void request.continue();
    });

    await input.click();
    await page.keyboard.press('End');
    await page.keyboard.type('x');
    await page.click('.page-head button.btn-primary');
    await waitUntil(() => held !== null);
    expect(await page.$eval('.settings-form input.input', (element) => element.matches(':disabled'))).toBe(true);

    await held!.continue();
    await page.waitForFunction(
      () => (document.querySelector('.ok')?.textContent ?? '').includes('設定を保存しました'),
      { timeout: 15_000 },
    );
    expect(await page.$eval('.settings-form input.input', (element) => element.matches(':disabled'))).toBe(false);
    await page.close();
  }, 60_000);

  it('税抜併記のトグルは保存され、再読み込み後も残る（実ブラウザ）', async () => {
    const page = await open('#/settings');
    const toggle = await page.waitForSelector('.settings-form input[type="checkbox"]', { timeout: 15_000 });
    if (!toggle) {
      throw new Error('税抜併記のトグルが見つかりません');
    }
    // 既定はオフ。
    expect(await (await toggle.getProperty('checked')).jsonValue()).toBe(false);

    // 追従バーが重なる位置なので、座標クリックではなく DOM の click を使う。
    await page.$eval('.settings-form input[type="checkbox"]', (element) => (element as HTMLInputElement).click());
    await page.waitForFunction(
      () => (document.querySelector('.settings-savebar-state')?.textContent ?? '').includes('未保存'),
      { timeout: 10_000 },
    );
    await page.click('.page-head button.btn-primary');
    await page.waitForFunction(
      () => (document.querySelector('.ok')?.textContent ?? '').includes('設定を保存しました'),
      { timeout: 15_000 },
    );

    // サーバーに 1 で保存され、開き直してもチェックが入っている。
    const settings = await jsonRequest<{ show_net_amount: number }>('/api/settings', { method: 'GET' });
    expect(settings.show_net_amount).toBe(1);

    await page.reload();
    const reopened = await page.waitForSelector('.settings-form input[type="checkbox"]', { timeout: 15_000 });
    expect(await (await reopened!.getProperty('checked')).jsonValue()).toBe(true);

    // 後続のテストに影響しないよう戻す。
    await page.$eval('.settings-form input[type="checkbox"]', (element) => (element as HTMLInputElement).click());
    expect(await (await reopened!.getProperty('checked')).jsonValue()).toBe(false);
    await page.click('.page-head button.btn-primary');
    await page.waitForFunction(
      () => (document.querySelector('.ok')?.textContent ?? '').includes('設定を保存しました'),
      { timeout: 15_000 },
    );
    await page.close();
  }, 60_000);

  it('設定も未保存なら離脱を確認する（#110）', async () => {
    const page = await open('#/settings');
    const input = await page.waitForSelector('.settings-form input.input', { timeout: 15_000 });
    if (!input) {
      throw new Error('設定の入力欄が見つかりません');
    }

    const warned = () =>
      page.evaluate(() => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      });

    // 読み込んだ直後は未保存ではない。
    expect(await warned()).toBe(false);

    await input.click();
    await page.keyboard.press('End');
    await page.keyboard.type('x');
    await page.waitForFunction(
      () => (document.querySelector('.settings-savebar-state')?.textContent ?? '').includes('未保存'),
      { timeout: 10_000 },
    );
    expect(await warned()).toBe(true);

    // 保存すると警告は解除される。
    await page.click('.page-head button.btn-primary');
    await page.waitForFunction(
      () => (document.querySelector('.ok')?.textContent ?? '').includes('設定を保存しました'),
      { timeout: 15_000 },
    );
    expect(await warned()).toBe(false);
    await page.close();
  }, 60_000);

  it('顧客のキャンセルは未保存の変更を確認する', async () => {
    const page = await open('#/customers');
    await page.setViewport({ width: 1280, height: 900 });
    const name = await page.waitForSelector('.form-pane input.input', { timeout: 15_000 });
    if (!name) {
      throw new Error('顧客名の入力欄が見つかりません');
    }

    await name.click();
    await name.type('zzz');

    let dismissed = false;
    page.once('dialog', async (dialog) => {
      dismissed = true;
      await dialog.dismiss();
    });
    await page.click('[data-testid="customer-cancel"]');
    await waitUntil(() => dismissed);
    expect(await page.$eval('.form-pane input.input', (element) => (element as HTMLInputElement).value)).toBe('zzz');

    page.once('dialog', async (dialog) => dialog.accept());
    await page.click('[data-testid="customer-cancel"]');
    await page.waitForFunction(
      () => (document.querySelector('.form-pane input.input') as HTMLInputElement | null)?.value === '',
      { timeout: 10_000 },
    );
    await page.close();
  }, 60_000);
});

describe('操作のフィードバック（実ブラウザ）', () => {
  it('請求書の削除に完了メッセージが出る', async () => {
    const created = await jsonRequest<{ id: number; number: string }>('/api/invoices', { method: 'POST' });
    const page = await open('#/invoices');
    await page.waitForSelector('table.table tbody tr', { timeout: 15_000 });

    page.once('dialog', async (dialog) => dialog.accept());
    const clicked = await page.evaluate((id) => {
      const rows = Array.from(document.querySelectorAll('table.table tbody tr'));
      const row = rows.find((element) => element.querySelector(`a[href="#/invoices/${id}"]`));
      const button = Array.from(row?.querySelectorAll('td.actions button') ?? []).find(
        (element) => element.textContent?.trim() === '削除',
      );
      (button as HTMLButtonElement | undefined)?.click();
      return Boolean(button);
    }, created.id);
    expect(clicked).toBe(true);

    await page.waitForFunction((number) => (document.querySelector('.ok')?.textContent ?? '').includes(number), {
      timeout: 10_000,
    }, created.number);
    await page.close();
  }, 60_000);

  it('顧客のアーカイブに完了メッセージが出る', async () => {
    await jsonRequest('/api/customers', {
      method: 'POST',
      body: JSON.stringify({ name: `アーカイブ確認 ${Date.now()}` }),
    });
    const page = await open('#/customers');
    await page.waitForSelector('table.table tbody tr', { timeout: 15_000 });

    await clickByText(page, 'table.table tbody tr button', 'アーカイブ');
    await page.waitForFunction(
      () => (document.querySelector('.ok')?.textContent ?? '').includes('アーカイブしました'),
      { timeout: 10_000 },
    );
    await page.close();
  }, 60_000);
});
