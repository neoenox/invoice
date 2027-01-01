import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { formatQuantity, todayISO } from '../shared/calc';
import { invoiceTemplateXlsxSpec, invoiceXlsxSpec } from '../shared/invoice-xlsx';
import type { Settings } from '../shared/types';
import { createStyledXlsx, createXlsx } from '../shared/xlsx';
import type { XlsxCell } from '../shared/xlsx';
import {
  MAX_ITEM_NAME,
  MAX_ITEM_UNIT,
  MAX_UNIT_PRICE,
  TAX_RATES,
  HttpError,
  flag,
  int,
  isValidRegistrationNo,
  itemTaxCategory,
  normalizeCustomer,
  normalizeCustomerPatch,
  normalizeInvoice,
  normalizeItemPatch,
  normalizeRegistrationNo,
  str,
} from '../shared/validate';
import { backupDaily, openDb } from './db';
import { renderPdf } from './pdf';
import {
  createCustomer,
  createInvoice,
  createItem,
  deleteInvoice,
  duplicateInvoice,
  exportRows,
  getInvoice,
  INVOICE_PAGE_SIZE,
  getSettings,
  InvoiceConflictError,
  InvoiceLockedError,
  listCustomers,
  listInvoices,
  listItems,
  markIssuedLocal,
  saveInvoice,
  scanOrphanPdfs,
  deleteOrphanPdf,
  updateCustomer,
  updateItem,
  updateSettings,
} from './repo';
import { renderInvoiceHtml } from './template';

/** ローカル待受URLのホスト部のみを許可する。DNSリバインディングとHost偽装の遮断を兼ねる。 */
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

function assetFilename(kind: 'logo' | 'hanko', dataUrl: string): { name: string; data: Buffer } {
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new HttpError(400, '画像はPNGまたはJPEGを指定してください');
  const data = Buffer.from(match[2] ?? '', 'base64');
  const isPng = data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
  const isJpeg = data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (!isPng && !isJpeg) throw new HttpError(400, '画像データを読み取れませんでした');
  if (data.length > 4 * 1024 * 1024) throw new HttpError(400, '画像は4MB以下にしてください');
  return { name: `${kind}.${isPng ? 'png' : 'jpg'}`, data };
}

function safeFileName(value: string): string {
  const sliced = value.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 80);
  // サロゲートペアの途中で切ると、ヘッダの encodeURIComponent が URIError を投げる。
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

/** Content-Disposition の `filename=` に置ける ASCII だけの名前（日本語は `filename*` で送る）。 */
function asciiFileName(value: string): string {
  return safeFileName(value).replace(/[^\x20-\x7e]/g, '_') || 'invoice';
}

