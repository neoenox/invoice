#!/usr/bin/env node
/**
 * パスワード再設定と、孤児データの検出（issue #10）。
 *
 * `users` の行を消して初回登録をやり直すと、再登録で id が変わり、
 * 既存の請求書・顧客・設定（`owner_id`）が見えなくなる。このスクリプトは
 * users を消さずに `password_hash` だけを差し替える。
 *
 * 使い方:
 *   PASSWORD_PEPPER=... npm run password:reset -- user@example.com
 *   PASSWORD_PEPPER=... npm run password:reset -- user@example.com --local
 *   PASSWORD_PEPPER=... npm run password:reset -- user@example.com --password '新しいパスワード' --print-sql
 *   npm run password:reset -- --orphans --print-sql
 *
 * `PASSWORD_PEPPER` はシェルの環境変数、無ければ `.dev.vars` から読む。
 * 本番の値はダッシュボードの Secret にあるので、手元のシェルには出さずに
 * `--print-sql` で SQL だけ作ってダッシュボードから実行してもよい。
 */
import { execFileSync } from 'node:child_process';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ITERATIONS = 100_000;
const ALGORITHM = 'pbkdf2';
const DIGEST = 'sha256';

/** base64url（`+`→`-`、`/`→`_`、末尾の `=` を落とす）。 */
function toBase64Url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hashPassword(pepper, password) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(`${pepper}:${password}`, salt, ITERATIONS, 32, 'sha256');
  return `${ALGORITHM}$${DIGEST}$${ITERATIONS}$${toBase64Url(salt)}$${toBase64Url(hash)}`;
}

function readDevVars() {
  const file = path.resolve(process.cwd(), '.dev.vars');
  if (!fs.existsSync(file)) return {};
  const vars = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    vars[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return vars;
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runSql(sql, scope) {
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  execFileSync(
    npx,
    ['wrangler', 'd1', 'execute', 'invoice', scope === 'local' ? '--local' : '--remote', '--command', sql],
    { stdio: 'inherit' },
  );
}

const ORPHAN_SQL = [
  "SELECT 'invoices' AS table_name, owner_id, COUNT(*) AS rows FROM invoices WHERE owner_id IS NULL OR owner_id NOT IN (SELECT id FROM users) GROUP BY owner_id",
  "UNION ALL SELECT 'customers', owner_id, COUNT(*) FROM customers WHERE owner_id IS NULL OR owner_id NOT IN (SELECT id FROM users) GROUP BY owner_id",
  "UNION ALL SELECT 'items', owner_id, COUNT(*) FROM items WHERE owner_id IS NULL OR owner_id NOT IN (SELECT id FROM users) GROUP BY owner_id",
  "UNION ALL SELECT 'audit_log', owner_id, COUNT(*) FROM audit_log WHERE owner_id IS NULL OR owner_id NOT IN (SELECT id FROM users) GROUP BY owner_id",
].join('\n');

function usage() {
  console.error(
    [
      '使い方: npm run password:reset -- <email> [--password <新しい値>] [--local|--remote] [--print-sql]',
      '        npm run password:reset -- --orphans [--local|--remote] [--print-sql]',
      '',
      '  --local      ローカルの D1（wrangler dev）に適用',
      '  --remote     本番の D1 に適用（既定）',
      '  --print-sql  実行せず SQL だけ表示',
      '  --password   指定しない場合はランダムな16文字を生成',
      '  --orphans    users に紐づかない owner_id を検出',
    ].join('\n'),
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith('--')));
const positional = args.filter((arg) => !arg.startsWith('--'));
const scope = flags.has('--local') ? 'local' : 'remote';
const printOnly = flags.has('--print-sql');

if (flags.has('--orphans')) {
  if (printOnly) {
    console.log(ORPHAN_SQL);
  } else {
    runSql(ORPHAN_SQL, scope);
  }
  process.exit(0);
}

const email = positional[0];
if (!email || !email.includes('@')) usage();

const passwordIndex = args.indexOf('--password');
const provided = passwordIndex >= 0 ? args[passwordIndex + 1] : undefined;
if (passwordIndex >= 0 && !provided) usage();

const vars = readDevVars();
const pepper = process.env.PASSWORD_PEPPER ?? vars.PASSWORD_PEPPER;
if (!pepper) {
  console.error('PASSWORD_PEPPER がありません（環境変数か .dev.vars に設定してください）');
  process.exit(1);
}

const password = provided ?? randomBytes(12).toString('base64url');
if (password.length < 12) {
  console.error('パスワードは12文字以上にしてください');
  process.exit(1);
}

const stored = hashPassword(pepper, password);
// セッションの版も進めて、リセット前に発行した Cookie を失効させる（issue #114）。
const sql = `UPDATE users SET salt = '${ALGORITHM}', password_hash = ${sqlString(stored)}, session_version = session_version + 1 WHERE email = ${sqlString(email.trim().toLowerCase())};`;

if (printOnly) {
  console.log(sql);
} else {
  runSql(sql, scope);
}

if (!provided) {
  console.error('');
  console.error(`新しいパスワード: ${password}`);
  console.error('（この表示は1回だけです。本人に安全な方法で伝えてください）');
}
