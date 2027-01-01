import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { computeTotals, monthEnd, nextInvoiceNumber, todayISO } from '../shared/calc';
import { entriesForOrphans, invoiceIdFromIssuedPdfKey } from '../shared/orphan-pdf';
import type {
  AuditRepairPreview,
  Customer,
  CustomerSnapshot,
  Invoice,
  InvoiceInput,
  InvoiceLine,
  InvoiceSummary,
  Item,
  OrphanPdfEntry,
  Settings,
} from '../shared/types';

/**
 * データはユーザー（owner）ごとに独立している。
 * すべての関数が owner = users.id を取り、他人の行には触れない。
 */

interface InvoiceRow {
  id: number;
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer_json: string;
  note: string;
  created_at: string;
  updated_at: string;
  revision: number;
  issued_at: string | null;
  issued_by: string | null;
  issued_hash: string | null;
  issued_pdf_key: string | null;
  issued_settings_json: string | null;
}

interface LineRow {
  id: number;
  invoice_id: number;
  item_id: number | null;
  traded_at: string | null;
  name: string;
  quantity_milli: number;
  unit: string;
  unit_price: number;
  tax_rate: number;
  tax_category: string | null;
}

export const EMPTY_CUSTOMER: CustomerSnapshot = {
  name: '',
  department: '',
  honorific: '御中',
  postal_code: '',
  address: '',
  email: '',
};

function rows<T>(result: { results?: unknown }): T[] {
  return (result.results ?? []) as T[];
}

const EMPTY_SETTINGS: Settings = {
  company_name: '',
  address: '',
  tel: '',
  email: '',
  registration_no: '',
  bank_info: '',
  default_note: '',
  show_net_amount: 0,
  show_issue_date: 1,
  show_due_date: 1,
  logo_file: null,
  hanko_file: null,
};

export async function getSettings(db: D1Database, owner: number): Promise<Settings> {
  const row = await db.prepare('SELECT * FROM user_settings WHERE user_id = ?').bind(owner).first<Settings>();
  if (!row) return { ...EMPTY_SETTINGS };
  return {
    company_name: row.company_name,
    address: row.address,
    tel: row.tel,
    email: row.email,
    registration_no: row.registration_no,
    bank_info: row.bank_info,
    default_note: row.default_note,
    show_net_amount: row.show_net_amount ?? 0,
    show_issue_date: row.show_issue_date ?? 1,
    show_due_date: row.show_due_date ?? 1,
    logo_file: row.logo_file ?? null,
    hanko_file: row.hanko_file ?? null,
  };
}

/**
 * 設定を更新する。設定の行の作成・更新・監査ログを1つの batch（トランザクション）で確定させる
 * （issue #98）。監査 INSERT が失敗すれば設定も変わらない。監査リースの中で行うので、
 * 並行更新でもハッシュ鎖が分岐しない（issue #42）。
 */
export async function updateSettings(
  db: D1Database,
  owner: number,
  patch: Partial<Settings>,
  actor?: string | null,
): Promise<Settings> {
  return withAuditLease(db, owner, async (db) => {
    const before = await getSettings(db, owner);
    // 監査に残す「変更後」は、下の UPDATE（未指定は COALESCE で据え置き）と同じ結果になるように組む。
    const after: Settings = {
      company_name: patch.company_name ?? before.company_name,
      address: patch.address ?? before.address,
      tel: patch.tel ?? before.tel,
      email: patch.email ?? before.email,
      registration_no: patch.registration_no ?? before.registration_no,
      bank_info: patch.bank_info ?? before.bank_info,
      default_note: patch.default_note ?? before.default_note,
      show_net_amount: patch.show_net_amount ?? before.show_net_amount,
      show_issue_date: patch.show_issue_date ?? before.show_issue_date,
      show_due_date: patch.show_due_date ?? before.show_due_date,
      logo_file: patch.logo_file !== undefined ? patch.logo_file : before.logo_file,
      hanko_file: patch.hanko_file !== undefined ? patch.hanko_file : before.hanko_file,
    };
    // 画像は NULL（削除）を書きたいので、指定時だけ直接更新する。
    const images: D1PreparedStatement[] = [];
    if (patch.logo_file !== undefined) {
      images.push(
        db.prepare('UPDATE user_settings SET logo_file = ? WHERE user_id = ?').bind(patch.logo_file, owner),
      );
    }
    if (patch.hanko_file !== undefined) {
      images.push(
        db.prepare('UPDATE user_settings SET hanko_file = ? WHERE user_id = ?').bind(patch.hanko_file, owner),
      );
    }

    // 振込先・登録番号・社名の変更は、請求書以上に追跡したい（issue #21）。
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO user_settings (user_id) VALUES (?)').bind(owner),
      db
        .prepare(
          `UPDATE user_settings SET
             company_name = COALESCE(?, company_name),
             address = COALESCE(?, address),
             tel = COALESCE(?, tel),
             email = COALESCE(?, email),
             registration_no = COALESCE(?, registration_no),
             bank_info = COALESCE(?, bank_info),
             default_note = COALESCE(?, default_note),
             show_net_amount = COALESCE(?, show_net_amount),
             show_issue_date = COALESCE(?, show_issue_date),
             show_due_date = COALESCE(?, show_due_date)
           WHERE user_id = ?`,
        )
        .bind(
          patch.company_name ?? null,
          patch.address ?? null,
          patch.tel ?? null,
          patch.email ?? null,
          patch.registration_no ?? null,
          patch.bank_info ?? null,
          patch.default_note ?? null,
          patch.show_net_amount ?? null,
          patch.show_issue_date ?? null,
          patch.show_due_date ?? null,
          owner,
        ),
      ...images,
      await auditStatement(db, owner, { entity: 'settings' }, 'update', before, after, actor),
    ]);
    return getSettings(db, owner);
  });
}

export async function listCustomers(db: D1Database, owner: number, includeArchived: boolean): Promise<Customer[]> {
  const sql = includeArchived
    ? 'SELECT * FROM customers WHERE owner_id = ? ORDER BY name'
    : 'SELECT * FROM customers WHERE owner_id = ? AND is_archived = 0 ORDER BY name';
  return rows<Customer>(await db.prepare(sql).bind(owner).all());
}

/**
 * 顧客を作る。INSERT と監査ログを1つの batch で確定させる（issue #98）。
 * 顧客 id は INSERT の後でしか分からないので、監査の entity_id は SQL の `MAX(id)` で埋め、
 * ハッシュ入力は `hash_input` に残す（請求書と同じ方式）。
 */
export async function createCustomer(
  db: D1Database,
  owner: number,
  input: CustomerSnapshot,
  actor?: string | null,
): Promise<Customer> {
  return withAuditLease(db, owner, async (db) => {
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO customers (owner_id, name, department, honorific, postal_code, address, email, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          owner,
          input.name,
          input.department,
          input.honorific,
          input.postal_code,
          input.address,
          input.email,
          new Date().toISOString(),
        ),
      await auditStatement(
        db,
        owner,
        { entity: 'customer', entityId: null },
        'create',
        undefined,
        input,
        actor,
        undefined,
        { entityIdSql: { sql: 'SELECT MAX(id) FROM customers WHERE owner_id = ?', params: [owner] } },
      ),
    ]);
    const id = Number(results[0]?.meta.last_row_id);
    await stampLatestAuditRowWithId(db, owner, id, id, 'create', Number(results[1]?.meta.last_row_id) || undefined);
    return (await db.prepare('SELECT * FROM customers WHERE id = ? AND owner_id = ?').bind(id, owner).first<Customer>())!;
  });
}

/**
 * 顧客を更新する。UPDATE と監査ログを1つの batch で確定させる（issue #98）。
 * 無い顧客は null（何も書かない）。
 */
export async function updateCustomer(
  db: D1Database,
  owner: number,
  id: number,
  patch: Partial<Customer>,
  actor?: string | null,
): Promise<Customer | null> {
  return withAuditLease(db, owner, async (db) => {
    const before = await db
      .prepare('SELECT * FROM customers WHERE id = ? AND owner_id = ?')
      .bind(id, owner)
      .first<Customer>();
    if (!before) return null;
    // 監査に残す「変更後」は、下の UPDATE（未指定は COALESCE で据え置き）と同じ結果になるように組む。
    const after: Customer = {
      ...before,
      name: patch.name ?? before.name,
      department: patch.department ?? before.department,
      honorific: patch.honorific ?? before.honorific,
      postal_code: patch.postal_code ?? before.postal_code,
      address: patch.address ?? before.address,
      email: patch.email ?? before.email,
      is_archived: patch.is_archived ?? before.is_archived,
    };
    await db.batch([
      db
        .prepare(
          `UPDATE customers SET
             name = COALESCE(?, name),
             department = COALESCE(?, department),
             honorific = COALESCE(?, honorific),
             postal_code = COALESCE(?, postal_code),
             address = COALESCE(?, address),
             email = COALESCE(?, email),
             is_archived = COALESCE(?, is_archived)
           WHERE id = ? AND owner_id = ?`,
        )
        .bind(
          patch.name ?? null,
          patch.department ?? null,
          patch.honorific ?? null,
          patch.postal_code ?? null,
          patch.address ?? null,
          patch.email ?? null,
          patch.is_archived ?? null,
          id,
          owner,
        ),
      await auditStatement(db, owner, { entity: 'customer', entityId: id }, 'update', before, after, actor),
    ]);
    return (await db.prepare('SELECT * FROM customers WHERE id = ? AND owner_id = ?').bind(id, owner).first<Customer>()) ?? null;
  });
}

