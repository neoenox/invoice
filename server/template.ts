import { computeTotals, formatDateJa, formatMoney, formatQuantity, formatTradedAt, lineAmount, lineTaxIncluded } from '../shared/calc';
import type { InvoiceInput, InvoiceLine, Settings } from '../shared/types';

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface RenderOptions {
  /** ロゴのURL。省略時は /assets/<file>（同一オリジン配信）。 */
  logoUrl?: string | null;
  /** 印影のURL。省略時は /assets/<file>。 */
  hankoUrl?: string | null;
  /** フォントCSSのURL。省略時は /fonts/noto.css。 */
  fontHref?: string;
}

/**
 * 帳票の税率欄。0% は税区分、8% は軽減税率の目印（※）を付ける。
 * 差し込みは呼び出し側で esc しない（ここで個別にエスケープする）。
 */
function rateLabel(line: InvoiceLine): string {
  if (line.tax_rate === 0) return esc(line.tax_category || '非課税');
  if (line.tax_rate === 8) return '8%※';
  return `${esc(String(line.tax_rate))}%`;
}

export function renderInvoiceHtml(invoice: InvoiceInput, settings: Settings, options: RenderOptions = {}): string {
  const totals = computeTotals(invoice.lines);
  const customer = invoice.customer;
  const fontHref = options.fontHref ?? '/fonts/noto.css';

  const rows = invoice.lines.length
    ? invoice.lines
        .map((line, index) => {
          const amount = lineAmount(line.quantity_milli, line.unit_price);
          return `<tr>
      <td class="c-traded">${esc(formatTradedAt(line.traded_at ?? ''))}</td>
      <td class="c-no">${index + 1}</td>
      <td class="c-name">${esc(line.name)}</td>
      <td class="c-num">${formatQuantity(line.quantity_milli)}</td>
      <td class="c-unit">${esc(line.unit)}</td>
      <td class="c-num">${formatMoney(line.unit_price)}</td>
      <td class="c-num strong">${formatMoney(amount)}</td>
      <td class="c-rate">${rateLabel(line)}</td>
      <td class="c-num">${formatMoney(lineTaxIncluded(line.quantity_milli, line.unit_price, line.tax_rate))}</td>
    </tr>`;
        })
        .join('\n')
    : `<tr><td colspan="9" class="empty">明細が未入力です</td></tr>`;

  // 適格請求書は「税率ごとに区分して合計した対価の額」と「その税額」の両方が要る
  // （消費税法第57条の4第1項第4号。issue #118）。税率ごとに対価額 → 税額の順で並べる。
  const taxRows = totals.taxGroups
    .filter((group) => group.rate > 0)
    .map(
      (group) =>
        `<tr><th>${esc(String(group.rate))}%対象（税抜）</th><td>${formatMoney(group.base)}</td></tr>` +
        `<tr><th>消費税（${esc(String(group.rate))}%）</th><td>${formatMoney(group.tax)}</td></tr>`,
    )
    .join('');

  // 0% の明細は税区分ごとに分けて表示する（非課税 / 不課税 / 免税 / 対象外）。
  // 区分が未設定の既存データは「非課税」としてまとめる。
  const taxFreeByCategory = new Map<string, number>();
  for (const line of invoice.lines) {
    if (line.tax_rate !== 0) continue;
    const category = line.tax_category || '非課税';
    taxFreeByCategory.set(
      category,
      (taxFreeByCategory.get(category) ?? 0) + lineAmount(line.quantity_milli, line.unit_price),
    );
  }
  const taxFreeRows = [...taxFreeByCategory]
    .map(([category, base]) => `<tr><th>${esc(category)}対象</th><td>${formatMoney(base)}</td></tr>`)
    .join('');

  const reducedRateNote = invoice.lines.some((line) => line.tax_rate === 8)
    ? '<div class="fine">※ は軽減税率（8%）対象の品目です。</div>'
    : '';

  const logoUrl = settings.logo_file ? (options.logoUrl ?? `/assets/${settings.logo_file}`) : null;
  const hankoUrl = settings.hanko_file ? (options.hankoUrl ?? `/assets/${settings.hanko_file}`) : null;
  const logo = logoUrl ? `<img class="logo" src="${esc(logoUrl)}" alt="">` : '';
  const hanko = hankoUrl ? `<img class="hanko" src="${esc(hankoUrl)}" alt="">` : '';

  const fromLines = [
    settings.address ? `<div>${esc(settings.address)}</div>` : '',
    settings.tel ? `<div>TEL ${esc(settings.tel)}</div>` : '',
    settings.email ? `<div>${esc(settings.email)}</div>` : '',
  ].filter(Boolean);

  const customerLines = [
    customer.department ? `<div class="to-dept">${esc(customer.department)}</div>` : '',
    customer.postal_code ? `<div class="to-addr">〒${esc(customer.postal_code)}</div>` : '',
    customer.address ? `<div class="to-addr">${esc(customer.address)}</div>` : '',
    customer.email ? `<div class="to-mail">${esc(customer.email)}</div>` : '',
  ]
    .filter(Boolean)
    .join('\n      ');

  const metaRows = [
    `<tr><th>請求書番号</th><td>${esc(invoice.number)}</td></tr>`,
    settings.show_issue_date !== 0
      ? `<tr><th>発行日</th><td>${esc(formatDateJa(invoice.issue_date))}</td></tr>`
      : '',
    settings.show_due_date !== 0
      ? `<tr><th>支払期限</th><td>${esc(formatDateJa(invoice.due_date))}</td></tr>`
      : '',
  ]
    .filter(Boolean)
    .join('\n      ');

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>請求書 ${esc(invoice.number)}</title>
<link rel="stylesheet" href="${esc(fontHref)}">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; }
  body {
    font-family: "Noto Sans JP", "Yu Gothic", "Meiryo", sans-serif;
    color: #1a1f26;
    font-size: 13px;
    line-height: 1.55;
    font-feature-settings: "tnum";
  }
  .invoice { padding: 0; }

  .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; }
  .title h1 { margin: 0; font-size: 32px; font-weight: 700; letter-spacing: 0.18em; line-height: 1.1; }
  .title .en { font-size: 10px; letter-spacing: 0.3em; color: #7a828c; margin-top: 6px; }
  .meta { border-collapse: collapse; font-size: 11.5px; margin-top: 4px; }
  .meta th { text-align: left; font-weight: 400; color: #5c6673; padding: 2px 14px 2px 0; white-space: nowrap; }
  .meta td { text-align: right; padding: 2px 0; white-space: nowrap; font-weight: 600; }

  .parties { display: flex; justify-content: space-between; align-items: flex-start; gap: 28px; margin-top: 28px; }
  .to { min-width: 0; flex: 1; }
  .to-name { font-size: 20px; font-weight: 700; padding-bottom: 6px; border-bottom: 1px solid #1a1f26; display: inline-block; min-width: 60%; }
  .to-name .honorific { font-size: 13px; font-weight: 400; margin-left: 10px; }
  .to-dept { margin-top: 6px; font-size: 12.5px; }
  .to-addr, .to-mail { font-size: 11.5px; color: #3d4652; margin-top: 2px; }

  .from { width: 62mm; flex: none; font-size: 11px; color: #3d4652; position: relative; padding-right: 2px; }
  .from .logo { max-height: 44px; max-width: 100%; display: block; margin-bottom: 6px; }
  .from-name { font-size: 14px; font-weight: 700; color: #1a1f26; margin-bottom: 4px; text-align: right; }
  .from .reg { margin-top: 3px; }
  .from .hanko { position: absolute; right: 0; top: 34px; width: 58px; height: 58px; object-fit: contain; opacity: 0.9; }

  .amount { display: flex; align-items: baseline; gap: 16px; margin-top: 24px; padding: 12px 18px; background: #f3f5f8; border-top: 2px solid #1a1f26; border-bottom: 1px solid #c9cfd8; }
  .amount .label { font-size: 12px; color: #3d4652; letter-spacing: 0.08em; }
  .amount .value { font-size: 30px; font-weight: 700; letter-spacing: 0.02em; }
  .amount .taxnote { font-size: 11px; color: #5c6673; }
  .amount .net { font-size: 12px; color: #3d4652; border-left: 1px solid #c9cfd8; padding-left: 14px; }

  table.lines { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 12px; }
  table.lines thead { display: table-header-group; }
  table.lines th { background: #eef1f5; border-bottom: 1.5px solid #1a1f26; text-align: left; padding: 7px 8px; font-weight: 600; font-size: 11px; white-space: nowrap; }
  table.lines td { border-bottom: 1px solid #dde1e7; padding: 7px 8px; vertical-align: top; }
  table.lines tr { break-inside: avoid; }
  table.lines tbody tr:nth-child(even) td { background: #fafbfc; }
  .c-no { width: 8mm; text-align: right; color: #7a828c; }
  .c-traded { width: 27mm; white-space: nowrap; color: #3d4652; font-size: 10.5px; font-variant-numeric: tabular-nums; }
  .c-name { width: auto; }
  .c-num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .c-unit { width: 14mm; text-align: center; color: #3d4652; }
  .c-rate { width: 16mm; text-align: center; color: #3d4652; }
  .c-name, .c-unit { word-break: break-word; }
  .strong { font-weight: 600; }
  td.empty { text-align: center; color: #8a929c; padding: 18px; }

  .bottom { display: table; width: 100%; border-spacing: 0; margin-top: 18px; break-inside: avoid; }
  .side { display: table-cell; vertical-align: top; padding-right: 20px; }
  .note { font-size: 11.5px; color: #3d4652; white-space: pre-wrap; }
  .note .h { font-weight: 700; color: #1a1f26; margin-bottom: 4px; font-size: 11px; letter-spacing: 0.08em; }
  .totals-cell { display: table-cell; width: 68mm; vertical-align: top; }
  .totals { width: 100%; border-collapse: collapse; font-size: 12px; }
  .totals th { text-align: left; font-weight: 400; color: #3d4652; padding: 5px 10px; }
  .totals td { text-align: right; padding: 5px 10px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .totals tr + tr th, .totals tr + tr td { border-top: 1px solid #dde1e7; }
  .totals .grand th, .totals .grand td { border-top: 2px solid #1a1f26; font-weight: 700; font-size: 15px; padding-top: 8px; padding-bottom: 8px; background: #f3f5f8; }

  .bank { margin-top: 22px; padding-top: 10px; border-top: 1px solid #dde1e7; font-size: 11px; color: #3d4652; white-space: pre-wrap; break-inside: avoid; }
  .bank .h { font-weight: 700; color: #1a1f26; letter-spacing: 0.08em; }
  .fine { margin-top: 8px; font-size: 9.5px; color: #8a929c; }
  @media print { .invoice { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
</style>
</head>
<body>
<div class="invoice">
  <div class="head">
    <div class="title">
      <h1>請求書</h1>
      <div class="en">INVOICE</div>
    </div>
    <table class="meta">
      ${metaRows}
    </table>
  </div>

  <div class="parties">
    <div class="to">
      <div class="to-name">${esc(customer.name)}<span class="honorific">${esc(customer.honorific)}</span></div>
      ${customerLines}
    </div>
    <div class="from">
      ${logo}
      <div class="from-name">${esc(settings.company_name)}</div>
      ${fromLines.join('\n      ')}
      ${settings.registration_no ? `<div class="reg">登録番号：${esc(settings.registration_no)}</div>` : ''}
      ${hanko}
    </div>
  </div>

  <div class="amount">
    <span class="label">ご請求金額</span>
    <span class="value">¥${formatMoney(totals.total)}</span>
    <span class="taxnote">（税込）</span>
    ${settings.show_net_amount ? `<span class="net">税抜 ¥${formatMoney(totals.subtotal)}</span>` : ''}
  </div>

  <table class="lines">
    <thead>
      <tr>
        <th class="c-traded">取引日時</th>
        <th class="c-no">No.</th>
        <th class="c-name">品目</th>
        <th class="c-num">数量</th>
        <th class="c-unit">単位</th>
        <th class="c-num">単価（税抜）</th>
        <th class="c-num">金額（税抜）</th>
        <th class="c-rate">税率</th>
        <th class="c-num">金額（税込）</th>
      </tr>
    </thead>
    <tbody>
    ${rows}
    </tbody>
  </table>

  <div class="bottom">
    <div class="side">
      <div class="note">${invoice.note ? `<div class="h">備考</div>${esc(invoice.note)}` : ''}</div>
      ${settings.bank_info ? `<div class="bank"><div class="h">お振込先</div>${esc(settings.bank_info)}</div>` : ''}
      ${totals.taxTotal > 0 ? '<div class="fine">※ 消費税は税率ごとに対価額を合計し、1円未満を切り捨てております。</div>' : ''}
      ${totals.taxTotal > 0 ? '<div class="fine">※ 明細の金額（税込）は1行ごとに1円未満を切り捨てております。</div>' : ''}
      ${reducedRateNote}
    </div>
    <div class="totals-cell">
      <table class="totals">
        <tr><th>小計（税抜）</th><td>¥${formatMoney(totals.subtotal)}</td></tr>
        ${taxRows}
        ${taxFreeRows}
        <tr class="grand"><th>合計（税込）</th><td>¥${formatMoney(totals.total)}</td></tr>
      </table>
    </div>
  </div>
</div>
</body>
</html>`;
}
