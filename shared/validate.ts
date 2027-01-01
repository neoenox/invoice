import { monthEnd, todayISO } from './calc';
import { HONORIFICS, type CustomerSnapshot, type InvoiceInput, type InvoiceLine } from './types';

/**
 * 入力の検証と正規化。Worker（`worker/worker.ts`）とローカルサーバー（`server/app.ts`）で
 * 同じルールを使うため、ここに集約する（issue #22: POST と PUT の不整合をなくす）。
 */

/** 入力の不正。`status` は HTTP のステータスで、呼び出し側がそのまま返す。 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const TAX_RATES = [10, 8, 0];
export const MAX_LINES = 300;
export const MAX_QUANTITY_MILLI = 999_999_999_000;
export const MAX_UNIT_PRICE = 999_999_999_999;
export const MAX_LINE_AMOUNT = 999_999_999_999;
export const MAX_ITEM_NAME = 300;
export const MAX_ITEM_UNIT = 20;

/** 税率0%の明細の区分。空文字は従来どおり「非課税」として扱う。 */
export const TAX_CATEGORIES = ['非課税', '不課税', '免税', '対象外'] as const;

export function isTaxCategory(value: string): boolean {
  return (TAX_CATEGORIES as readonly string[]).includes(value);
}

/** 品目の税区分。0% のときだけ意味を持つ（8% / 10% は空に揃える）。 */
export function itemTaxCategory(taxRate: number, value: unknown): string {
  if (taxRate !== 0) return '';
  const category = str(value, 10);
  return isTaxCategory(category) ? category : '';
}

/**
 * 登録番号の検査用数字（先頭1桁）。
 *
 * 国税庁の法人番号の仕様: 基礎番号12桁について最下位を1桁目として、
 * 奇数桁は1倍・偶数桁は2倍し、それぞれの積の各桁を足し合わせた合計 S から
 * `9 - (S mod 9)` を求める。登録番号は「T」+ 法人番号（検査用数字1桁 + 基礎番号12桁）。
 * 例: 基礎番号 700110005901 の検査用数字は 8 で、法人番号は 8700110005901。
 */
function registrationCheckDigit(baseDigits: string): number {
  let sum = 0;
  for (let fromRight = 0; fromRight < 12; fromRight += 1) {
    const digit = Number(baseDigits[11 - fromRight]);
    const product = digit * (fromRight % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 10) + (product % 10);
  }
  return 9 - (sum % 9);
}

/**
 * 適格請求書発行事業者の登録番号は「T」+ 13桁の数字で、先頭1桁は検査用数字。
 * 空欄は未登録（免税事業者など）として許す。帳票には登録番号を出さない（issue #151）。
 *
 * 形式だけでなく検査用数字まで見る（#117、P2-01）。ただし実在性（登録が有効か）は
 * 国税庁の公表情報との照合が必要で、ここでは確かめていない。
 */
export function isValidRegistrationNo(value: string): boolean {
  if (!/^T\d{13}$/.test(value)) return false;
  return registrationCheckDigit(value.slice(2)) === Number(value[1]);
}

/** 全角の T / 数字を半角に揃える（日本語 IME 対策）。 */
export function normalizeRegistrationNo(value: unknown): string {
  return str(value, 20).normalize('NFKC').trim().toUpperCase();
}

/** 顧客の各項目の上限。作成（POST）と更新（PUT）で共通。 */
export const CUSTOMER_LIMITS = {
  name: 200,
  department: 200,
  honorific: 4,
  postal_code: 20,
  address: 500,
  email: 200,
} as const;

/** 孤立したサロゲート（UTF-16 の片割れ）を U+FFFD に置き換える。 */
function toWellFormed(value: string): string {
  let out = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[index]! + value[index + 1]!;
        index += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[index]!;
    }
  }
  return out;
}

