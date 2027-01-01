import { computeTotals, formatQuantity, parseQuantity } from '../shared/calc';
import type { CustomerSnapshot, Invoice, InvoiceInput } from '../shared/types';

export interface DraftLine {
  key: string;
  item_id: number | null;
  /** 取引日時（`YYYY-MM-DDTHH:mm`）。空は未入力。 */
  traded_at: string;
  name: string;
  quantity: string;
  unit: string;
  unit_price: string;
  tax_rate: number;
  /** 税率0%のときの区分（非課税 / 不課税 / 免税 / 対象外）。 */
  tax_category: string;
}

export interface Draft {
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer: CustomerSnapshot;
  note: string;
  lines: DraftLine[];
}

export function emptyLine(): DraftLine {
  return {
    key: crypto.randomUUID(),
    item_id: null,
    traded_at: '',
    name: '',
    quantity: '1',
    unit: '',
    unit_price: '',
    tax_rate: 10,
    tax_category: '',
  };
}

export function toDraft(invoice: Invoice): Draft {
  return {
    number: invoice.number,
    issue_date: invoice.issue_date,
    due_date: invoice.due_date,
    status: invoice.status,
    customer: { ...invoice.customer },
    note: invoice.note,
    lines: invoice.lines.map((line) => ({
      key: crypto.randomUUID(),
      item_id: line.item_id,
      traded_at: line.traded_at ?? '',
      name: line.name,
      quantity: formatQuantity(line.quantity_milli),
      unit: line.unit,
      unit_price: String(line.unit_price),
      tax_rate: line.tax_rate,
      tax_category: line.tax_category ?? '',
    })),
  };
}

export function toPayload(draft: Draft): InvoiceInput {
  return {
    number: draft.number,
    issue_date: draft.issue_date,
    due_date: draft.due_date,
    status: draft.status,
    customer: draft.customer,
    note: draft.note,
    lines: draft.lines.map((line) => ({
      item_id: line.item_id,
      traded_at: line.traded_at,
      name: line.name,
      // 不正な数量は invalidQuantityLines() 側で保存自体を止めるので、ここでは 0 に落とすだけにする。
      quantity_milli: parseQuantity(line.quantity) ?? 0,
      unit: line.unit,
      unit_price: Math.max(0, Math.trunc(Number(line.unit_price) || 0)),
      tax_rate: line.tax_rate,
      // 税区分は0%の行だけ送る（課税行は空）。
      tax_category: line.tax_rate === 0 ? line.tax_category : '',
    })),
  };
}

/** 明細の行を from から to へ移動した新しい配列を返す（並べ替え用。範囲外は同じ配列を返す）。 */
export function reorderLines<T>(lines: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= lines.length || to >= lines.length) return lines;
  const next = [...lines];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** 取引日時が早い順に並べる。未入力は末尾に置き、同じ日時は元の順を保つ。 */
export function sortLinesByTradedAt<T extends { traded_at: string }>(lines: T[]): T[] {
  return lines
    .map((line, index) => ({ line, index }))
    .sort((a, b) => {
      const at = a.line.traded_at;
      const bt = b.line.traded_at;
      if (at === bt) return a.index - b.index;
      if (!at) return 1;
      if (!bt) return -1;
      return at < bt ? -1 : 1;
    })
    .map((entry) => entry.line);
}

/** 数量が数値として読めない行の index（0 始まり）。保存や PDF 出力を止める判定に使う。 */
export function invalidQuantityLines(draft: Draft): number[] {
  return draft.lines.flatMap((line, index) => (parseQuantity(line.quantity) === null ? [index] : []));
}

export function draftTotals(draft: Draft) {
  return computeTotals(toPayload(draft).lines);
}