export async function listItems(db: D1Database, owner: number, includeArchived: boolean): Promise<Item[]> {
  const sql = includeArchived
    ? 'SELECT * FROM items WHERE owner_id = ? ORDER BY is_archived, name'
    : 'SELECT * FROM items WHERE owner_id = ? AND is_archived = 0 ORDER BY name';
  return rows<Item>(await db.prepare(sql).bind(owner).all());
}

/**
 * 品目を作る。INSERT と監査ログを1つの batch で確定させる（issue #98）。
 * 品目 id は INSERT の後でしか分からないので、監査の entity_id は SQL の `MAX(id)` で埋める。
 */
export async function createItem(
  db: D1Database,
  owner: number,
  input: Omit<Item, 'id' | 'is_archived' | 'created_at'>,
  actor?: string | null,
): Promise<Item> {
  return withAuditLease(db, owner, async (db) => {
    const results = await db.batch([
      db
        .prepare(
          'INSERT INTO items (owner_id, name, unit, unit_price, tax_rate, tax_category, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          owner,
          input.name,
          input.unit,
          input.unit_price,
          input.tax_rate,
          input.tax_category,
          new Date().toISOString(),
        ),
      await auditStatement(
        db,
        owner,
        { entity: 'item', entityId: null },
        'create',
        undefined,
        input,
        actor,
        undefined,
        { entityIdSql: { sql: 'SELECT MAX(id) FROM items WHERE owner_id = ?', params: [owner] } },
      ),
    ]);
    const id = Number(results[0]?.meta.last_row_id);
    await stampLatestAuditRowWithId(db, owner, id, id, 'create', Number(results[1]?.meta.last_row_id) || undefined);
    return (await db.prepare('SELECT * FROM items WHERE id = ? AND owner_id = ?').bind(id, owner).first<Item>())!;
  });
}

/**
 * 品目を更新する。UPDATE と監査ログを1つの batch で確定させる（issue #98）。
 * 無い品目は null（何も書かない）。
 */
export async function updateItem(
  db: D1Database,
  owner: number,
  id: number,
  patch: Partial<Item>,
  actor?: string | null,
): Promise<Item | null> {
  return withAuditLease(db, owner, async (db) => {
    const before = await db.prepare('SELECT * FROM items WHERE id = ? AND owner_id = ?').bind(id, owner).first<Item>();
    if (!before) return null;
    // 税率は「未指定なら現状維持」。下の CASE と同じ判定で「変更後」を組む。
    const taxRate = patch.tax_rate ?? before.tax_rate;
    const after: Item = {
      ...before,
      name: patch.name ?? before.name,
      unit: patch.unit ?? before.unit,
      unit_price: patch.unit_price ?? before.unit_price,
      tax_rate: taxRate,
      tax_category: taxRate !== 0 ? '' : patch.tax_category ?? before.tax_category,
      is_archived: patch.is_archived ?? before.is_archived,
    };
    await db.batch([
      db
        .prepare(
          `UPDATE items SET
             name = COALESCE(?, name),
             unit = COALESCE(?, unit),
             unit_price = COALESCE(?, unit_price),
             tax_rate = COALESCE(?, tax_rate),
             tax_category = CASE WHEN COALESCE(?, tax_rate) = 0 THEN COALESCE(?, tax_category) ELSE '' END,
             is_archived = COALESCE(?, is_archived)
           WHERE id = ? AND owner_id = ?`,
        )
        .bind(
          patch.name ?? null,
          patch.unit ?? null,
          patch.unit_price ?? null,
          patch.tax_rate ?? null,
          patch.tax_rate ?? null,
          patch.tax_category ?? null,
          patch.is_archived ?? null,
          id,
          owner,
        ),
      await auditStatement(db, owner, { entity: 'item', entityId: id }, 'update', before, after, actor),
    ]);
    return (await db.prepare('SELECT * FROM items WHERE id = ? AND owner_id = ?').bind(id, owner).first<Item>()) ?? null;
  });
}

function toLine(row: LineRow): InvoiceLine {
  return {
    id: row.id,
    item_id: row.item_id,
    traded_at: row.traded_at ?? '',
    name: row.name,
    quantity_milli: row.quantity_milli,
    unit: row.unit,
    unit_price: row.unit_price,
    tax_rate: row.tax_rate,
    tax_category: row.tax_category ?? '',
  };
}

function parseIssuedSettings(raw: string | null | undefined): Settings | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Settings> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return { ...EMPTY_SETTINGS, ...parsed };
  } catch {
    return null;
  }
}

function toInvoice(row: InvoiceRow, lines: InvoiceLine[]): Invoice {
  return {
    id: row.id,
    number: row.number,
    issue_date: row.issue_date,
    due_date: row.due_date,
    status: row.status,
    customer: JSON.parse(row.customer_json) as CustomerSnapshot,
    note: row.note,
    lines,
    created_at: row.created_at,
    updated_at: row.updated_at,
    totals: computeTotals(lines),
    revision: row.revision ?? 1,
    issued_at: row.issued_at ?? null,
    issued_by: row.issued_by ?? null,
    issued_hash: row.issued_hash ?? null,
    issued_pdf_key: row.issued_pdf_key ?? null,
    issued_settings: parseIssuedSettings(row.issued_settings_json),
  };
}

export async function getInvoice(db: D1Database, owner: number, id: number): Promise<Invoice | null> {
  const row = await db
    .prepare('SELECT * FROM invoices WHERE id = ? AND owner_id = ?')
    .bind(id, owner)
    .first<InvoiceRow>();
  if (!row) return null;
  const lines = rows<LineRow>(
    await db.prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position, id').bind(id).all(),
  );
  return toInvoice(row, lines.map(toLine));
}

async function existingNumbers(db: D1Database, owner: number): Promise<string[]> {
  return rows<{ number: string }>(
    await db.prepare('SELECT number FROM invoices WHERE owner_id = ?').bind(owner).all(),
  ).map((row) => row.number);
}

/**
 * `EXISTS (...)` の中身。同じ batch の先頭の更新が実際に効いたときだけ、後続の文を効かせる。
 * batch は原子なので、条件が偽なら他の文も no-op になり、DB は変わらない。
 */
interface Guard {
  /** `SELECT 1 FROM ...` の形。値は bind で渡す。 */
  sql: string;
  params: (string | number)[];
}

/**
 * 先頭の UPDATE が効いたかを表す条件。WHERE と同じ組に、その書き込みだけが入れる
 * `updated_at` を加える。revision だけだと、別の保存がちょうど expected + 1 まで進めたときに
 * 「自分の更新が効いた」と誤認し、明細を消してしまう。
 */
function updateGuard(id: number, owner: number, revision: number, updatedAt: string): Guard {
  return {
    sql: 'SELECT 1 FROM invoices WHERE id = ? AND owner_id = ? AND revision = ? AND updated_at = ?',
    params: [id, owner, revision, updatedAt],
  };
}

/** 更新が1行でも効いたか（条件付き UPDATE の結果判定）。 */
function applied(result: D1Result | undefined): boolean {
  return (result?.meta.changes ?? 0) > 0;
}

function insertLines(db: D1Database, invoiceId: number, lines: InvoiceLine[], guard?: Guard) {
  const statement = db.prepare(
    `INSERT INTO invoice_lines (invoice_id, position, item_id, traded_at, name, quantity_milli, unit, unit_price, tax_rate, tax_category)
     ${guard ? `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${guard.sql})` : 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'}`,
  );
  return lines.map((line, index) =>
    statement.bind(
      invoiceId,
      index,
      line.item_id,
      line.traded_at ?? '',
      line.name,
      line.quantity_milli,
      line.unit,
      line.unit_price,
      line.tax_rate,
      line.tax_category ?? '',
      ...(guard?.params ?? []),
    ),
  );
}

/**
 * 明細を、同じ batch で直前に INSERT した請求書にまとめて入れる（issue #68）。
 *
 * 請求書の id は INSERT の後でしか分からないので、`insertLines` の id 引数を
 * 「同じ owner の最新の請求書」を引く SQL 式に置き換えた版。監査リースで所有者ごとの
 * 同時実行は直列化されているので、最新 = この batch で入れた請求書になる。
 */
function insertLinesForLatest(db: D1Database, owner: number, lines: InvoiceLine[]) {
  const statement = db.prepare(
    `INSERT INTO invoice_lines (invoice_id, position, item_id, traded_at, name, quantity_milli, unit, unit_price, tax_rate, tax_category)
     SELECT (SELECT MAX(id) FROM invoices WHERE owner_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?`,
  );
  return lines.map((line, index) =>
    statement.bind(
      owner,
      index,
      line.item_id,
      line.traded_at ?? '',
      line.name,
      line.quantity_milli,
      line.unit,
      line.unit_price,
      line.tax_rate,
      line.tax_category ?? '',
    ),
  );
}

