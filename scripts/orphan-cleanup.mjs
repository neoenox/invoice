#!/usr/bin/env node
/**
 * 孤児 PDF キーの回収（issue #155）。既定は dry-run（何も消さない）。
 *
 *   node scripts/orphan-cleanup.mjs [--local] [--report <リポジトリの外のパス>]
 *   node scripts/orphan-cleanup.mjs --execute   # 実行直前に再検証し、EXECUTE 入力でのみ削除
 *   削除対象は最終発行から --min-age-days（既定90）日以上経過し、日付が確定できる候補だけ。
 *
 * 候補 = KV にある `issued/` キーのうち、DB (D1) が参照していないもの。
 * 参照中キーは selectOrphanIssuedKeys / partitionByReferenced の両段で除外する。
 * 認証は wrangler のログイン。--report の中身にはキーが含まれるのでリポジトリの外に置くこと。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { REFERENCED_KEYS_SQL, isInside, referencedKeys } from './backup-lib.mjs';
import { groupCandidates, parseIssuedKey, partitionByReferenced, selectExecutableCandidates, selectOrphanIssuedKeys, summarizeCandidates } from './orphan-lib.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const WRANGLER = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes('--' + name);
const value = (name, fallback) => {
  const index = argv.indexOf('--' + name);
  return index >= 0 ? (argv[index + 1] ?? '') : fallback;
};
const local = flag('local');
const execute = flag('execute');
const binding = value('binding', 'ASSETS_KV');
const db = value('db', 'invoice');
const mode = local ? '--local' : '--remote';
const reportPath = value('report', '');
const minAgeDays = Math.max(0, Number(value('min-age-days', '90')) || 0);

if (reportPath && isInside(ROOT, path.resolve(reportPath))) {
  console.error('レポート先はリポジトリの外にしてください（キーが含まれます）: ' + path.resolve(reportPath));
  process.exit(2);
}

function wrangler(args) {
  return execFileSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

/** KV のキー一覧。失敗したら例外（dry-run でも部分結果で進めない）。 */
function listKvKeys() {
  const listed = wrangler(['kv', 'key', 'list', '--binding', binding, mode]);
  const parsed = JSON.parse(listed.toString('utf8') || '[]');
  if (!Array.isArray(parsed)) throw new Error('KV のキー一覧の形式が不正です');
  return parsed.map((entry) => entry.name ?? entry.key).filter(Boolean);
}

/** DB が参照する KV キー（backup.mjs と同じ SQL）。 */
function queryReferencedKeys() {
  const output = wrangler(['d1', 'execute', db, mode, '--json', '--command', REFERENCED_KEYS_SQL]);
  const parsed = JSON.parse(output.toString('utf8') || '[]');
  const results = Array.isArray(parsed) ? parsed[0]?.results : null;
  if (!Array.isArray(results)) throw new Error('D1 の参照キーを取得できませんでした');
  return referencedKeys(results);
}

/** 候補の請求書が D1 に残っているかと、その発行・更新日時（古さの判断材料）。 */
function queryInvoiceRows(invoiceIds) {
  const rows = new Map();
  if (!invoiceIds.length) return rows;
  const sql = 'SELECT id, status, issued_at, updated_at FROM invoices WHERE id IN (' + invoiceIds.join(',') + ')';
  const output = wrangler(['d1', 'execute', db, mode, '--json', '--command', sql]);
  const parsed = JSON.parse(output.toString('utf8') || '[]');
  const results = Array.isArray(parsed) ? parsed[0]?.results : null;
  if (!Array.isArray(results)) throw new Error('D1 の請求書情報を取得できませんでした');
  for (const row of results) rows.set(Number(row.id), row);
  return rows;
}

/** キーの値の長さだけ測る（中身は捨てる）。取れなければ null。 */
function kvBytes(key) {
  try {
    return wrangler(['kv', 'key', 'get', key, '--binding', binding, mode]).length;
  } catch {
    return null;
  }
}

