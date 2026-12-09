import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { monthEnd, todayISO } from '../shared/calc';
import type { CustomerSnapshot, InvoiceInput, InvoiceLine, Settings } from '../shared/types';
import { HONORIFICS } from '../shared/types';
import { backupDaily, openDb } from './db';
import { renderPdf } from './pdf';
import {
  createCustomer,
  createInvoice,
  createItem,
  deleteInvoice,
  duplicateInvoice,
  getInvoice,
  getSettings,
  listCustomers,
  listInvoices,
  listItems,
  saveInvoice,
  setInvoiceStatus,
  updateCustomer,
  updateItem,
  updateSettings,
} from './repo';
import { renderInvoiceHtml } from './template';

const TAX_RATES = [10, 8, 0];
const MAX_LINES = 300;
const MAX_QUANTITY_MILLI = 999_999_999_000;
const MAX_UNIT_PRICE = 999_999_999_999;
/** 1行あたりの上限（数量×単価が安全整数域に収まることを保証する）。 */
const MAX_LINE_AMOUNT = 999_999_999_999;

/** ローカル待受URLのホスト部のみを許可する。DNSリバインディングとHost偽装の遮断を兼ねる。 */
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/** HTTPステータスを伴う入力エラー。エラーミドルウェアで 4xx として返す。 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function str(value: unknown, maxLength = 2000): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

function int(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

/** YYYY-MM-DD 形式かつ実在する日付か。2026-02-31 のような繰り上がりを拒否する。 */
function isRealDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isoDate(value: unknown, fallback: string): string {
  const text = str(value, 10).trim();
  if (!text) return fallback;
  if (!isRealDate(text)) throw new HttpError(400, `日付が正しくありません: ${text}`);
  return text;
}

function normalizeCustomer(raw: unknown): CustomerSnapshot {
  const source = (raw ?? {}) as Record<string, unknown>;
  const honorific = str(source.honorific, 4);
  return {
    name: str(source.name, 200).trim(),
    department: str(source.department, 200),
    honorific: (HONORIFICS as readonly string[]).includes(honorific) ? honorific : '御中',
    postal_code: str(source.postal_code, 20),
    address: str(source.address, 500),
    email: str(source.email, 200),
  };
}

function normalizeLines(raw: unknown): InvoiceLine[] {
  const lines = Array.isArray(raw) ? raw.slice(0, MAX_LINES) : [];
  return lines.map((entry) => {
    const line = (entry ?? {}) as Record<string, unknown>;
    const taxRate = int(line.tax_rate, 10);
    const quantityMilli = Math.max(0, int(line.quantity_milli, 0));
    const unitPrice = Math.max(0, int(line.unit_price, 0));
    if (quantityMilli > MAX_QUANTITY_MILLI) throw new HttpError(400, '数量が大きすぎます');
    if (unitPrice > MAX_UNIT_PRICE) throw new HttpError(400, '単価が大きすぎます');
    // lineAmount は floor(quantityMilli * unitPrice / 1000)。積が安全整数域を超えると1円単位の誤差が出る。
    if (quantityMilli * unitPrice > MAX_LINE_AMOUNT * 1000) {
      throw new HttpError(400, '明細の金額が大きすぎます');
    }
    return {
      item_id: line.item_id == null ? null : int(line.item_id),
      name: str(line.name, 300),
      quantity_milli: quantityMilli,
      unit: str(line.unit, 20),
      unit_price: unitPrice,
      tax_rate: TAX_RATES.includes(taxRate) ? taxRate : 10,
    };
  });
}

function normalizeInvoice(raw: unknown): InvoiceInput {
  const source = (raw ?? {}) as Record<string, unknown>;
  const issueDate = isoDate(source.issue_date, todayISO());
  return {
    number: str(source.number, 40).trim(),
    issue_date: issueDate,
    due_date: isoDate(source.due_date, monthEnd(issueDate, 1)),
    status: source.status === 'issued' ? 'issued' : 'draft',
    customer: normalizeCustomer(source.customer),
    note: str(source.note, 5000),
    lines: normalizeLines(source.lines),
  };
}

