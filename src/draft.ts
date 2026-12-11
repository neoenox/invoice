import { computeTotals, formatQuantity, parseQuantity } from '../shared/calc';
import { MAX_LINES } from '../shared/validate';
import type { CustomerSnapshot, Invoice, InvoiceInput } from '../shared/types';

export interface DraftLine {
  key: string;
  item_id: number | null;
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

/** 保存の結果。'stale' は「保存中に編集された」ので、その内容は最新ではない。 */
export type SaveResult = 'saved' | 'stale' | 'failed';

/**
 * 最新の入力が保存されるまで保存する。
 * 保存中に入力が変わると 'stale' が返るので、最新の内容で保存し直す。
 * 編集が続いて追いつかないときは 'stale' を返して諦める（古い内容で PDF を出さない）。
 */
export async function saveUntilCurrent(
  latest: () => Draft | null,
  save: (draft: Draft) => Promise<SaveResult>,
  attempts = 3,
): Promise<SaveResult> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const current = latest();
    if (!current) return 'failed';
    const result = await save(current);
    if (result !== 'stale') return result;
  }
  return 'stale';
}

/**
 * 指定した行をすぐ下に複製する。上限（300行）に達していたら何もしない。
 * 以前は「行を追加」にだけ上限があり、複製を繰り返すと 300 行を超えて
 * 保存・PDF・Excel が 400 で失敗した。
 */
export function duplicateLineAt(lines: DraftLine[], index: number, max = MAX_LINES): DraftLine[] {
  if (lines.length >= max) return lines;
  const line = lines[index];
  if (!line) return lines;
  const next = [...lines];
  next.splice(index + 1, 0, { ...line, key: crypto.randomUUID() });
  return next;
}

/** 数量が数値として読めない行の index（0 始まり）。保存や PDF 出力を止める判定に使う。 */
export function invalidQuantityLines(draft: Draft): number[] {
  return draft.lines.flatMap((line, index) => (parseQuantity(line.quantity) === null ? [index] : []));
}

export function draftTotals(draft: Draft) {
  return computeTotals(toPayload(draft).lines);
}