/** 監査ログの対象。請求書以外の変更は entity / entityId で表す（issue #21）。 */
export type AuditEntity = 'invoice' | 'customer' | 'item' | 'settings' | 'user';

export interface AuditTarget {
  entity: AuditEntity;
  entityId?: number | null;
  invoiceId?: number | null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** `auditStatement` の追加オプション。 */
interface AuditStatementOptions {
  /**
   * entity_id / invoice_id を INSERT 時に SQL 式で埋める（issue #68）。
   * 請求書の作成・複製は請求書 INSERT と監査 INSERT を1つの batch で確定させるため、
   * 監査を組み立てる時点では請求書の id が分からない。このときは id を含まない入力を
   * `hash_input` に保存する。INSERT 直後（同じ監査リース内）に実際の id を含む入力へ
   * スタンプし直す（`stampLatestAuditRowWithId`）ことで、検証では保存された
   * `hash_input` が実際の entity_id / invoice_id を含むことまで確認できる（VULN-02）。
   */
  entityIdSql?: { sql: string; params: unknown[] };
}

/**
 * 監査ハッシュの入力を組む。`withIds` が真なら実際の entity_id / invoice_id を入れ、
 * 偽なら空にする（id が INSERT の後でしか分からない行用）。
 */
function buildHashInput(
  prevHash: string,
  owner: number,
  entity: string,
  entityId: number | null | undefined,
  invoiceId: number | null | undefined,
  action: string,
  beforeJson: string | null,
  afterJson: string | null,
  at: string,
  actor: string | null | undefined,
  withIds: boolean,
): string {
  return [
    prevHash,
    owner,
    entity,
    withIds ? (entityId ?? '') : '',
    withIds ? (invoiceId ?? '') : '',
    action,
    beforeJson ?? '',
    afterJson ?? '',
    at,
    actor ?? '',
  ].join('\u001f');
}

/**
 * 監査ログ1行分の INSERT。請求書を削除しても履歴は残す。
 *
 * 行ごとに `hash = sha256(prev_hash + 内容)` を持たせ、同じユーザーの前の行と鎖でつなぐ。
 * 途中の行を書き換えると以降のハッシュが合わなくなる（`verifyAuditChain`）。
 * 並行保存では同じ prev_hash を読むことがあるため、`(owner_id, prev_hash)` の UNIQUE で
 * 監査リース（`withAuditLease`）で直列化する（issue #42）。
 *
 * `guard` を渡すと、条件が真のときだけ INSERT する（同じ batch の更新が効いたかに連動させる）。
 * `options.entityIdSql` を渡すと entity_id / invoice_id を SQL 式で埋める（issue #68）。
 */
async function auditStatement(
  db: D1Database,
  owner: number,
  target: AuditTarget,
  action: string,
  before: unknown,
  after: unknown,
  actor?: string | null,
  guard?: Guard,
  options?: AuditStatementOptions,
) {
  const at = new Date().toISOString();
  const beforeJson = before === undefined ? null : JSON.stringify(before);
  const afterJson = after === undefined ? null : JSON.stringify(after);
  const last = await db
    .prepare('SELECT hash FROM audit_log WHERE owner_id = ? ORDER BY id DESC LIMIT 1')
    .bind(owner)
    .first<{ hash: string }>();
  const prevHash = last?.hash ?? '';
  const hashInput = buildHashInput(
    prevHash,
    owner,
    target.entity,
    target.entityId,
    target.invoiceId,
    action,
    beforeJson,
    afterJson,
    at,
    actor,
    !options?.entityIdSql,
  );
  const hash = await sha256Hex(hashInput);
  // id を INSERT 時に埋める行は、まず id なし入力で INSERT し、呼び出し元が id 確定後に
  // `stampLatestAuditRowWithId` で id 込み入力へスタンプし直す（VULN-02）。
  const storedInput = options?.entityIdSql ? hashInput : null;
  const columns =
    'owner_id, entity, entity_id, invoice_id, action, before_json, after_json, at, actor, prev_hash, hash, hash_input';
  const where = guard ? ` WHERE EXISTS (${guard.sql})` : '';

  if (options?.entityIdSql) {
    const { sql, params } = options.entityIdSql;
    return db
      .prepare(`INSERT INTO audit_log (${columns}) SELECT ?, ?, (${sql}), (${sql}), ?, ?, ?, ?, ?, ?, ?, ?${where}`)
      .bind(
        owner,
        target.entity,
        ...params,
        ...params,
        action,
        beforeJson,
        afterJson,
        at,
        actor ?? null,
        prevHash,
        hash,
        storedInput,
        ...(guard?.params ?? []),
      );
  }

  // `hash_input` は id を後から埋める行だけ保存する。それ以外の行は列から同じ入力を組み直せるので NULL。
  return db
    .prepare(
      `INSERT INTO audit_log (${columns})
       ${guard ? `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${where}` : 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'}`,
    )
    .bind(
      owner,
      target.entity,
      target.entityId ?? null,
      target.invoiceId ?? null,
      action,
      beforeJson,
      afterJson,
      at,
      actor ?? null,
      prevHash,
      hash,
      null,
      ...(guard?.params ?? []),
    );
}

/**
 * id を INSERT 時に埋めた監査行を、実際の id を含む入力でハッシュし直す（VULN-02）。
 *
 * batch の中で決まる id をハッシュ入力に含めるため、INSERT 直後（同じ監査リース内で
 * 続きの操作より前）に読み直し、対象を「この batch で入れた行」に限定して更新する。
 * 対象の特定は `entity_id = ? AND invoice_id = ? AND action = ? AND prev_hash = ?` で行う。
 * リース内は直列化されているため最新行がこの batch の行だが、id と操作名まで合わせることで
 * 別リクエストの行を誤って更新しない。
 *
 * この時点では実体と監査行は保存済みで、戻せない。失敗を投げると保存済みの操作まで
 * 失敗に見えるため、ここで捕まえる。短い間隔で数回だけ再試行する（一時的な失敗を吸収する）。
 * 再試行でも失敗したらログに残す。残った行は旧形式として検出され、行番号つきで状態欄に出る。
 * その行は管理画面の修復でも直せる。
 *
 * 再試行は同じ監査リースの中で行う。リースを離れると次の操作が鎖を伸ばし、この行を
 * スタンプすると後続の prev_hash と食い違うため、リース内でのみやり直す。
 */
const STAMP_RETRY_ATTEMPTS = 3;
const STAMP_RETRY_WAIT_MS = 50;

async function stampLatestAuditRowWithId(
  db: D1Database,
  owner: number,
  entityId: number | null,
  invoiceId: number | null,
  action: string,
  auditRowId?: number,
): Promise<void> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= STAMP_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await stampLatestAuditRowWithIdUnsafe(db, owner, entityId, invoiceId, action, auditRowId);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < STAMP_RETRY_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, STAMP_RETRY_WAIT_MS));
      }
    }
  }
  console.error(`監査行をID込み形式に直せませんでした（行 ${auditRowId ?? '不明'} owner=${owner} entity_id=${entityId} action=${action}）。再試行でも失敗した行として状態欄に出ます。`, lastError);
}

async function stampLatestAuditRowWithIdUnsafe(
  db: D1Database,
  owner: number,
  entityId: number | null,
  invoiceId: number | null,
  action: string,
  auditRowId?: number,
): Promise<void> {
  const row = await db
    .prepare(
      'SELECT id, entity, entity_id, invoice_id, action, before_json, after_json, at, actor, prev_hash, hash, hash_input FROM audit_log'
      + (auditRowId != null
        ? ' WHERE id = ? AND owner_id = ? AND entity_id = ? AND invoice_id = ? AND action = ? AND hash_input IS NOT NULL'
        : ' WHERE owner_id = ? AND entity_id = ? AND invoice_id = ? AND action = ? AND hash_input IS NOT NULL ORDER BY id DESC LIMIT 1'),
    )
    .bind(...(auditRowId != null ? [auditRowId, owner, entityId, invoiceId, action] : [owner, entityId, invoiceId, action]))
    .first<{
      id: number; entity: string; entity_id: number | null; invoice_id: number | null;
      action: string; before_json: string | null; after_json: string | null;
      at: string; actor: string | null; prev_hash: string; hash: string; hash_input: string | null;
    }>();
  if (!row) throw new Error('監査行のスタンプ対象が見つかりませんでした');
  const withIds = buildHashInput(
    row.prev_hash, owner, row.entity, entityId, invoiceId, row.action,
    row.before_json, row.after_json, row.at, row.actor, true,
  );
  const hash = await sha256Hex(withIds);
  const updated = await db
    .prepare(
      'UPDATE audit_log SET hash = ?, hash_input = ? WHERE id = ? AND owner_id = ? AND entity_id = ? AND invoice_id = ? AND action = ? AND prev_hash = ?',
    )
    .bind(hash, withIds, row.id, owner, entityId, invoiceId, action, row.prev_hash)
    .run();
  if ((updated.meta.changes ?? 0) === 0) throw new Error('監査行のスタンプに失敗しました');
}

