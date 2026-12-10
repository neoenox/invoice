import { computeTotals, formatQuantity, lineAmount } from './calc';
import type { Invoice, InvoiceLine, Settings } from './types';
import type { XlsxCell } from './xlsx';

/**
 * 請求書1件を Excel にするための行（A〜H の8列）。
 *
 * 一覧の `.xlsx` が1行1明細なのに対して、こちらは帳票と同じ並び（宛先・明細・
 * 小計/消費税/合計・振込先）を1シートに収める。列位置は
 * `invoiceXlsxColumnWidths()` の列幅と対応させてある（金額は H 列）。
 */

/** 小計・消費税・合計の行。ラベルを G 列、金額を H 列に置く。 */
function totalRow(label: string, amount: number): XlsxCell[] {
  return [null, null, null, null, null, null, label, amount];
}

/** 帳票の税率欄と同じ表記（`server/template.ts` の `rateLabel`）にそろえる。 */
function taxLabel(line: InvoiceLine): string {
  if (line.tax_rate === 0) return line.tax_category || '非課税';
  if (line.tax_rate === 8) return '8%（軽減）';
  return `${line.tax_rate}%`;
}

/** 列幅。品目名を広く、数量・単位・税率を狭く、金額を読みやすい幅にする。 */
const COLUMN_WIDTHS = [6, 34, 10, 6, 12, 12, 10, 14];

export function invoiceXlsxColumnWidths(): number[] {
  return [...COLUMN_WIDTHS];
}

export function invoiceXlsxRows(invoice: Invoice, settings: Settings): XlsxCell[][] {
  const customer = invoice.customer;
  const totals = computeTotals(invoice.lines);
  const addressee = `${customer.name} ${customer.honorific}`.trim();

  const rows: XlsxCell[][] = [
    ['請求書'],
    ['請求書番号', invoice.number, null, '発行日', invoice.issue_date, null, '支払期限', invoice.due_date],
    ['宛先', addressee, null, '発行元', settings.company_name],
    [customer.department, null, null, settings.address],
    [customer.postal_code ? `〒${customer.postal_code}` : null, customer.address, null, settings.tel],
    [
      customer.email,
      null,
      null,
      settings.registration_no ? `登録番号：${settings.registration_no}` : null,
    ],
    [],
    ['No', '品目', '数量', '単位', '単価', '金額', '税率', null],
  ];

  for (const [index, line] of invoice.lines.entries()) {
    rows.push([
      index + 1,
      line.name,
      Number(formatQuantity(line.quantity_milli)),
      line.unit,
      line.unit_price,
      lineAmount(line.quantity_milli, line.unit_price),
      taxLabel(line),
      null,
    ]);
  }

  rows.push([]);
  rows.push(totalRow('小計', totals.subtotal));
  for (const group of totals.taxGroups) {
    if (group.rate > 0) rows.push(totalRow(`消費税（${group.rate}%）`, group.tax));
  }
  rows.push(totalRow('合計', totals.total));
  rows.push([]);
  rows.push(['備考', invoice.note]);
  rows.push(['お振込先', settings.bank_info]);

  return rows;
}
