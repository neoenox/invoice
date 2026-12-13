import type { Totals } from './calc';

export interface CustomerSnapshot {
  name: string;
  department: string;
  honorific: string;
  postal_code: string;
  address: string;
  email: string;
}

export interface Customer extends CustomerSnapshot {
  id: number;
  is_archived: number;
  created_at: string;
}

export interface Item {
  id: number;
  name: string;
  unit: string;
  unit_price: number;
  tax_rate: number;
  /** 0% のときの税区分（非課税・不課税・免税・対象外）。8/10% は空。 */
  tax_category: string;
  is_archived: number;
  created_at: string;
}

export interface Settings {
  company_name: string;
  address: string;
  tel: string;
  email: string;
  registration_no: string;
  bank_info: string;
  default_note: string;
  /** 1 ならご請求金額に税抜金額を併記する（0 は税込だけ）。 */
  show_net_amount: number;
  logo_file: string | null;
  hanko_file: string | null;
}

export interface InvoiceLine {
  id?: number;
  item_id: number | null;
  name: string;
  quantity_milli: number;
  unit: string;
  unit_price: number;
  tax_rate: number;
  /** 税率0%のときの区分（非課税 / 不課税 / 免税 / 対象外）。空は非課税扱い。 */
  tax_category?: string;
}

export interface InvoiceInput {
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer: CustomerSnapshot;
  note: string;
  lines: InvoiceLine[];
}

export interface Invoice extends InvoiceInput {
  id: number;
  created_at: string;
  updated_at: string;
  totals: Totals;
  /** 楽観ロック用。ローカル版（server/repo.ts）は返さないため任意。 */
  revision?: number;
  /** 発行時のスナップショット（issue #12）。未発行なら null/未定義。 */
  issued_at?: string | null;
  issued_by?: string | null;
  issued_hash?: string | null;
  issued_pdf_key?: string | null;
}

/** 一覧の1ページ分（issue #112）。 */
export interface InvoicePage {
  rows: InvoiceSummary[];
  /** 絞り込み後の総件数。 */
  total: number;
  limit: number;
  offset: number;
}

export interface InvoiceSummary {
  id: number;
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer_name: string;
  total: number;
}

export const HONORIFICS = ['御中', '様'] as const;
