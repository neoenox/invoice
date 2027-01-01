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
  /** 1 なら帳票に発行日を表示する（0 は非表示）。 */
  show_issue_date: number;
  /** 1 なら帳票に支払期限を表示する（0 は非表示）。 */
  show_due_date: number;
  logo_file: string | null;
  hanko_file: string | null;
}

export interface InvoiceLine {
  id?: number;
  item_id: number | null;
  /** 取引日時（`YYYY-MM-DDTHH:mm`）。空は未入力。 */
  traded_at?: string;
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
  /** 楽観ロック用（Worker版・ローカル版の両方が返す）。 */
  revision?: number;
  /** 発行時のスナップショット（issue #12）。未発行なら null/未定義。 */
  issued_at?: string | null;
  issued_by?: string | null;
  issued_hash?: string | null;
  issued_pdf_key?: string | null;
  /** 発行時点の会社情報・振込先など。発行済み Excel の固定に使う。未発行や旧データは null/未定義。 */
  issued_settings?: Settings | null;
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

/** 修復プレビュー。ボタンを押す前に、直す行数と影響範囲を知らせる。 */
export interface AuditRepairPreview {
  brokenId: number | null;
  legacyCount: number;
  affectedCount: number;
  fromId: number | null;
  toId: number | null;
}

/** 監査ログの状態（管理者のみ）。壊れた行と旧形式の行を分けて知らせる。 */
export interface AuditHealth {
  supported: boolean;
  brokenId?: number | null;
  legacyIds?: number[];
  /** 再試行でもスタンプできなかった行の番号一覧（行番号つきで表示する）。 */
  unstampedIds?: number[];
  /** 修復前に直す行数と影響範囲。壊れた行があるときは affectedCount=0。 */
  repairPreview?: AuditRepairPreview;
  detail?: string;
}

/** 残った PDF 1件の状態（90日ルールの判定つき）。画面は `eligible` なものだけを渡す。 */
export interface OrphanPdfEntry {
  key: string;
  /** 最終発行の日時（ISO文字列）。分からないときは null。 */
  issuedAt: string | null;
  eligible: boolean;
  /** 削除できない理由。削除できるものは空文字。 */
  reason: string;
}

/** システムの状態（監査と残った PDF）。ローカル版では監査は未対応。 */
export interface SystemHealth {
  audit: AuditHealth;
  orphanPdfs: string[];
  /** 判定つきの一覧。古い画面では無いことがあるため任意。 */
  orphanPdfEntries?: OrphanPdfEntry[];
  orphanPdfError?: string;
}
