export interface LineInput {
  quantity_milli: number;
  unit_price: number;
  tax_rate: number;
}

export interface TaxGroup {
  rate: number;
  base: number;
  tax: number;
}

export interface Totals {
  subtotal: number;
  taxGroups: TaxGroup[];
  taxTotal: number;
  total: number;
}

/** 行金額 = floor(数量(1/1000単位) × 単価)。整数演算で浮動小数を排除する。 */
export function lineAmount(quantityMilli: number, unitPrice: number): number {
  return Math.floor((quantityMilli * unitPrice) / 1000);
}

/** 行の税込金額 = 行金額 + floor(行金額 × 税率 / 100)。0% は行金額そのまま。 */
export function lineTaxIncluded(quantityMilli: number, unitPrice: number, taxRate: number): number {
  const amount = lineAmount(quantityMilli, unitPrice);
  return amount + Math.floor((amount * taxRate) / 100);
}

/** 税率ごとに対価を合計し、税率ごとに1回だけ1円未満を切り捨てる。 */
export function computeTotals(lines: LineInput[]): Totals {
  const baseByRate = new Map<number, number>();
  for (const line of lines) {
    const amount = lineAmount(line.quantity_milli, line.unit_price);
    baseByRate.set(line.tax_rate, (baseByRate.get(line.tax_rate) ?? 0) + amount);
  }

  const taxGroups: TaxGroup[] = [...baseByRate.entries()]
    .filter(([, base]) => base !== 0)
    .sort((a, b) => b[0] - a[0])
    .map(([rate, base]) => ({ rate, base, tax: Math.floor((base * rate) / 100) }));

  const subtotal = taxGroups.reduce((sum, group) => sum + group.base, 0);
  const taxTotal = taxGroups.reduce((sum, group) => sum + group.tax, 0);

  return { subtotal, taxGroups, taxTotal, total: subtotal + taxTotal };
}

/** 数量文字列を1/1000単位の整数へ。小数3桁まで、負数・記号は拒否。 */
export function parseQuantity(input: string): number | null {
  const text = input.trim();
  if (!/^\d{1,9}(\.\d{1,3})?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  return Number(whole) * 1000 + Number(fraction.padEnd(3, '0'));
}

/** 1/1000単位の数量を、末尾ゼロを落とした表示文字列へ。 */
export function formatQuantity(quantityMilli: number): string {
  const whole = Math.floor(quantityMilli / 1000);
  const fraction = String(quantityMilli % 1000).padStart(3, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

/** 金額を3桁区切りに。ロケール非依存で結果を固定する。 */
export function formatMoney(value: number): string {
  const sign = value < 0 ? '-' : '';
  return sign + Math.abs(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 日付(YYYY-MM-DD)を「2026年12月8日」へ。タイムゾーン変換は行わない。 */
export function formatDateJa(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  return `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日`;
}

/** 取引日(YYYY-MM-DD)を「2026/12/31」へ。旧データの `YYYY-MM-DDTHH:mm` も受け付ける。タイムゾーン変換は行わない。 */
export function formatTradedAt(value: string): string {
  const dateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (dateTime) return `${dateTime[1]}/${dateTime[2]}/${dateTime[3]} ${dateTime[4]}:${dateTime[5]}`;
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) return `${date[1]}/${date[2]}/${date[3]}`;
  return value;
}

/**
 * 日本時間（Asia/Tokyo）の `YYYY-MM-DD`。
 *
 * Cloudflare Workers は UTC で動くので、ローカル時刻（`getFullYear()` など）に頼ると
 * JST 0:00〜8:59 のあいだ前日になり、新規作成・複製・採番（`YYYYMM-NNN`）や
 * 出力ファイル名が1日ずれる（issue #107）。ローカル版（JST の PC）でも同じ結果になる。
 */
const JST_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function todayISO(now = new Date()): string {
  return JST_DATE.format(now);
}

/** 指定日から monthOffset か月後の月末日を ISO 日付で返す。 */
export function monthEnd(isoDate: string, monthOffset: number): string {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(isoDate);
  if (!match) throw new Error(`invalid date: ${isoDate}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, month - 1 + monthOffset + 1, 0)).getUTCDate();
  const target = new Date(Date.UTC(year, month - 1 + monthOffset, 1));
  return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
}

/** 請求書番号 YYYYMM-NNN。同月の既存番号の最大値+1。 */
export function nextInvoiceNumber(existingNumbers: string[], issueDate: string): string {
  const prefix = issueDate.slice(0, 7).replace('-', '');
  let max = 0;
  for (const number of existingNumbers) {
    const match = new RegExp(`^${prefix}-(\\d+)$`).exec(number);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}