/** 監査リースの保持時間と待ち方。 */
const AUDIT_LEASE_MS = 10_000;
const AUDIT_LEASE_ATTEMPTS = 40;
const AUDIT_LEASE_WAIT_MS = 25;

/** 監査リースが取れなかったとき（HTTP では 409）。 */
export class AuditLeaseBusyError extends Error {
  constructor() {
    super('他の更新と重なりました。少し待ってからもう一度お試しください。');
    this.name = 'AuditLeaseBusyError';
  }
}

/** リースの期限が切れて別の操作に取られたとき（HTTP では 409）。 */
export class AuditLeaseLostError extends AuditLeaseBusyError {
  constructor() {
    super();
    this.name = 'AuditLeaseLostError';
  }
}

/** リースの所有権を確かめるために、操作へ渡すもの。 */
export interface AuditLease {
  /** 自分のリースがまだ有効かを確かめ、期限を延ばす。取られていたら例外を投げる。 */
  assertActive: () => Promise<void>;
}

const RAW_STATEMENT = Symbol('rawD1Statement');

function unwrapStatement(statement: D1PreparedStatement): D1PreparedStatement {
  const raw = (statement as unknown as { [RAW_STATEMENT]?: D1PreparedStatement })[RAW_STATEMENT];
  return raw ?? statement;
}

/**
 * 監査ログを書く操作を所有者単位で直列化する（issue #42）。
 *
 * 既存の `pdf_leases` と同じく、D1 の書き込み直列化 + `INSERT OR IGNORE` で
 * 1人だけがリースを取れる。リースの中で「最新ハッシュを読む → 計算 → INSERT」を
 * 行うので、並行保存でも鎖が分岐しない。プロセスが落ちたリースは TTL で回収する。
 *
 * データ変更と監査 INSERT を1つの batch で確定させたい呼び出し側（issue #98 / #97）も
 * この中で `db.batch` を組める（`worker/users.ts` の `purgeUser` も使う）。
 *
 * 操作が TTL を超えて長引くと、別の操作が期限切れのリースを回収して取れる。
 * その後に古い操作が書き込まないよう、操作へ渡す `db` は書き込みの直前に
 * 自分のトークンで期限を更新し、更新できなければ `AuditLeaseLostError` で止まる。
 * KV など DB 以外を書き換える処理は、`lease.assertActive()` を呼んでから行う。
 */
export async function withAuditLease<T>(
  db: D1Database,
  owner: number,
  operation: (db: D1Database, lease: AuditLease) => Promise<T>,
): Promise<T> {
  const token = crypto.randomUUID();
  let acquired = false;
  for (let attempt = 0; attempt < AUDIT_LEASE_ATTEMPTS && !acquired; attempt += 1) {
    const result = await db
      .prepare('INSERT OR IGNORE INTO audit_lease (owner_id, token, expires_at) VALUES (?, ?, ?)')
      .bind(owner, token, Date.now() + AUDIT_LEASE_MS)
      .run();
    if ((result.meta.changes ?? 0) > 0) {
      acquired = true;
      break;
    }
    // 期限切れのリースは回収して再試行する。
    await db
      .prepare('DELETE FROM audit_lease WHERE owner_id = ? AND expires_at < ?')
      .bind(owner, Date.now())
      .run();
    await new Promise((resolve) => setTimeout(resolve, AUDIT_LEASE_WAIT_MS));
  }
  if (!acquired) throw new AuditLeaseBusyError();

  let lost = false;
  const lease: AuditLease = {
    assertActive: async () => {
      if (lost) throw new AuditLeaseLostError();
      const renewed = await db
        .prepare('UPDATE audit_lease SET expires_at = ? WHERE owner_id = ? AND token = ?')
        .bind(Date.now() + AUDIT_LEASE_MS, owner, token)
        .run();
      if ((renewed.meta.changes ?? 0) === 0) {
        lost = true;
        throw new AuditLeaseLostError();
      }
    },
  };
  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      [RAW_STATEMENT]: statement,
      bind: (...values: unknown[]) =>
        wrapStatement((statement.bind as (...args: unknown[]) => D1PreparedStatement)(...values)),
      first: (...args: unknown[]) =>
        (statement.first as (...args: unknown[]) => Promise<unknown>)(...args),
      all: (...args: unknown[]) =>
        (statement.all as (...args: unknown[]) => Promise<unknown>)(...args),
      raw: (...args: unknown[]) =>
        (statement.raw as (...args: unknown[]) => Promise<unknown>)(...args),
      run: async () => {
        await lease.assertActive();
        return statement.run();
      },
    };
    return wrapped as unknown as D1PreparedStatement;
  };
  const leasedDb = {
    prepare: (query: string) => wrapStatement(db.prepare(query)),
    batch: async (statements: D1PreparedStatement[]) => {
      await lease.assertActive();
      return db.batch(statements.map(unwrapStatement));
    },
    exec: async (query: string) => {
      await lease.assertActive();
      return db.exec(query);
    },
    dump: () => db.dump(),
  } as unknown as D1Database;

  try {
    return await operation(leasedDb, lease);
  } finally {
    // 自分のリースだけを消す（TTL 切れで別の人が取っていたら消さない）。
    await db
      .prepare('DELETE FROM audit_lease WHERE owner_id = ? AND token = ?')
      .bind(owner, token)
      .run()
      .catch(() => undefined);
  }
}

/** 請求書以外の管理操作（ユーザーの承認・削除など）を記録する。 */
export async function recordAudit(
  db: D1Database,
  owner: number,
  target: AuditTarget,
  action: string,
  before: unknown,
  after: unknown,
  actor?: string | null,
): Promise<void> {
  await withAuditLease(db, owner, async (db) => {
    await (await auditStatement(db, owner, target, action, before, after, actor)).run();
  });
}

/**
 * ユーザー削除の監査ログ1行分（issue #97）。
 *
 * データの DELETE と同じ batch に入れて確定させるため、文だけを返す（batch を組むのは
 * `purgeUser`）。`owner` は操作した管理者で、その人の鎖につなぐ。
 * `actorEmail` は「誰が」の列（issue #21）。削除対象の id はエンティティ側に残る。
 */
export async function userDeletionAuditStatement(
  db: D1Database,
  owner: number,
  target: number,
  payload: unknown,
  actorEmail?: string | null,
): Promise<D1PreparedStatement> {
  return auditStatement(db, owner, { entity: 'user', entityId: target }, 'delete', undefined, payload, actorEmail);
}

