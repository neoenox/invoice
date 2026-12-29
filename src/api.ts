import type {
  AuditHealth,
  AuditRepairPreview,
  Customer,
  CustomerSnapshot,
  Invoice,
  InvoiceInput,
  InvoicePage,
  Item,
  OrphanPdfEntry,
  Settings,
  SystemHealth,
} from '../shared/types';

export type { AuditRepairPreview, OrphanPdfEntry, SystemHealth } from '../shared/types';

/**
 * ダウンロード系の応答を確かめる。
 *
 * `request()` と同じく、401 ではセッション切れの合図（`invoice:unauthorized`）を出し、
 * サインイン画面に戻す。JSON でない応答（PDF/Excel のエラー）でも本文の error を拾う。
 */
async function downloadResponse(response: Response, fallbackName: string): Promise<{ blob: Blob; filename: string }> {
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      /* JSON でない場合はステータスのまま */
    }
    if (response.status === 401) window.dispatchEvent(new Event('invoice:unauthorized'));
    throw new ApiError(message, response.status);
  }
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  return {
    blob: await response.blob(),
    filename: encoded?.[1] ? decodeURIComponent(encoded[1]) : fallbackName,
  };
}

/** API のエラー。`status` には HTTP ステータスが入る（401 でサインイン画面へ戻すため）。 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      /* レスポンスがJSONでない場合はステータスのまま */
    }
    if (response.status === 401) window.dispatchEvent(new Event('invoice:unauthorized'));
    throw new ApiError(message, response.status);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'pending';

export interface AppUser {
  id: number;
  email: string;
  created_at: string;
  role: UserRole;
  status: UserStatus;
}

interface UserList {
  me: number;
  isAdmin: boolean;
  users: AppUser[];
}

/** 監査ログの1行（管理者のみ取得できる）。 */
export interface AuditEntry {
  id: number;
  entity: string;
  entity_id: number | null;
  invoice_id: number | null;
  action: string;
  before_json: string | null;
  after_json: string | null;
  at: string;
  actor: string | null;
  hash: string;
}