/** 発行済み PDF（または今作った PDF）を返す。 */
function sendPdf(res: Response, pdf: Buffer, number: string, customer: string): void {
  const fileName = safeFileName(`請求書_${number}_${customer}.pdf`);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="invoice-${asciiFileName(number)}.pdf"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  );
  res.setHeader('Content-Length', String(pdf.length));
  res.end(pdf);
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
    const registrationNo = normalizeRegistrationNo(body.registration_no);
    // 空欄は「未登録事業者」として許す。非空なら T + 13桁だけ受け付ける（issue #20）。
    if (registrationNo && !isValidRegistrationNo(registrationNo)) {
      throw new HttpError(400, '登録番号は「T」+ 13桁の数字で入力してください');
    }
    const patch: Partial<Settings> = {
      company_name: str(body.company_name, 200),
      address: str(body.address, 500),
      tel: str(body.tel, 50),
      email: str(body.email, 200),
      registration_no: registrationNo,
      bank_info: str(body.bank_info, 1000),
      default_note: str(body.default_note, 2000),
      show_net_amount: flag(body.show_net_amount),
      show_issue_date: flag(body.show_issue_date),
      show_due_date: flag(body.show_due_date),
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
    const patch = normalizeCustomerPatch(req.body);
    const updated = updateCustomer(db, int(req.params.id), patch);
    if (!updated) return res.status(404).json({ error: '顧客が見つかりません' });
    res.json(updated);
  });

  app.get('/api/items', (req, res) => {
    res.json(listItems(db, req.query.include_archived === '1'));
  });

  app.post('/api/items', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = str(body.name, MAX_ITEM_NAME).trim();
    if (!name) return res.status(400).json({ error: '品目名を入力してください' });
    const taxRate = int(body.tax_rate, 10);
    res.status(201).json(
      createItem(db, {
        name,
        unit: str(body.unit, MAX_ITEM_UNIT),
        unit_price: Math.min(MAX_UNIT_PRICE, Math.max(0, int(body.unit_price, 0))),
        tax_rate: TAX_RATES.includes(taxRate) ? taxRate : 10,
        tax_category: itemTaxCategory(TAX_RATES.includes(taxRate) ? taxRate : 10, body.tax_category),
      }),
    );
  });

  app.put('/api/items/:id', (req, res) => {
    const patch = normalizeItemPatch(req.body);
    const updated = updateItem(db, int(req.params.id), patch);
    if (!updated) return res.status(404).json({ error: '品目が見つかりません' });
    res.json(updated);
  });

  app.get('/api/invoices', (req, res) => {
    res.json(
      listInvoices(db, str(req.query.q, 100), str(req.query.status, 10), {
        // ページ送り（issue #112）。未指定なら既定の50件。
        limit: int(req.query.limit, INVOICE_PAGE_SIZE),
        offset: int(req.query.offset, 0),
      }),
    );
  });

  app.post('/api/invoices', (_req, res) => {
    res.status(201).json(createInvoice(db));
  });

  app.post('/api/invoices/preview', (req, res) => {
    const draft = normalizeInvoice(req.body);
    if (!draft.number) draft.number = '（未採番）';
    const raw = (req.body ?? {}) as { invoice_id?: unknown };
    let previewSettings = getSettings(db);
    // 発行済みの編集画面は、発行時の会社情報・振込先でプレビューする（PDF/Excel と揃える）。
    const invoiceId = raw.invoice_id == null ? null : int(raw.invoice_id, -1);
    if (invoiceId != null && invoiceId > 0) {
      const invoice = getInvoice(db, invoiceId);
      if (invoice?.status === 'issued' && invoice.issued_settings) previewSettings = invoice.issued_settings;
    }
    res.json({ html: renderInvoiceHtml(draft, previewSettings) });
  });

  /** 一覧の「Excel出力」。worker と同じ `.xlsx` を、依存を増やさず組み立てて返す。 */
  app.get('/api/invoices/export.xlsx', (req, res) => {
    const rows: XlsxCell[][] = [
      ['請求書番号', '顧客名', '発行日', '支払期限', '状態', '品目', '数量', '単位', '単価', '金額', '税率(%)', '税区分'],
    ];
    for (const row of exportRows(db, str(req.query.q, 100), str(req.query.status, 10))) {
      rows.push([
        row.number,
        row.customer_name,
        row.issue_date,
        row.due_date,
        row.status === 'issued' ? '発行済み' : '下書き',
        row.item_name,
        Number(formatQuantity(row.quantity_milli)),
        row.unit,
        row.unit_price,
        row.amount,
        row.tax_rate,
        // 0% のときだけ区分を持つ（8/10% は空）。CSV と同じ規則（issue #126）。
        row.tax_rate === 0 ? row.tax_category || '非課税' : '',
      ]);
    }

    const body = createXlsx(rows, '請求書一覧');
    const stamp = todayISO().replace(/-/g, '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoices-${stamp}.xlsx"; filename*=UTF-8''${encodeURIComponent(`請求書一覧_${stamp}.xlsx`)}`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', String(body.length));
    res.end(Buffer.from(body));
  });

  /** 請求書テンプレート（空の請求書）の「Excel」。帳票と同じレイアウトの空テンプレートを返す。 */
  app.get('/api/invoices/template.xlsx', (_req, res) => {
    const body = createStyledXlsx(invoiceTemplateXlsxSpec(), '請求書テンプレート');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoice-template.xlsx"; filename*=UTF-8''${encodeURIComponent('請求書テンプレート.xlsx')}`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', String(body.length));
    res.end(Buffer.from(body));
  });

  /** 請求書1件の「Excel」。帳票と同じ A4 1枚のレイアウトを、スタイル付きの `.xlsx` で返す。 */
  app.get('/api/invoices/:id/xlsx', (req, res) => {
    const invoice = getInvoice(db, int(req.params.id));
    if (!invoice) return res.status(404).json({ error: '請求書が見つかりません' });

    const currentSettings = getSettings(db);
    // 発行済みは発行時点の会社情報・振込先で固定する（PDF と同じ）。下書きは現在の設定を使う。
    const settings =
      invoice.status === 'issued' && invoice.issued_settings ? invoice.issued_settings : currentSettings;
    const body = createStyledXlsx(invoiceXlsxSpec(invoice, settings), '請求書');
    const fileName = safeFileName(`請求書_${invoice.number}_${invoice.customer.name}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoice-${asciiFileName(invoice.number)}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', String(body.length));
    res.end(Buffer.from(body));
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
    // revision は「未指定（旧クライアント）」のときだけなしとして扱う。null・文字列・小数など
    // 型が違う値は未指定とみなさず、0 を渡して競合（409）にする。`int()` は文字列や小数も
    // 切り捨ててしまうため、整数以外はここで弾く（VULN-01 の再監査）。
    const raw = (req.body ?? {}) as { revision?: unknown };
    let expectedRevision: number | null = null;
    if ('revision' in raw && raw.revision !== undefined) {
      expectedRevision =
        typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 1
          ? raw.revision
          : 0;
    }
    try {
      res.json(saveInvoice(db, id, input, expectedRevision));
    } catch (error) {
      if (error instanceof InvoiceConflictError) {
        return res.status(409).json({ error: error.message });
      }
      if (error instanceof InvoiceLockedError) {
        return res.status(409).json({ error: error.message });
      }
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
    try {
      if (!deleteInvoice(db, int(req.params.id))) {
        return res.status(404).json({ error: '請求書が見つかりません' });
      }
    } catch (error) {
      // 発行済みは証憑なので削除しない（訂正は複製。issue #119）。
      if (error instanceof InvoiceLockedError) {
        return res.status(409).json({ error: error.message });
      }
      throw error;
    }
    res.status(204).end();
  });

  app.post('/api/invoices/:id/pdf', async (req: Request, res: Response) => {
    const id = int(req.params.id);
    const invoice = getInvoice(db, id);
    if (!invoice) return res.status(404).json({ error: '請求書が見つかりません' });
    if (!invoice.customer.name.trim()) return res.status(400).json({ error: '宛名を入力してください' });
    if (!invoice.lines.length) return res.status(400).json({ error: '明細を1行以上入力してください' });

    // 発行済みは保存済み PDF を返す（issue #95）。?reissue=1 で明示的に作り直す。
    // 会社名の確認より先に返す（発行後に設定を空にしても、発行済み PDF は取り出せる）。
    const reissue = String(req.query.reissue ?? '') === '1';
    if (invoice.issued_pdf_key && !reissue) {
      const stored = path.join(dataDir, invoice.issued_pdf_key);
      if (fs.existsSync(stored)) {
        return sendPdf(res, fs.readFileSync(stored), invoice.number, invoice.customer.name);
      }
    }

    const currentSettings = getSettings(db);
    // 発行済みで保存 PDF が消えていた場合は、発行時のスナップショットで作り直す。
    const reuseIssuedSettings = invoice.status === 'issued' && invoice.issued_settings != null && !reissue;
    const pdfSettings = reuseIssuedSettings ? invoice.issued_settings! : currentSettings;
    // 発行元の会社名が空だと、誰が発行したか分からない証憑になる（issue #109）。
    if (!pdfSettings.company_name.trim()) {
      return res.status(400).json({ error: '発行元の会社名を設定してください（設定 → 発行元）' });
    }

    const html = renderInvoiceHtml(invoice, pdfSettings);
    // ホストは localOnlyGuard で検証済みだが、<base href> へ渡す前に二重に固定する。
    const baseUrl = `http://${String(req.get('host'))}`;
    const pdf = await renderPdf(html, baseUrl);
    const hash = crypto.createHash('sha256').update(pdf).digest('hex');
    const key = path.join('issued', String(id), `${hash}.pdf`);
    const file = path.join(dataDir, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pdf);
    try {
      // 描画前に読んだ revision を渡す。描画中に更新されていたら発行しない（VULN-01）。
      // 通常発行は「下書きのときだけ」を条件にし、同じ下書きの二重発行を片方だけにする。
      markIssuedLocal(
        db,
        id,
        // スナップショットを再利用するときは渡さない（COALESCE で既存の発行時設定を保つ）。
        { hash, key, settings: reuseIssuedSettings ? undefined : pdfSettings },
        invoice.revision ?? 1,
        {
          requireDraft: invoice.status !== 'issued' && !reissue,
          // 発行済みの再発行は、描画前に読んだ issued_hash から変わっていないことも条件にする。
          expectedIssuedHash: invoice.status === 'issued' ? (invoice.issued_hash ?? null) : undefined,
        },
      );
    } catch (error) {
      // 発行できなかった PDF は残さない（孤児ファイルを回収する）。
      // 削除も失敗したら、次に来た発行が残してしまったファイルに気づけるようログに残す。
      try {
        fs.rmSync(file, { force: true });
      } catch (cleanupError) {
        console.error(`発行できなかった PDF を削除できませんでした: ${file}`, cleanupError);
      }
      if (error instanceof InvoiceConflictError) {
        return res.status(409).json({ error: '請求書が更新されました。再読み込みしてから発行してください。' });
      }
      throw error;
    }
    return sendPdf(res, pdf, invoice.number, invoice.customer.name);
  });

  // ローカル版は単一ユーザー・認証なし。React 側は認証ありの画面構成なので、
  // 常に「ログイン済みの管理者」として返す（ブラウザからそのまま使えるように）。
  // ローカル版の状態確認（管理画面の「監査ログの状態」から使う）。
  // ローカル版には監査ログがないため、残った PDF だけを報告する。削除は DELETE ではなく
  // 明示的に POST /api/orphan-pdfs/cleanup を呼んだときだけ行う。
  app.get('/api/system/health', (_req, res) => {
    const scan = scanOrphanPdfs(dataDir, db);
    res.json({
      orphanPdfs: scan.orphans,
      orphanPdfEntries: scan.entries,
      ...(scan.error ? { orphanPdfError: scan.error } : {}),
      audit: { supported: false, detail: 'ローカル版には監査ログがありません' },
    });
  });

  app.post('/api/orphan-pdfs/cleanup', (req, res) => {
    const body = (req.body ?? {}) as { keys?: unknown };
    const keys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === 'string') : [];
    if (!keys.length) {
      const scan = scanOrphanPdfs(dataDir, db);
      return res.json({ orphans: scan.orphans, entries: scan.entries, deleted: [] });
    }
    const deleted: string[] = [];
    for (const key of keys) {
      if (deleteOrphanPdf(dataDir, db, key)) deleted.push(key);
    }
    const after = scanOrphanPdfs(dataDir, db);
    res.json({ orphans: after.orphans, entries: after.entries, deleted });
  });

  app.get('/api/auth/status', (_req, res) => {
    res.json({ hasUser: true, signedIn: true, email: 'local@localhost', role: 'admin', status: 'active' });
  });
  app.post('/api/auth/logout', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/api/account', (_req, res) => {
    res.json({ email: 'local@localhost', role: 'admin', status: 'active' });
  });
  app.post('/api/account/password', (_req, res) => {
    res.status(400).json({ error: 'ローカル版ではパスワード認証を使いません' });
  });
  // ローカル版は認証なしの単一ユーザーとして扱うため、管理者向け画面（AuditSection を含む）が
  // 出るようにする。なければ /api/users が 404 になり isAdmin が立たず、状態欄に届かない。
  app.get('/api/users', (_req, res) => {
    res.json({
      me: 0,
      isAdmin: true,
      users: [
        {
          id: 0,
          email: 'local@localhost',
          created_at: new Date().toISOString(),
          role: 'admin',
          status: 'active',
        },
      ],
    });
  });
  app.get('/api/audit', (_req, res) => {
    res.json({ rows: [] });
  });

  const distDir = path.resolve('dist');
  if (fs.existsSync(distDir)) app.use(express.static(distDir));

  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (status >= 500) console.error(error);
    // 内部エラーの文字列は返さない（スキーマ・SQL が漏れる）。詳細はログにだけ残す。
    res
      .status(status)
      .json({ error: status >= 500 ? 'サーバーエラーが発生しました。時間をおいてもう一度お試しください。' : error.message });
  });

  return { app, db };
}