function collect() {
  const allKeys = listKvKeys();
  const referenced = queryReferencedKeys();
  const candidates = selectOrphanIssuedKeys(allKeys, referenced);
  const entries = candidates.map((key) => {
    const parsed = parseIssuedKey(key);
    return {
      key,
      bytes: kvBytes(key),
      ownerId: parsed?.ownerId ?? null,
      invoiceId: parsed?.invoiceId ?? null,
    };
  });
  const ids = [...new Set(entries.map((e) => e.invoiceId).filter((n) => Number.isInteger(n)))];
  const rows = queryInvoiceRows(ids);
  for (const e of entries) {
    const row = e.invoiceId !== null ? rows.get(e.invoiceId) : undefined;
    e.invoiceExists = Boolean(row);
    e.invoiceStatus = row?.status ?? null;
    e.issuedAt = row?.issued_at ?? null;
    e.invoiceUpdatedAt = row?.updated_at ?? null;
  }
  return { allKeys, referenced, entries };
}

async function main() {
  const { allKeys, referenced, entries } = collect();
  const issuedCount = allKeys.filter((k) => k.startsWith('issued/')).length;
  const summary = summarizeCandidates(entries);
  const groups = groupCandidates(entries);
  const parseFailed = entries.filter((e) => e.invoiceId === null).length;
  const existsCount = entries.filter((e) => e.invoiceExists).length;
  const missingCount = entries.length - existsCount - parseFailed;
  const executableKeys = selectExecutableCandidates(entries, new Date(), minAgeDays);

  console.log('モード: ' + mode + (execute ? ' / execute' : ' / dry-run（削除しません）'));
  console.log('KV キー: ' + allKeys.length + ' 件（うち issued/: ' + issuedCount + ' 件）');
  console.log('DB 参照中: ' + referenced.length + ' 件');
  console.log('孤児候補: ' + summary.count + ' 件 / ' + summary.totalBytes + ' bytes（サイズ不明 ' + summary.unknownBytes + ' 件）');
  console.log('内訳: 請求書が残っている候補 ' + existsCount + ' 件 / 請求書が無い候補 ' + missingCount + ' 件 / 形式外 ' + parseFailed + ' 件');
  for (const g of groups) console.log('  ' + g.group + ': ' + g.count + ' 件 / ' + g.totalBytes + ' bytes');
  console.log('削除実行の対象（最終発行から ' + minAgeDays + ' 日以上・日付確定分）: ' + executableKeys.length + ' 件');

  if (reportPath) {
    const report = {
      generatedAt: new Date().toISOString(),
      mode,
      execute,
      kvKeyCount: allKeys.length,
      issuedKeyCount: issuedCount,
      referencedCount: referenced.length,
      minAgeDays,
      executableCount: executableKeys.length,
      summary,
      groups,
      entries,
    };
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log('レポート: ' + path.resolve(reportPath));
  }

  if (!execute) {
    console.log('dry-run のため削除していません。--execute でのみ削除します。');
    return 0;
  }

  // 実行直前の再検証: 参照を取り直し、参照中と衝突する候補があれば即中止する。
  const freshRefs = queryReferencedKeys();
  const { safe, unsafe } = partitionByReferenced(executableKeys, freshRefs);
  if (unsafe.length > 0) {
    console.error('参照中と衝突する候補が ' + unsafe.length + ' 件あるため中止します。');
    return 1;
  }
  if (!safe.length) {
    console.log('実行対象がありません（削除なし）。');
    return 0;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('候補 ' + safe.length + ' 件を削除する。実行するには EXECUTE と入力: ');
  rl.close();
  if (answer.trim() !== 'EXECUTE') {
    console.log('中止しました（削除なし）。');
    return 1;
  }
  let failed = 0;
  for (const key of safe) {
    try {
      wrangler(['kv', 'key', 'delete', key, '--binding', binding, mode]);
      console.log('削除: ' + key);
    } catch (error) {
      failed += 1;
      console.error('削除失敗: ' + key + ' (' + (error instanceof Error ? error.message : error) + ')');
    }
  }
  console.log('完了: 削除 ' + (safe.length - failed) + ' 件 / 失敗 ' + failed + ' 件');
  return failed ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error('失敗しました: ' + (error instanceof Error ? error.message : error));
  process.exitCode = 1;
}
