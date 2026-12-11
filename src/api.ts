import type {
  Customer,
  CustomerSnapshot,
  Invoice,
  InvoiceInput,
  InvoiceSummary,
  Item,
  Settings,
} from '../shared/types';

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
  createItem: (body: Pick<Item, 'name' | 'unit' | 'unit_price' | 'tax_rate'>) =>
    request<Item>('/api/items', { method: 'POST', body: JSON.stringify(body) }),
  updateItem: (id: number, body: Partial<Item>) =>
    request<Item>(`/api/items/${id}`, { method: 'PUT', body: JSON.stringify(body) }),

  listInvoices: async (
    query: string,
    status: string,
    page?: { limit: number; offset: number },
  ): Promise<{ rows: InvoiceSummary[]; total: number }> => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (status) params.set('status', status);
    if (page) {
      params.set('limit', String(page.limit));
      params.set('offset', String(page.offset));
    }
    const suffix = params.toString();
    const response = await fetch(`/api/invoices${suffix ? `?${suffix}` : ''}`);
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
    const rows = (await response.json()) as InvoiceSummary[];
    const total = Number(response.headers.get('X-Total-Count') ?? rows.length);
    return { rows, total };
  },
  createInvoice: () => request<Invoice>('/api/invoices', { method: 'POST' }),
  getInvoice: (id: number) => request<Invoice>(`/api/invoices/${id}`),
  saveInvoice: (id: number, body: InvoiceInput, revision?: number | null) =>
    request<Invoice>(`/api/invoices/${id}`, {
      method: 'PUT',
      // ローカル版（revision を返さない）には余計なフィールドを送らない。
      body: JSON.stringify(revision == null ? body : { ...body, revision }),
    }),
  duplicateInvoice: (id: number) =>
    request<Invoice>(`/api/invoices/${id}/duplicate`, { method: 'POST' }),
  deleteInvoice: (id: number) =>
    request<void>(`/api/invoices/${id}`, { method: 'DELETE' }),
  preview: (body: InvoiceInput) =>
    request<{ html: string }>('/api/invoices/preview', { method: 'POST', body: JSON.stringify(body) }),

  /** 一覧の「Excel出力」。検索・絞り込みを引き継いだ `.xlsx` をダウンロードする。 */
  exportInvoicesXlsx: async (query: string, status: string): Promise<{ blob: Blob; filename: string }> => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (status) params.set('status', status);
    const suffix = params.toString();
    const response = await fetch(`/api/invoices/export.xlsx${suffix ? `?${suffix}` : ''}`);
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const body = (await response.json()) as { error?: string };
        if (body?.error) message = body.error;
      } catch {
        /* JSON でない場合はそのまま */
      }
      throw new ApiError(message, response.status);
    }
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    return {
      blob: await response.blob(),
      filename: encoded?.[1] ? decodeURIComponent(encoded[1]) : 'invoices.xlsx',
    };
  },

  /** 請求書1件の「Excel」。一覧の Excel と違って帳票1枚分の表を返す。 */
  downloadInvoiceXlsx: async (id: number): Promise<{ blob: Blob; filename: string }> => {
    const response = await fetch(`/api/invoices/${id}/xlsx`);
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const body = (await response.json()) as { error?: string };
        if (body?.error) message = body.error;
      } catch {
        /* そのまま */
      }
      throw new Error(message);
    }
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    return {
      blob: await response.blob(),
      filename: encoded?.[1] ? decodeURIComponent(encoded[1]) : 'invoice.xlsx',
    };
  },

  downloadPdf: async (id: number): Promise<{ blob: Blob; filename: string }> => {
    const response = await fetch(`/api/invoices/${id}/pdf`, { method: 'POST' });
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const body = (await response.json()) as { error?: string };
        if (body?.error) message = body.error;
      } catch {
        /* そのまま */
      }
      throw new Error(message);
    }
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    return {
      blob: await response.blob(),
      filename: encoded?.[1] ? decodeURIComponent(encoded[1]) : 'invoice.pdf',
    };
  },
};