export const api = {
  authStatus: () =>
    request<{
      hasUser: boolean;
      signedIn: boolean;
      email: string | null;
      role: UserRole | null;
      status: UserStatus | null;
    }>('/api/auth/status'),
  signIn: (email: string, password: string) =>
    request<{ ok: boolean; email: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  signUp: (email: string, password: string, token: string) =>
    request<{ ok: boolean; email: string }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password, token }),
    }),
  signOut: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  getAccount: () => request<{ email: string; role: UserRole; status: UserStatus }>('/api/account'),
  changePassword: (current: string, next: string) =>
    request<{ ok: boolean }>('/api/account/password', {
      method: 'POST',
      body: JSON.stringify({ current_password: current, new_password: next }),
    }),

  listUsers: () => request<UserList>('/api/users'),
  deleteUser: (id: number) => request<UserList>(`/api/users/${id}`, { method: 'DELETE' }),

  approveUser: (id: number, role?: UserRole) =>
    request<UserList>(`/api/users/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ role: role ?? 'user' }),
    }),

  getSystemHealth: () => request<SystemHealth>('/api/system/health'),
  repairAudit: () =>
    request<{ repaired: number; brokenId: number | null; audit: { brokenId: number | null; legacyIds: number[]; unstampedIds?: number[]; repairPreview?: AuditRepairPreview } }>(
      '/api/audit/repair',
      { method: 'POST' },
    ),
  cleanupOrphanPdfs: (keys: string[]) =>
    request<{ orphans: string[]; entries?: OrphanPdfEntry[]; deleted: string[] }>('/api/orphan-pdfs/cleanup', {
      method: 'POST',
      body: JSON.stringify({ keys }),
    }),

  listAudit: (query = '', entity = '') => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (entity) params.set('entity', entity);
    const suffix = params.toString();
    return request<{ rows: AuditEntry[] }>(`/api/audit${suffix ? `?${suffix}` : ''}`);
  },

  getSettings: () => request<Settings>('/api/settings'),
  saveSettings: (body: Record<string, unknown>) =>
    request<Settings>('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),

  listCustomers: (includeArchived = false) =>
    request<Customer[]>(`/api/customers${includeArchived ? '?include_archived=1' : ''}`),
  createCustomer: (body: CustomerSnapshot) =>
    request<Customer>('/api/customers', { method: 'POST', body: JSON.stringify(body) }),
  updateCustomer: (id: number, body: Partial<Customer>) =>
    request<Customer>(`/api/customers/${id}`, { method: 'PUT', body: JSON.stringify(body) }),

  listItems: (includeArchived = false) =>
    request<Item[]>(`/api/items${includeArchived ? '?include_archived=1' : ''}`),
  createItem: (body: Pick<Item, 'name' | 'unit' | 'unit_price' | 'tax_rate' | 'tax_category'>) =>
    request<Item>('/api/items', { method: 'POST', body: JSON.stringify(body) }),
  updateItem: (id: number, body: Partial<Item>) =>
    request<Item>(`/api/items/${id}`, { method: 'PUT', body: JSON.stringify(body) }),

  listInvoices: (query: string, status: string, options: { limit?: number; offset?: number } = {}) => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (status) params.set('status', status);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset) params.set('offset', String(options.offset));
    const suffix = params.toString();
    return request<InvoicePage>(`/api/invoices${suffix ? `?${suffix}` : ''}`);
  },
  createInvoice: () => request<Invoice>('/api/invoices', { method: 'POST' }),
  getInvoice: (id: number) => request<Invoice>(`/api/invoices/${id}`),
  saveInvoice: (id: number, body: InvoiceInput, revision?: number | null) =>
    request<Invoice>(`/api/invoices/${id}`, {
      method: 'PUT',
      // revision があるときだけ送る（旧クライアント互換）。
      body: JSON.stringify(revision == null ? body : { ...body, revision }),
    }),
  duplicateInvoice: (id: number) =>
    request<Invoice>(`/api/invoices/${id}/duplicate`, { method: 'POST' }),
  deleteInvoice: (id: number) =>
    request<void>(`/api/invoices/${id}`, { method: 'DELETE' }),
  preview: (body: InvoiceInput, invoiceId?: number) =>
    request<{ html: string }>('/api/invoices/preview', {
      method: 'POST',
      // 発行済みの請求書は、サーバーが発行時のスナップショットでプレビューする。
      body: JSON.stringify(invoiceId == null ? body : { ...body, invoice_id: invoiceId }),
    }),

  /** 一覧の「Excel出力」。検索・絞り込みを引き継いだ `.xlsx` をダウンロードする。 */
  exportInvoicesXlsx: async (query: string, status: string): Promise<{ blob: Blob; filename: string }> => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (status) params.set('status', status);
    const suffix = params.toString();
    return downloadResponse(await fetch(`/api/invoices/export.xlsx${suffix ? `?${suffix}` : ''}`), 'invoices.xlsx');
  },

  /** 請求書テンプレート（空の請求書）の「Excel」。現在の設定を入れた帳票レイアウトを返す。 */
  downloadInvoiceTemplateXlsx: async (): Promise<{ blob: Blob; filename: string }> =>
    downloadResponse(await fetch('/api/invoices/template.xlsx'), 'invoice-template.xlsx'),

  /** 請求書1件の「Excel」。一覧の Excel と違って帳票1枚分の表を返す。 */
  downloadInvoiceXlsx: async (id: number): Promise<{ blob: Blob; filename: string }> =>
    downloadResponse(await fetch(`/api/invoices/${id}/xlsx`), 'invoice.xlsx'),

  downloadPdf: async (id: number): Promise<{ blob: Blob; filename: string }> =>
    downloadResponse(await fetch(`/api/invoices/${id}/pdf`, { method: 'POST' }), 'invoice.pdf'),
};