/** 上限で切るときにサロゲートペアを分断しない。 */
function sliceWellFormed(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const sliced = text.slice(0, maxLength);
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

export function str(value: unknown, maxLength = 2000): string {
  return typeof value === 'string' ? sliceWellFormed(toWellFormed(value), maxLength) : '';
}

export function int(value: unknown, fallback = 0): number {
  // Number(null) / Number('') / Number(false) は 0 になる。未入力は 0 ではなく
  // fallback に戻す（税率の null が 0%＝非課税として保存されるのを防ぐ）。
  if (value === null || value === undefined || typeof value === 'boolean') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

/**
 * 0 / 1 のフラグを読む。`undefined` は「未指定」を意味し、保存側で据え置きになる。
 * JSON の true/false と "1"/"0" も受ける（クライアントの指定ゆれを吸収する）。
 */
export function flag(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return value === true || value === 1 || value === '1' || value === 'true' ? 1 : 0;
}

function isRealDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function isoDate(value: unknown, fallback: string): string {
  const text = str(value, 10).trim();
  if (!text) return fallback;
  if (!isRealDate(text)) throw new HttpError(400, `日付が正しくありません: ${text}`);
  return text;
}

/** 取引日時は `YYYY-MM-DDTHH:mm`（datetime-local の値）。空は未入力として許す。 */
export function isValidTradedAt(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text);
  if (!match) return false;
  if (!isRealDate(`${match[1]}-${match[2]}-${match[3]}`)) return false;
  return Number(match[4]) <= 23 && Number(match[5]) <= 59;
}

export function isHonorific(value: string): boolean {
  return (HONORIFICS as readonly string[]).includes(value);
}

export function normalizeCustomer(raw: unknown): CustomerSnapshot {
  const source = (raw ?? {}) as Record<string, unknown>;
  const honorific = str(source.honorific, CUSTOMER_LIMITS.honorific);
  return {
    name: str(source.name, CUSTOMER_LIMITS.name).trim(),
    department: str(source.department, CUSTOMER_LIMITS.department),
    honorific: isHonorific(honorific) ? honorific : '御中',
    postal_code: str(source.postal_code, CUSTOMER_LIMITS.postal_code),
    address: str(source.address, CUSTOMER_LIMITS.address),
    email: str(source.email, CUSTOMER_LIMITS.email),
  };
}

/**
 * `PUT /api/customers/:id` の部分更新。
 * 作成時（`normalizeCustomer`）と同じ上限・敬称のホワイトリストを掛ける。
 */
export function normalizeCustomerPatch(raw: unknown): Record<string, string | number> {
  const body = (raw ?? {}) as Record<string, unknown>;
  const patch: Record<string, string | number> = {};
  if (body.name !== undefined) {
    const name = str(body.name, CUSTOMER_LIMITS.name).trim();
    if (!name) throw new HttpError(400, '顧客名を入力してください');
    patch.name = name;
  }
  if (body.honorific !== undefined) {
    const honorific = str(body.honorific, CUSTOMER_LIMITS.honorific);
    patch.honorific = isHonorific(honorific) ? honorific : '御中';
  }
  for (const key of ['department', 'postal_code', 'address', 'email'] as const) {
    if (body[key] !== undefined) patch[key] = str(body[key], CUSTOMER_LIMITS[key]);
  }
  if (body.is_archived !== undefined) patch.is_archived = int(body.is_archived) ? 1 : 0;
  return patch;
}

/** `PUT /api/items/:id` の部分更新。作成時と同じ上限を掛ける。 */
export function normalizeItemPatch(raw: unknown): Record<string, string | number> {
  const body = (raw ?? {}) as Record<string, unknown>;
  const patch: Record<string, string | number> = {};
  if (body.name !== undefined) {
    const name = str(body.name, MAX_ITEM_NAME).trim();
    if (!name) throw new HttpError(400, '品目名を入力してください');
    patch.name = name;
  }
  if (body.unit !== undefined) patch.unit = str(body.unit, MAX_ITEM_UNIT);
  if (body.unit_price !== undefined) {
    patch.unit_price = Math.min(MAX_UNIT_PRICE, Math.max(0, int(body.unit_price, 0)));
  }
  if (body.tax_rate !== undefined) {
    const taxRate = int(body.tax_rate, 10);
    patch.tax_rate = TAX_RATES.includes(taxRate) ? taxRate : 10;
    if (patch.tax_rate !== 0) patch.tax_category = '';
  }
  if (body.tax_category !== undefined && patch.tax_category === undefined) {
    patch.tax_category = itemTaxCategory(0, body.tax_category);
  }
  if (body.is_archived !== undefined) patch.is_archived = int(body.is_archived) ? 1 : 0;
  return patch;
}

/**
 * 明細の正規化。行数が上限を超えていたら拒否する（issue #46）。
 * 以前は `slice` で超過分を捨てていたので、300行を超える保存が 200 で通り、
 * 残りが黙って消えていた（ユーザーには保存できたように見える）。
 */
export function normalizeLines(raw: unknown): InvoiceLine[] {
  if (Array.isArray(raw) && raw.length > MAX_LINES) {
    throw new HttpError(400, `明細は${MAX_LINES}行までです`);
  }
  const lines = Array.isArray(raw) ? raw : [];
  return lines.map((entry) => {
    const line = (entry ?? {}) as Record<string, unknown>;
    const taxRate = int(line.tax_rate, 10);
    const quantityMilli = Math.max(0, int(line.quantity_milli, 0));
    const unitPrice = Math.max(0, int(line.unit_price, 0));
    if (quantityMilli > MAX_QUANTITY_MILLI) throw new HttpError(400, '数量が大きすぎます');
    if (unitPrice > MAX_UNIT_PRICE) throw new HttpError(400, '単価が大きすぎます');
    if (quantityMilli * unitPrice > MAX_LINE_AMOUNT * 1000) throw new HttpError(400, '明細の金額が大きすぎます');
    const category = str(line.tax_category, 10);
    const tradedAt = str(line.traded_at, 16).trim();
    if (tradedAt && !isValidTradedAt(tradedAt)) {
      throw new HttpError(400, `取引日時が正しくありません: ${tradedAt}`);
    }
    return {
      item_id: line.item_id == null ? null : int(line.item_id),
      traded_at: tradedAt,
      name: str(line.name, MAX_ITEM_NAME),
      quantity_milli: quantityMilli,
      unit: str(line.unit, MAX_ITEM_UNIT),
      unit_price: unitPrice,
      tax_rate: TAX_RATES.includes(taxRate) ? taxRate : 10,
      // 税区分は0%のときだけ意味を持つ。課税行（8/10%）は空に揃える。
      tax_category: taxRate === 0 && isTaxCategory(category) ? category : '',
    };
  });
}

export function normalizeInvoice(raw: unknown): InvoiceInput {
  const source = (raw ?? {}) as Record<string, unknown>;
  const issueDate = isoDate(source.issue_date, todayISO());
  const dueDate = isoDate(source.due_date, monthEnd(issueDate, 1));
  // 支払期限が発行日より前だと、帳票の意味が壊れる（issue #79）。
  if (dueDate < issueDate) throw new HttpError(400, '支払期限は発行日以降にしてください');
  return {
    number: str(source.number, 40).trim(),
    issue_date: issueDate,
    due_date: dueDate,
    status: source.status === 'issued' ? 'issued' : 'draft',
    customer: normalizeCustomer(source.customer),
    note: str(source.note, 5000),
    lines: normalizeLines(source.lines),
  };
}