function assetFilename(kind: 'logo' | 'hanko', dataUrl: string): { name: string; data: Buffer } {
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('画像はPNGまたはJPEGを指定してください');
  const data = Buffer.from(match[2] ?? '', 'base64');
  const isPng = data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
  const isJpeg = data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (!isPng && !isJpeg) throw new Error('画像データを読み取れませんでした');
  if (data.length > 4 * 1024 * 1024) throw new Error('画像は4MB以下にしてください');
  return { name: `${kind}.${isPng ? 'png' : 'jpg'}`, data };
}

function safeFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 80);
}

export interface AppContext {
  app: Express;
  db: DatabaseSync;
}

/**
 * 127.0.0.1 / localhost 以外の Host と、クロスサイト由来のリクエストを拒否する。
 * ブラウザは same-origin の POST に Origin を付けるため、Origin の一致で CSRF を弾ける。
 * curl やテストのように Origin / Sec-Fetch-Site を送らないクライアントは許可する。
 */
function localOnlyGuard(req: Request, res: Response, next: NextFunction): void {
  const host = req.get('host') ?? '';
  if (!LOCAL_HOST.test(host)) {
    res.status(403).json({ error: 'ローカル以外からのアクセスは許可されていません' });
    return;
  }

  const site = req.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') {
    res.status(403).json({ error: 'クロスサイトからのリクエストは許可されていません' });
    return;
  }

  const origin = req.get('origin');
  if (origin && origin !== `http://${host}`) {
    res.status(403).json({ error: 'クロスサイトからのリクエストは許可されていません' });
    return;
  }

  next();
}