export interface AuditRow {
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

/** 監査ログの閲覧（管理者のみ）。新しい順。 */
async function listAuditInternal(
  db: D1Database,
  owner: number,
  options: { limit?: number; entity?: string; query?: string },
  range: { fromId?: number | null; toId?: number | null } | null,
): Promise<AuditRow[]> {
  // 条件は固定の文字列だけを連結する（値はすべて bind で渡す）。
  const sqlParts = [
    'SELECT id, entity, entity_id, invoice_id, action, before_json, after_json, at, actor, hash FROM audit_log WHERE owner_id = ?',
  ];
  const params: (string | number)[] = [owner];
  if (options.entity) {
    sqlParts.push('AND entity = ?');
    params.push(options.entity);
  }
  if (options.query) {
    const pattern = `%${escapeLike(options.query)}%`;
    sqlParts.push(
      "AND (action LIKE ? ESCAPE '\\' OR actor LIKE ? ESCAPE '\\' OR before_json LIKE ? ESCAPE '\\' OR after_json LIKE ? ESCAPE '\\')",
    );
    params.push(pattern, pattern, pattern, pattern);
  }
  if (range) {
    // 修復前書き出し: 全体集合 [fromId, toId] を LIMIT なく取る。範囲なし（壊れた行あり等）は空。
    if (range.fromId == null || range.toId == null || range.toId < range.fromId) return [];
    sqlParts.push('AND id >= ? AND id <= ?');
    params.push(range.fromId, range.toId);
    sqlParts.push('ORDER BY id ASC');
  } else {
    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    sqlParts.push('ORDER BY id DESC LIMIT ?');
    params.push(limit);
  }
  const result = await db.prepare(sqlParts.join(' ')).bind(...params).all<AuditRow>();
  return result.results ?? [];
}

/** 監査ログの閲覧（管理者のみ）。新しい順。 */
export async function listAudit(
  db: D1Database,
  owner: number,
  options: { limit?: number; entity?: string; query?: string } = {},
): Promise<AuditRow[]> {
  return listAuditInternal(db, owner, options, null);
}

/**
 * 修復前の書き出し用に、修復で書き直す行をすべて取る。
 *
 * 最新500行の制限で古い行が抜けると、修復後に元の行と比べられない。そのため、範囲を
 * [fromId, toId] で指定して LIMIT なしで取る。範囲が無い（壊れた行がある等）ときは空を返す。
 * 検索条件（entity/query）は画面の検索欄の書き出しには使わない。修復前は常に全範囲が対象。
 */
export async function listRepairAuditExport(
  db: D1Database,
  owner: number,
  range: { fromId: number | null; toId: number | null },
): Promise<AuditRow[]> {
  return listAuditInternal(db, owner, {}, range);
}

/** ハッシュ鎖の検証結果。旧形式の行は壊れていないが、ID改ざんを検出できない弱さを持つ。 */
export interface AuditVerifyResult {
  brokenId: number | null;
  legacyIds: number[];
  /** スタンプし損ねた行（ID込み入力に直す前の保存形のまま残った旧形式行）。 */
  unstampedIds: number[];
  /** 修復で直す行数と影響範囲。壊れた行があるときは直さない。 */
  repairPreview: AuditRepairPreview;
}

interface AuditChainRow {
  id: number; entity: string; entity_id: number | null; invoice_id: number | null;
  action: string; before_json: string | null; after_json: string | null;
  at: string; actor: string | null; prev_hash: string; hash: string; hash_input: string | null;
}

const AUDIT_CHAIN_SELECT =
  'SELECT id, entity, entity_id, invoice_id, action, before_json, after_json, at, actor, prev_hash, hash, hash_input FROM audit_log WHERE owner_id = ? ORDER BY id';

async function loadAuditChain(db: D1Database, owner: number): Promise<AuditChainRow[]> {
  return (await db.prepare(AUDIT_CHAIN_SELECT).bind(owner).all<AuditChainRow>()).results ?? [];
}

/** 1行分の検算。壊れた行ならその行の id、旧形式なら 'legacy'、問題なければ 'ok'。 */
async function checkAuditRow(
  row: AuditChainRow,
  owner: number,
  previous: string,
): Promise<'ok' | 'legacy' | 'broken'> {
  if (row.prev_hash !== previous) return 'broken';
  const withIds = buildHashInput(previous, owner, row.entity, row.entity_id, row.invoice_id, row.action, row.before_json, row.after_json, row.at, row.actor, true);
  if (row.hash_input == null) return (await sha256Hex(withIds)) === row.hash ? 'ok' : 'broken';
  if (row.hash_input === withIds) return (await sha256Hex(withIds)) === row.hash ? 'ok' : 'broken';
  // 旧形式: スタンプ前の行は id なし入力を保存している。ハッシュが合えば旧形式として通すが、
  // その行の ID だけを書き換えても検出できない。ID を書き換えた行は stored input が列から
  // 組み直した id なし入力と一致しないため、'broken' になる。
  const idless = buildHashInput(previous, owner, row.entity, row.entity_id, row.invoice_id, row.action, row.before_json, row.after_json, row.at, row.actor, false);
  if (row.hash_input !== idless) return 'broken';
  return (await sha256Hex(idless)) === row.hash ? 'legacy' : 'broken';
}

/**
 * ハッシュ鎖を先頭から検算し、壊れと旧形式を分けて返す。壊れた行があれば途中で止める。
 * 旧形式の行は `hash_input` が id なし入力で、実際の entity_id / invoice_id を含まない。
 * そのため、その行の ID だけを書き換えても検出できない（VULN-02 の再監査）。
 */
async function scanAuditChain(
  rows: AuditChainRow[],
  owner: number,
): Promise<{ brokenId: number | null; legacyIds: number[]; unstampedIds: number[]; firstLegacyIndex: number }> {
  let previous = '';
  const legacyIds: number[] = [];
  const unstampedIds: number[] = [];
  let firstLegacyIndex = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    // チェーン導入前の行（hash が空）は検証対象外。最初の非空ハッシュから見る。
    if (row.hash === '') continue;
    const state = await checkAuditRow(row, owner, previous);
    if (state === 'broken') return { brokenId: row.id, legacyIds, unstampedIds, firstLegacyIndex };
    if (state === 'legacy') {
      legacyIds.push(row.id);
      // ID込み入力へ直す前の保存形のままで、再試行でもスタンプできなかった行。
      if (row.hash_input != null) unstampedIds.push(row.id);
      if (firstLegacyIndex < 0) firstLegacyIndex = i;
    }
    previous = row.hash;
  }
  return { brokenId: null, legacyIds, unstampedIds, firstLegacyIndex };
}

export async function verifyAuditChainDetailed(db: D1Database, owner: number): Promise<AuditVerifyResult> {
  const rows = await loadAuditChain(db, owner);
  const scan = await scanAuditChain(rows, owner);
  const base = { brokenId: scan.brokenId, legacyIds: scan.legacyIds, unstampedIds: scan.unstampedIds };
  if (scan.brokenId != null) {
    return { ...base, repairPreview: { brokenId: scan.brokenId, legacyCount: scan.legacyIds.length, affectedCount: 0, fromId: null, toId: null } };
  }
  // 直す範囲は最初の旧形式行から末尾まで（hash が空の行は除く）。
  let affectedCount = 0;
  let fromId: number | null = null;
  let toId: number | null = null;
  for (let i = scan.firstLegacyIndex; i >= 0 && i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.hash === '') continue;
    affectedCount += 1;
    if (fromId === null) fromId = row.id;
    toId = row.id;
  }
  return {
    ...base,
    repairPreview: { brokenId: null, legacyCount: scan.legacyIds.length, affectedCount, fromId, toId },
  };
}

/** ハッシュ鎖を先頭から検算する。壊れている行の id を返す（壊れていなければ null） */
export async function verifyAuditChain(db: D1Database, owner: number): Promise<number | null> {
  return (await verifyAuditChainDetailed(db, owner)).brokenId;
}

/**
 * 旧形式の監査行を、そのままの列内容で新形式へ直す（VULN-02 の残件）。
 *
 * 直す対象は、連鎖の途中で壊れていない範囲の旧形式行だけである。壊れた行があれば直さず、
 * その行の id を返す（壊れた行より後ろは、IDが正しいか分からないため直さない）。
 *
 * 旧形式行のハッシュを変えると、その次の行の `prev_hash` も変わらなければならない。
 * そのため、直す行より後ろの全行について `prev_hash` と `hash` を順に再計算する。
 * `hash_input` がある行は新しい入力で置き換え、`hash_input` が無い行は列から組み直せる
 * ので中身（before/after/at/actorやID）は変えず、`prev_hash` と `hash` だけを更新する。
 *
 * 同じ所有者の監査リースの中で行う。更新は1つの batch で行うため、途中で失敗したら
 * 全部巻き戻り、直った行と直っていない行が混ざることはない。
 *
 * @returns 直した行数と、壊れた行があればその id。
 */
export async function repairLegacyAuditChain(
  db: D1Database,
  owner: number,
): Promise<{ repaired: number; brokenId: number | null }> {
  return withAuditLease(db, owner, async (db) => {
    const rows = await loadAuditChain(db, owner);
    const scan = await scanAuditChain(rows, owner);
    if (scan.brokenId != null) return { repaired: 0, brokenId: scan.brokenId };
    if (scan.firstLegacyIndex < 0) return { repaired: 0, brokenId: null };

    // 旧形式が見つかった行から末尾まで、prev_hash と hash を組み直す。
    // 直前の非空ハッシュまで戻る（hash が空の行は連鎖に含まれないため）。
    let prev = '';
    for (let i = scan.firstLegacyIndex - 1; i >= 0; i -= 1) {
      if (rows[i]!.hash !== '') { prev = rows[i]!.hash; break; }
    }
    // ただし最初の旧形式行より前は壊れていないことが上で確認できている（hash が空の行は飛ばす）。
    // 組み直す範囲だけを一括で更新する。1行ずつでもよいが、行数が少ない管理用操作なのでまとめる。
    let repaired = 0;
    const updates: { id: number; prevHash: string; hash: string; hashInput: string | null }[] = [];
    for (let i = scan.firstLegacyIndex; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.hash === '') continue;
      const withIds = buildHashInput(prev, owner, row.entity, row.entity_id, row.invoice_id, row.action, row.before_json, row.after_json, row.at, row.actor, true);
      const hash = await sha256Hex(withIds);
      updates.push({ id: row.id, prevHash: prev, hash, hashInput: row.hash_input != null ? withIds : null });
      repaired += 1;
      prev = hash;
    }
    // 全行を1つの batch で更新する。途中で失敗したら全部巻き戻るため、直った行と
    // 直っていない行が混ざって連鎖が壊れることはない。次の修復でやり直せる。
    const results = await db.batch(
      updates.map((update) =>
        db
          .prepare('UPDATE audit_log SET prev_hash = ?, hash = ?, hash_input = ? WHERE id = ? AND owner_id = ?')
          .bind(update.prevHash, update.hash, update.hashInput, update.id, owner),
      ),
    );
    if (results.some((result) => (result.meta.changes ?? 0) === 0)) {
      throw new Error('監査行の修復に失敗しました');
    }
    return { repaired, brokenId: null };
  });
}

/** D1/SQLite の UNIQUE 制約違反か（エラー文にテーブル名や制約名が入るので、外へは出さない）。 */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

