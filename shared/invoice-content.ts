import type { InvoiceInput } from './types';

/**
 * 発行済み請求書の「内容」を比較するための正規化。
 * 明細は順序も比較対象にし、税区分も含める（区分だけの変更も検出する）。
 * status は含めない（発行の有無は別で判定する）。
 */
export function invoiceContent(input: InvoiceInput): string {
  return JSON.stringify([
    input.number,
    input.issue_date,
    input.due_date,
    [
      input.customer.name,
      input.customer.department,
      input.customer.honorific,
      input.customer.postal_code,
      input.customer.address,
      input.customer.email,
    ],
    input.note,
    input.lines.map((line) => [
      line.item_id ?? null,
      line.name,
      line.quantity_milli,
      line.unit,
      line.unit_price,
      line.tax_rate,
      line.tax_category ?? '',
    ]),
  ]);
}