export function createApp(dataDir: string): AppContext {
  const db = openDb(dataDir);
  const assetsDir = path.join(dataDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  backupDaily(db, dataDir);

  const app = express();
  app.use(localOnlyGuard);
  app.use(express.json({ limit: '12mb' }));
  app.use('/assets', express.static(assetsDir));

  // フォントはヘッドレスブラウザが同一オリジンで読み込むため CORS ヘッダは付与しない。
  app.use('/fonts', express.static(path.resolve('public/fonts')));

  app.get('/api/settings', (_req, res) => {
    res.json(getSettings(db));
  });

  app.put('/api/settings', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Partial<Settings> = {
      company_name: str(body.company_name, 200),
      address: str(body.address, 500),
      tel: str(body.tel, 50),
      email: str(body.email, 200),
      registration_no: str(body.registration_no, 20),
      bank_info: str(body.bank_info, 1000),
      default_note: str(body.default_note, 2000),
    };

    const current = getSettings(db);
    for (const kind of ['logo', 'hanko'] as const) {
      const key = `${kind}_file` as const;
      const dataUrl = body[`${kind}_data_url`];
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
        const asset = assetFilename(kind, dataUrl);
        fs.writeFileSync(path.join(assetsDir, asset.name), asset.data);
        if (current[key] && current[key] !== asset.name) {
          fs.rmSync(path.join(assetsDir, current[key]!), { force: true });
        }
        patch[key] = asset.name;
      } else if (dataUrl === null) {
        if (current[key]) fs.rmSync(path.join(assetsDir, current[key]!), { force: true });
        patch[key] = null;
      }
    }

    res.json(updateSettings(db, patch));
  });

  app.get('/api/customers', (req, res) => {
    res.json(listCustomers(db, req.query.include_archived === '1'));
  });

  app.post('/api/customers', (req, res) => {
    const customer = normalizeCustomer(req.body);
    if (!customer.name) return res.status(400).json({ error: '顧客名を入力してください' });
    res.status(201).json(createCustomer(db, customer));
  });

  app.put('/api/customers/:id', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, string | number> = {};
    for (const key of ['name', 'department', 'honorific', 'postal_code', 'address', 'email'] as const) {
      if (body[key] !== undefined) patch[key] = str(body[key], 500);
    }
    if (body.is_archived !== undefined) patch.is_archived = int(body.is_archived) ? 1 : 0;
    if (patch.name !== undefined && patch.name === '') {
      return res.status(400).json({ error: '顧客名を入力してください' });
    }
    const updated = updateCustomer(db, int(req.params.id), patch);
    if (!updated) return res.status(404).json({ error: '顧客が見つかりません' });
    res.json(updated);
  });

  app.get('/api/items', (req, res) => {
    res.json(listItems(db, req.query.include_archived === '1'));
  });

  app.post('/api/items', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = str(body.name, 300).trim();
    if (!name) return res.status(400).json({ error: '品目名を入力してください' });
    const taxRate = int(body.tax_rate, 10);
    res.status(201).json(
      createItem(db, {
        name,
        unit: str(body.unit, 20),
        unit_price: Math.min(MAX_UNIT_PRICE, Math.max(0, int(body.unit_price, 0))),
        tax_rate: TAX_RATES.includes(taxRate) ? taxRate : 10,
      }),
    );
  });

  app.put('/api/items/:id', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, string | number> = {};
    if (body.name !== undefined) patch.name = str(body.name, 300).trim();
    if (body.unit !== undefined) patch.unit = str(body.unit, 20);
    if (body.unit_price !== undefined) patch.unit_price = Math.max(0, int(body.unit_price, 0));
    if (body.tax_rate !== undefined) {
      const taxRate = int(body.tax_rate, 10);
      patch.tax_rate = TAX_RATES.includes(taxRate) ? taxRate : 10;
    }
    if (body.is_archived !== undefined) patch.is_archived = int(body.is_archived) ? 1 : 0;
    if (patch.name === '') return res.status(400).json({ error: '品目名を入力してください' });
    const updated = updateItem(db, int(req.params.id), patch);
    if (!updated) return res.status(404).json({ error: '品目が見つかりません' });
    res.json(updated);
  });

  app.get('/api/invoices', (req, res) => {
    res.json(listInvoices(db, str(req.query.q, 100), str(req.query.status, 10)));
  });

  app.post('/api/invoices', (_req, res) => {
    res.status(201).json(createInvoice(db));
  });

  app.post('/api/invoices/preview', (req, res) => {
    const draft = normalizeInvoice(req.body);
    if (!draft.number) draft.number = '（未採番）';
    res.json({ html: renderInvoiceHtml(draft, getSettings(db)) });
  });

  app.get('/api/invoices/:id', (req, res) => {
    const invoice = getInvoice(db, int(req.params.id));
    if (!invoice) return res.status(404).json({ error: '請求書が見つかりません' });
    res.json(invoice);
  });

  app.put('/api/invoices/:id', (req, res) => {
    const id = int(req.params.id);
    if (!getInvoice(db, id)) return res.status(404).json({ error: '請求書が見つかりません' });
    const input = normalizeInvoice(req.body);
    if (!input.number) return res.status(400).json({ error: '請求書番号を入力してください' });
    try {
      res.json(saveInvoice(db, id, input));
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        return res.status(409).json({ error: `請求書番号 ${input.number} は既に使われています` });
      }
      throw error;
    }
  });

  app.post('/api/invoices/:id/duplicate', (req, res) => {
    const copy = duplicateInvoice(db, int(req.params.id));
    if (!copy) return res.status(404).json({ error: '請求書が見つかりません' });
    res.status(201).json(copy);
  });

  app.delete('/api/invoices/:id', (req, res) => {
    if (!deleteInvoice(db, int(req.params.id))) {
      return res.status(404).json({ error: '請求書が見つかりません' });
    }
    res.status(204).end();
  });

  app.post('/api/invoices/:id/pdf', async (req: Request, res: Response) => {
    const id = int(req.params.id);
    const invoice = getInvoice(db, id);
    if (!invoice) return res.status(404).json({ error: '請求書が見つかりません' });
    if (!invoice.customer.name.trim()) return res.status(400).json({ error: '宛名を入力してください' });
    if (!invoice.lines.length) return res.status(400).json({ error: '明細を1行以上入力してください' });

    const html = renderInvoiceHtml(invoice, getSettings(db));
    // ホストは localOnlyGuard で検証済みだが、<base href> へ渡す前に二重に固定する。
    const baseUrl = `http://${String(req.get('host'))}`;
    const pdf = await renderPdf(html, baseUrl);

    if (invoice.status !== 'issued') setInvoiceStatus(db, id, 'issued');
    const fileName = safeFileName(`請求書_${invoice.number}_${invoice.customer.name}.pdf`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoice-${safeFileName(invoice.number)}.pdf"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    res.setHeader('Content-Length', String(pdf.length));
    res.end(pdf);
  });

  const distDir = path.resolve('dist');
  if (fs.existsSync(distDir)) app.use(express.static(distDir));

  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (status >= 500) console.error(error);
    res.status(status).json({ error: status >= 500 ? error.message || 'サーバーエラー' : error.message });
  });

  return { app, db };
}