/** 採番が混み合って、リトライしても空き番号を取れなかったとき（HTTP では 409）。 */
export class InvoiceNumberConflictError extends Error {
  constructor() {
    super('請求書番号の採番が混み合っています。少し待ってからもう一度お試しください。');
    this.name = 'InvoiceNumberConflictError';
  }
}

/**
 * 下書きを1件作る。番号は作成時に採番し、支払期限は翌月末を初期値にする。
 *
 * 請求書・監査ログは1つの batch（トランザクション）で確定させる（issue #68）。
 * 監査 INSERT が失敗すれば請求書も残らない。監査の entity_id は同じ batch で入れる請求書の
 * id なので SQL の `MAX(id)` で埋める（`auditStatement` の `entityIdSql`）。
 */
export async function createInvoice(
  db: D1Database,
  owner: number,
  issueDate = todayISO(),
  actor?: string | null,
): Promise<Invoice> {
  const settings = await getSettings(db, owner);
  const dueDate = monthEnd(issueDate, 1);
  const now = new Date().toISOString();

  return withAuditLease(db, owner, async (db) => {
    // 採番は「既存の最大値 + 1」なので、同時に作ると同じ番号になる。
    // 先に入れた側が勝ち、負けた側は読み直して次の番号でやり直す（issue #11）。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const number = nextInvoiceNumber(await existingNumbers(db, owner), issueDate);
      try {
        const results = await db.batch([
          db
            .prepare(
              `INSERT INTO invoices (owner_id, number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
            )
            .bind(owner, number, issueDate, dueDate, JSON.stringify(EMPTY_CUSTOMER), settings.default_note, now, now),
          await auditStatement(
            db,
            owner,
            { entity: 'invoice', entityId: null, invoiceId: null },
            'create',
            undefined,
            {
              number,
              issue_date: issueDate,
              due_date: dueDate,
              status: 'draft',
              customer: EMPTY_CUSTOMER,
              note: settings.default_note,
              lines: [],
            },
            actor,
            undefined,
            { entityIdSql: { sql: 'SELECT MAX(id) FROM invoices WHERE owner_id = ?', params: [owner] } },
          ),
        ]);
        const id = Number(results[0]?.meta.last_row_id);
        await stampLatestAuditRowWithId(db, owner, id, id, 'create', Number(results[1]?.meta.last_row_id) || undefined);
        return (await getInvoice(db, owner, id))!;
      } catch (error) {
        // 採番の衝突だけやり直す。他の失敗は batch ごと巻き戻るので、請求書も監査も残らない。
        if (!isUniqueViolation(error)) throw error;
      }
    }
    throw new InvoiceNumberConflictError();
  });
}

/**
 * 発行済みの請求書を内容変更して保存しようとしたときのエラー。
 * HTTP への変換（409）は呼び出し側（worker.ts）で行う。
 */
export class InvoiceLockedError extends Error {
  constructor() {
    super('発行済みの請求書は変更できません。訂正する場合は複製してください。');
    this.name = 'InvoiceLockedError';
  }
}

/**
 * 画面が読んだ revision と DB の revision が食い違ったときのエラー（issue #7）。
 * 並行した自動保存で古い内容が新しい内容を上書きするのを防ぐ。
 * HTTP への変換（409）は呼び出し側（worker.ts）で行う。
 */
export class InvoiceConflictError extends Error {
  constructor() {
    super('他の場所で更新されています。画面を再読み込みしてください。');
    this.name = 'InvoiceConflictError';
  }
}

/**
 * 発行済みでも保存してよいか（＝内容が変わっていないか）を判定するための正規化。
 * 明細は順序も比較対象にする。status は発行の判定に含めない（サーバー側で維持する）。
 */
function invoiceContent(input: InvoiceInput): string {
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
      line.traded_at ?? '',
      line.name,
      line.quantity_milli,
      line.unit,
      line.unit_price,
      line.tax_rate,
      line.tax_category ?? '',
    ]),
  ]);
}

/**
 * 請求書を保存する。明細の入れ替えと監査ログを1トランザクション（D1 batch）で行う。
 * 発行済みは内容の変更を拒否する（同一内容の保存は no-op）。status は保存しない。
 *
 * `expectedRevision` を渡すと楽観ロックを行う（issue #7）。読んでから書くまでの間に
 * 他の保存が入る TOCTOU も、UPDATE の `revision = ?` 条件で塞ぐ（issue #41）。
 * 古いクライアント（revision 未送信）は読んだ revision を条件に使う。
 */
export async function saveInvoice(
  db: D1Database,
  owner: number,
  id: number,
  input: InvoiceInput,
  actor?: string | null,
  expectedRevision?: number | null,
): Promise<Invoice> {
  const before = await getInvoice(db, owner, id);
  // revision の判定は発行済みロックより先に行う。
  // 古い画面からの保存は、内容が同じでも「別の更新に追い越された」ことを伝える。
  if (before && expectedRevision != null && (before.revision ?? 1) !== expectedRevision) {
    throw new InvoiceConflictError();
  }
  if (before?.status === 'issued') {
    // PDF 出力直後の自動保存は内容が同じなので通す（409 にしない）。
    if (invoiceContent(before) !== invoiceContent(input)) throw new InvoiceLockedError();
    return before;
  }
  // ここで読んだ revision がこの保存の土台。監査鎖の衝突でやり直すときも読み直さない
  // （読み直すと、別の保存に追い越されていても上書きしてしまう）。
  const expected = expectedRevision ?? before?.revision ?? 1;
  return withAuditLease(db, owner, async (db) => {
    // リースを待つ間に別の保存が revision を進めていたら、ここで止める。
    // 条件付き UPDATE のガードは revision=expected+1 と updated_at=now を見るため、
    // 追い越した保存と同じミリ秒だとガードが一致し、UPDATE が効かないのに明細の
    // 削除と監査 INSERT だけが実行されてしまう。リース内は書き込みが直列なので、
    // ここで現在の版を確かめれば足りる。
    const current = await getInvoice(db, owner, id);
    if (!current || (current.revision ?? 1) !== expected || current.status !== 'draft') {
      throw new InvoiceConflictError();
    }
    const now = new Date().toISOString();
    const guard = updateGuard(id, owner, expected + 1, now);
    // 監査ログには実際に保存された status を残す（input.status は使わない）。
    const audit = await auditStatement(
      db,
      owner,
      { entity: 'invoice', entityId: id, invoiceId: id },
      'update',
      before,
      { ...input, status: before?.status ?? 'draft' },
      actor,
      guard,
    );
    const [updated] = await db.batch([
      db
        .prepare(
          `UPDATE invoices SET number = ?, issue_date = ?, due_date = ?, customer_json = ?, note = ?,
                  updated_at = ?, revision = revision + 1
           WHERE id = ? AND owner_id = ? AND revision = ? AND status = 'draft'`,
        )
        .bind(
          input.number,
          input.issue_date,
          input.due_date,
          JSON.stringify(input.customer),
          input.note,
          now,
          id,
          owner,
          expected,
        ),
      db
        .prepare(
          `DELETE FROM invoice_lines WHERE invoice_id = ?
           AND EXISTS (${guard.sql})`,
        )
        .bind(id, ...guard.params),
      ...insertLines(db, id, input.lines, guard),
      audit,
    ]);
    if (!applied(updated)) throw new InvoiceConflictError();
    return (await getInvoice(db, owner, id))!;
  });
}

/**
 * 発行済みの請求書を複製して下書きを作る（issue #6）。
 *
 * 請求書・明細・監査ログを1つの batch（トランザクション）で確定させる（issue #68）。
 * 明細の invoice_id は同じ batch で入れた請求書を `MAX(id)` で引く（`insertLinesForLatest`）。
 */
export async function duplicateInvoice(
  db: D1Database,
  owner: number,
  id: number,
  actor?: string | null,
): Promise<Invoice | null> {
  const source = await getInvoice(db, owner, id);
  if (!source) return null;
  const issueDate = todayISO();
  const dueDate = monthEnd(issueDate, 1);
  const now = new Date().toISOString();

  return withAuditLease(db, owner, async (db) => {
    // 複製でも採番するので、作成と同じく衝突したら読み直してやり直す。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const number = nextInvoiceNumber(await existingNumbers(db, owner), issueDate);
      try {
        const results = await db.batch([
          db
            .prepare(
              `INSERT INTO invoices (owner_id, number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
            )
            .bind(owner, number, issueDate, dueDate, JSON.stringify(source.customer), source.note, now, now),
          ...insertLinesForLatest(db, owner, source.lines),
          await auditStatement(
            db,
            owner,
            { entity: 'invoice', entityId: null, invoiceId: null },
            'duplicate',
            { from: id },
            {
              number,
              issue_date: issueDate,
              due_date: dueDate,
              status: 'draft',
              customer: source.customer,
              note: source.note,
              lines: source.lines,
            },
            actor,
            undefined,
            { entityIdSql: { sql: 'SELECT MAX(id) FROM invoices WHERE owner_id = ?', params: [owner] } },
          ),
        ]);
        const newId = Number(results[0]?.meta.last_row_id);
        await stampLatestAuditRowWithId(db, owner, newId, newId, 'duplicate', Number(results.at(-1)?.meta.last_row_id) || undefined);
        return (await getInvoice(db, owner, newId))!;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
    throw new InvoiceNumberConflictError();
  });
}

export async function deleteInvoice(
  db: D1Database,
  owner: number,
  id: number,
  actor?: string | null,
): Promise<boolean> {
  return withAuditLease(db, owner, async (db) => {
    const before = await getInvoice(db, owner, id);
    if (!before) return false;
    // 発行済みは証憑なので消さない（訂正は複製。issue #119）。
    // 消していないので削除の監査イベントも残さない。
    if (before.status === 'issued') throw new InvoiceLockedError();
    // 履歴を先に残してから削除する（明細は ON DELETE CASCADE で消える）。
    const audit = await auditStatement(
      db,
      owner,
      { entity: 'invoice', entityId: id, invoiceId: id },
      'delete',
      before,
      undefined,
      actor,
    );
    await db.batch([audit, db.prepare('DELETE FROM invoices WHERE id = ? AND owner_id = ?').bind(id, owner)]);
    return true;
  });
}

export async function setInvoiceStatus(
  db: D1Database,
  owner: number,
  id: number,
  status: string,
  actor?: string | null,
): Promise<void> {
  // 発行は revision を増やさない。PDF 出力直後にクライアントが「発行済み + 同一内容」を
  // 保存しに来る（no-op）ので、ここで増やすとその保存が 409 になってしまう。
  const now = new Date().toISOString();
  await withAuditLease(db, owner, async (db) => {
    const audit = await auditStatement(
      db,
      owner,
      { entity: 'invoice', entityId: id, invoiceId: id },
      `status:${status}`,
      undefined,
      { status },
      actor,
    );
    await db.batch([
      db
        .prepare('UPDATE invoices SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
        .bind(status, now, id, owner),
      audit,
    ]);
  });
}

/** 残った発行済み PDF を検出し、必要なら削除する結果。`entries` は90日ルールの判定つき。 */
export interface OrphanPdfSweepResult {
  /** 検出時に残っていたキーの一覧。 */
  orphans: string[];
  /** 判定つきの一覧。画面は削除できない理由をこれで表示する。 */
  entries: OrphanPdfEntry[];
  /** 列挙自体ができなかった場合のエラー本文。 */
  error?: string;
}

/** キーから請求書の最終発行日時を引く（残った PDF の90日判定用）。無い請求書は null。 */
async function issuedAtByInvoice(db: D1Database, owner: number, keys: string[]): Promise<Map<number, string | null>> {
  const found = new Map<number, string | null>();
  const ids = new Set<number>();
  for (const key of keys) {
    const id = invoiceIdFromIssuedPdfKey(key);
    if (id !== null) ids.add(id);
  }
  for (const id of ids) {
    const row = await db
      .prepare('SELECT issued_at FROM invoices WHERE id = ? AND owner_id = ?')
      .bind(id, owner)
      .first<{ issued_at: string | null }>();
    found.set(id, row?.issued_at ?? null);
  }
  return found;
}

/**
 * KV に残った発行済み PDF（DBの issued_pdf_key に無いもの）を列挙する。
 *
 * PDFの `put` が成功したのに発行確定（`markIssued`）が競合で失敗し、削除も失敗したときに残る。
 * 列挙できなければ何も返さず、`error` を返す（推測で消さない）。
 * プレフィックスは `issued/<owner>/` に限るので、他の所有者のファイルには触れない。
 * 各キーは請求書の最終発行から90日以上経ったものだけ削除できる（スクリプトと同じ条件）。
 */
export async function listOrphanPdfs(
  kv: { list(options?: { prefix?: string; cursor?: string }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }> },
  db: D1Database,
  owner: number,
  now: Date = new Date(),
): Promise<OrphanPdfSweepResult> {
  const prefix = `issued/${owner}/`;
  const names: string[] = [];
  try {
    let cursor: string | undefined;
    do {
      const page = await kv.list({ prefix, cursor });
      names.push(...page.keys.map((key) => key.name));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  } catch (error) {
    return { orphans: [], entries: [], error: error instanceof Error ? error.message : String(error) };
  }
  const rows = await db
    .prepare("SELECT issued_pdf_key FROM invoices WHERE owner_id = ? AND issued_pdf_key IS NOT NULL AND issued_pdf_key != ''")
    .bind(owner)
    .all<{ issued_pdf_key: string }>();
  const known = new Set((rows.results ?? []).map((row) => row.issued_pdf_key));
  const orphans = names.filter((name) => !known.has(name));
  const entries = entriesForOrphans(orphans, await issuedAtByInvoice(db, owner, orphans), now);
  return { orphans, entries };
}

/**
 * 画面が状態欄で見た残った PDF だけを削除する。
 *
 * 渡されたキーのうち、この時点でも DB に無く、最終発行から90日以上経ったものだけを消す。
 * 画面を経由しないリクエストでも90日ルールを守る（スクリプトと同じ条件）。
 *
 * 発行は「KV へ置く → DB に登録する」順序で、その間に孤児削除が割り込むと
 * 正規の PDF を消してしまう（P1-02）。これを防ぐため、判定と削除を監査リースの
 * 中で行う。`markIssued` も同じリースを使うので、判定の後に発行が確定しても、
 * 削除が終わるまで登録されない。
 *
 * - 発行が先: 登録されているので削除対象にならない。
 * - 削除が先: 判定時点では孤児だが、削除が終わるまで発行は登録できないので、
 *   消されたファイルは正規の PDF にはならない。
 */
export async function deleteOrphanPdfs(
  kv: { list(options?: { prefix?: string; cursor?: string }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>; delete(key: string): Promise<unknown> },
  db: D1Database,
  owner: number,
  requested: string[],
  now: Date = new Date(),
): Promise<OrphanPdfSweepResult & { deleted: string[] }> {
  // リースの中で判定と削除を行う。発行（`markIssued`）も同じリースを使うため、
  // 判定の後に登録されても、削除中は登録されない（P1-02）。
  return withAuditLease(db, owner, async (db, lease) => {
    const sweep = await listOrphanPdfs(kv, db, owner, now);
    if (sweep.error) return { orphans: [] as string[], entries: [] as OrphanPdfEntry[], deleted: [] as string[], error: '一覧を取得できませんでした' };
    const allowed = new Set(sweep.entries.filter((entry) => entry.eligible).map((entry) => entry.key));
    const deleted: string[] = [];
    for (const key of requested) {
      if (!allowed.has(key)) continue;
      // 判定の後にリースを奪われていたら、KV を消さずに止まる。
      await lease.assertActive();
      try {
        await kv.delete(key);
        deleted.push(key);
      } catch {
        // 消せなかった分は残す。次回の検出でもう一度分かる。
      }
    }
    const after = await listOrphanPdfs(kv, db, owner, now);
    return { orphans: after.orphans, entries: after.entries, deleted };
  });
}

/** バイト列の SHA-256（16進）。発行した PDF の同一性に使う（issue #12）。 */
export async function hashBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * PDF を発行済みにし、発行時点のスナップショット（ハッシュ・KV のキー・日時・発行者）を残す。
 * PDF の実体は KV に置き、再出力はこれをそのまま返す。
 *
 * `expectedRevision`（描画前に読んだ revision）が DB と食い違えば、描画中に内容が変わった
 * ということなので発行しない（issue #40）。status は条件に付けない（再発行 `reissue=1` も通す）。
 *
 * 再発行では `expectedIssuedHash`（描画前に読んだ issued_hash）も条件にする（issue #116）。
 * これが無いと、同じ revision のまま2つの再発行が両方成功し、返した PDF と DB の
 * `issued_hash` が食い違う。
 *
 * **孤児削除との競合対策（P1-02）**: PDF の実体を置く作業（`store`）も同じ監査
 * リースの中で行う。以前は呼び出し側がリースの外で KV に置いてから登録して
 * いたため、その間に孤児削除が「DB に無い PDF」として正規の PDF を消せた。
 * 置くと登録をリースの1区間に閉じると、削除は発行の前か後かどちらか一方に
 * 直列化され、登録済みの PDF を消すことも、登録直前の PDF を消すこともできない。
 *
 * `store` は省略できる（単体テストや既に置いたファイルの登録用）。渡したときは
 * 登録が失敗したら置いたファイルの後片付けを呼び出し側に任せず、`discard` で
 * 消す。`discard` を渡さなければ、この関数は置いたファイルを残さないことを
 * 保証できないため、登録失敗時は例外として伝える。
 */
export async function markIssued(
  db: D1Database,
  owner: number,
  id: number,
  snapshot: { hash: string; key: string; actor?: string | null; settings?: Settings },
  expectedRevision?: number | null,
  options: {
    requireDraft?: boolean;
    expectedIssuedHash?: string | null;
    /** リースの中で PDF を KV に置く処理。省略時は置かない（登録だけ）。 */
    store?: () => Promise<void>;
    /** 登録に失敗したとき、置いた PDF を消す処理。失敗しても元の例外を投げ直す。 */
    discard?: () => Promise<void>;
  } = {},
): Promise<void> {
  const before = await getInvoice(db, owner, id);
  const expected = expectedRevision ?? before?.revision ?? 1;
  // 描画中に別の保存が入っていたら、リースを取る前に止める。リースの中での競合は
  // 「他の更新と重なりました」と紛らわしくなるため、先に現在の版を確認する。
  // ロックを取る側と競合した場合はリース待ちで 409 になるが、内容は変わらない。
  if (expectedRevision != null && (before == null || before.revision !== expectedRevision)) {
    throw new InvoiceConflictError();
  }
  await withAuditLease(db, owner, async (db, lease) => {
    // PDF の実体を置くのも登録も同じリースの中。この間に孤児削除は割り込めない。
    await lease.assertActive();
    await options.store?.();
    try {
      const at = new Date().toISOString();
      // UPDATE の WHERE と同じ組。更新が効かなければ監査ログも入らない。
      const guard = updateGuard(id, owner, expected, at);
      const audit = await auditStatement(
        db,
        owner,
        { entity: 'invoice', entityId: id, invoiceId: id },
        'issue',
        undefined,
        { hash: snapshot.hash, key: snapshot.key, issued_at: at },
        snapshot.actor,
        guard,
      );
      // 再発行は「描画前に読んだ issued_hash のまま」を条件にする（issue #116）。
      const hashGuard =
        options.expectedIssuedHash === undefined
          ? ''
          : options.expectedIssuedHash === null
            ? ' AND issued_hash IS NULL'
            : ' AND issued_hash = ?';
      const [updated] = await db.batch([
        db
          .prepare(
            `UPDATE invoices SET status = 'issued', issued_at = ?, issued_by = ?, issued_hash = ?, issued_pdf_key = ?, issued_settings_json = COALESCE(?, issued_settings_json), updated_at = ?
             WHERE id = ? AND owner_id = ? AND revision = ?${options.requireDraft === false ? '' : " AND status = 'draft'"}${hashGuard}`,
          )
          .bind(
            at,
            snapshot.actor ?? null,
            snapshot.hash,
            snapshot.key,
            snapshot.settings ? JSON.stringify(snapshot.settings) : null,
            at,
            id,
            owner,
            expected,
            ...(hashGuard.endsWith('?') ? [options.expectedIssuedHash] : []),
          ),
        audit,
      ]);
      if (!applied(updated)) throw new InvoiceConflictError();
    } catch (error) {
      // 登録できなかった PDF は残さない（リースの中で消すので、孤児削除と競合しない）。
      await options.discard?.().catch(() => undefined);
      throw error;
    }
  });
}

interface SummaryRow {
  id: number;
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer_json: string;
  line_id: number | null;
  item_id: number | null;
  line_name: string | null;
  quantity_milli: number | null;
  unit: string | null;
  unit_price: number | null;
  tax_rate: number | null;
  tax_category: string | null;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * 一覧を返す。明細は JOIN で1クエリにまとめる（D1 は1クエリのバインド上限が100件のため、
 * id を IN (...) に並べる方式は使わない）。
 */
/** 一覧の1ページ分。`total` は絞り込み後の総件数（issue #112）。 */
export interface InvoicePage {
  rows: InvoiceSummary[];
  total: number;
  limit: number;
  offset: number;
}

/** 一覧の既定件数と上限（issue #112）。 */
export const INVOICE_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

export async function listInvoices(
  db: D1Database,
  owner: number,
  query: string,
  status: string,
  options: { limit?: number; offset?: number } = {},
): Promise<InvoicePage> {
  const where: string[] = ['i.owner_id = ?'];
  const params: (string | number)[] = [owner];
  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    where.push("(i.number LIKE ? ESCAPE '\\' OR i.customer_json LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (status) {
    where.push('i.status = ?');
    params.push(status);
  }

  const limit = Math.min(Math.max(Math.trunc(options.limit ?? INVOICE_PAGE_SIZE), 1), MAX_PAGE_SIZE);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);

  // WHERE 句は固定のフラグメントだけを連結し、値は params で bind する。
  const whereSql = where.join(' AND ');
  const countSql = `SELECT COUNT(*) AS n FROM invoices i WHERE ${whereSql}`;
  const totalRow = await db.prepare(countSql).bind(...params).first<{ n: number }>();
  const total = totalRow?.n ?? 0;

  // 請求書単位でページを切ってから明細を引く（明細で JOIN したまま LIMIT すると行数がずれる）。
  const pageSql = `SELECT i.id FROM invoices i
         WHERE ${whereSql}
         ORDER BY i.issue_date DESC, i.id DESC
         LIMIT ? OFFSET ?`;
  const page = rows<{ id: number }>(await db.prepare(pageSql).bind(...params, limit, offset).all());
  if (page.length === 0) return { rows: [], total, limit, offset };

  const placeholders = page.map(() => '?').join(',');
  const sql = `SELECT i.id, i.number, i.issue_date, i.due_date, i.status, i.customer_json,
                      l.id AS line_id, l.item_id, l.name AS line_name, l.quantity_milli, l.unit,
                      l.unit_price, l.tax_rate, l.tax_category
               FROM invoices i
               LEFT JOIN invoice_lines l ON l.invoice_id = i.id
               WHERE i.id IN (${placeholders})
               ORDER BY i.issue_date DESC, i.id DESC, l.position, l.id`;

  const joined = rows<SummaryRow>(await db.prepare(sql).bind(...page.map((row) => row.id)).all());

  const order: number[] = [];
  const headers = new Map<number, SummaryRow>();
  const linesByInvoice = new Map<number, InvoiceLine[]>();
  for (const row of joined) {
    if (!headers.has(row.id)) {
      headers.set(row.id, row);
      order.push(row.id);
      linesByInvoice.set(row.id, []);
    }
    if (row.line_id !== null) {
      linesByInvoice.get(row.id)!.push({
        id: row.line_id,
        item_id: row.item_id,
        name: row.line_name ?? '',
        quantity_milli: row.quantity_milli ?? 0,
        unit: row.unit ?? '',
        unit_price: row.unit_price ?? 0,
        tax_rate: row.tax_rate ?? 0,
        tax_category: row.tax_category ?? '',
      });
    }
  }

  const summaries = order.map((id) => {
    const row = headers.get(id)!;
    const lines = linesByInvoice.get(id) ?? [];
    let customerName = '';
    try {
      customerName = (JSON.parse(row.customer_json) as CustomerSnapshot).name;
    } catch {
      customerName = '';
    }
    return {
      id: row.id,
      number: row.number,
      issue_date: row.issue_date,
      due_date: row.due_date,
      status: row.status,
      customer_name: customerName,
      total: computeTotals(lines).total,
    };
  });
  return { rows: summaries, total, limit, offset };
}

export interface ExportRow {
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer_name: string;
  item_name: string;
  quantity_milli: number;
  unit: string;
  unit_price: number;
  amount: number;
  tax_rate: number;
  tax_category: string;
}

/**
 * Excel（CSV）出力用に、明細1行＝1レコードで返す。
 * フィルタ（検索語・状態）は一覧画面と同じ条件を使う。
 */
export async function exportRows(
  db: D1Database,
  owner: number,
  query: string,
  status: string,
): Promise<ExportRow[]> {
  const where: string[] = ['i.owner_id = ?'];
  const params: (string | number)[] = [owner];
  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    where.push("(i.number LIKE ? ESCAPE '\\' OR i.customer_json LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (status) {
    where.push('i.status = ?');
    params.push(status);
  }

  const sql = `SELECT i.number, i.issue_date, i.due_date, i.status, i.customer_json,
                      l.name AS line_name, l.quantity_milli, l.unit, l.unit_price, l.tax_rate, l.tax_category
               FROM invoices i
               LEFT JOIN invoice_lines l ON l.invoice_id = i.id
               WHERE ${where.join(' AND ')}
               ORDER BY i.issue_date DESC, i.id DESC, l.position, l.id`;

  const joined = rows<{
    number: string;
    issue_date: string;
    due_date: string;
    status: string;
    customer_json: string;
    line_name: string | null;
    quantity_milli: number | null;
    unit: string | null;
    unit_price: number | null;
    tax_rate: number | null;
    tax_category: string | null;
  }>(await db.prepare(sql).bind(...params).all());

  return joined.map((row) => {
    let customerName = '';
    try {
      customerName = (JSON.parse(row.customer_json) as CustomerSnapshot).name;
    } catch {
      customerName = '';
    }
    const quantityMilli = row.quantity_milli ?? 0;
    const unitPrice = row.unit_price ?? 0;
    return {
      number: row.number,
      issue_date: row.issue_date,
      due_date: row.due_date,
      status: row.status,
      customer_name: customerName,
      item_name: row.line_name ?? '',
      quantity_milli: quantityMilli,
      unit: row.unit ?? '',
      unit_price: unitPrice,
      amount: Math.floor((quantityMilli * unitPrice) / 1000),
      tax_rate: row.tax_rate ?? 0,
      tax_category: row.tax_category ?? '',
    };
  });
}
