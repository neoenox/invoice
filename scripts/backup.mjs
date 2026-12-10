#!/usr/bin/env node
/**
 * Cloudflare 版のバックアップ（D1 + KV）。issue #25。
 *
 *   node scripts/backup.mjs --out D:/backups/invoice --keep 14
 *   node scripts/backup.mjs --out D:/backups/invoice --dry-run
 *   node scripts/backup.mjs --out D:/backups/invoice --local   # wrangler dev のローカル D1/KV
 *
 * 出力は `<out>/<YYYYMMDD-HHmmss>/` に invoice.sql・kv/…・manifest.json。
 * リポジトリの中には書かない（データをコミットしないため）。認証は wrangler のログイン、
 * または CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID を使う。
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, diffKeys, formatStamp, isInside, isStale, kvKeyToPath, newestStamp, referencedKeys, selectExpired } from './backup-lib.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const WRANGLER = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? (argv[index + 1] ?? '') : fallback;
};

const out = value('out', '');
if (!out) {
  console.error(
    '使い方: node scripts/backup.mjs --out <dir> [--keep 14] [--local] [--dry-run] [--binding ASSETS_KV] [--db invoice]',
  );
  process.exit(2);
}
const keep = Math.max(1, Number(value('keep', '14')) || 14);
const local = flag('local');
const dryRun = flag('dry-run');
const binding = value('binding', 'ASSETS_KV');
const db = value('db', 'invoice');
const mode = local ? '--local' : '--remote';

const outDir = path.resolve(out);
if (isInside(ROOT, outDir)) {
  console.error(`バックアップ先はリポジトリの外にしてください: ${outDir}`);
  process.exit(2);
}

const maxAgeHours = Math.max(1, Number(value('max-age-hours', '36')) || 36);

async function postWebhook(message) {
  const url = process.env.BACKUP_WEBHOOK_URL;
  if (!url || dryRun) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: message, content: message }),
    });
  } catch (error) {
    console.error(`通知に失敗しました: ${error instanceof Error ? error.message : error}`);
  }
}

/** 失敗をファイルに残し、webhook があれば通知する。 */
async function notifyFailure(message) {
  if (dryRun) return;
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'last-error.json'),
    `${JSON.stringify({ at: new Date().toISOString(), message }, null, 2)}\n`,
  );
  await postWebhook(message);
}

/** 最新のバックアップが新しいかだけを見る（wrangler を呼ばない）。 */
async function check() {
  const names = fs.existsSync(outDir)
    ? fs
        .readdirSync(outDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
  const latest = newestStamp(names);
  const stale = isStale(latest?.date ?? null, new Date(), maxAgeHours);
  const manifest = latest ? path.join(outDir, latest.name, 'manifest.json') : '';
  const ok = !stale && Boolean(manifest) && fs.existsSync(manifest);
  const age = latest ? ((Date.now() - latest.date.getTime()) / 3_600_000).toFixed(1) : '-';
  console.log(`${ok ? 'OK' : 'NG'}: 最新 ${latest?.name ?? 'なし'}（${age} 時間前、しきい値 ${maxAgeHours}h）`);
  if (!ok) {
    await notifyFailure(`invoice バックアップが古いか欠けています（最新: ${latest?.name ?? 'なし'}、${age} 時間前）`);
    return 1;
  }
  return 0;
}

const stamp = formatStamp();
const targetDir = path.join(outDir, stamp);
const d1File = path.join(targetDir, 'invoice.sql');
const kvDir = path.join(targetDir, 'kv');

function wrangler(args) {
  if (dryRun) {
    console.log(`[dry-run] node ${WRANGLER} ${args.join(' ')}`);
    return Buffer.alloc(0);
  }
  return execFileSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fileInfo(file, key) {
  const body = fs.readFileSync(file);
  return { key, file, bytes: body.length, sha256: sha256(body) };
}

/** KV のキー一覧。失敗したら null（D1 だけの部分バックアップとして続行）。 */
function listKvKeys() {
  try {
    const listed = wrangler(['kv', 'key', 'list', '--binding', binding, mode]);
    const parsed = JSON.parse(listed.toString('utf8') || '[]');
    return Array.isArray(parsed) ? parsed.map((entry) => entry.name ?? entry.key).filter(Boolean) : [];
  } catch (error) {
    console.error(`KV のキー一覧を取得できませんでした: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

/** DB が参照する KV のキー（発行済み PDF・ロゴ・印影）。ダンプの SQL 解析はしない。 */
const REFERENCED_KEYS_SQL = [
  "SELECT issued_pdf_key AS key FROM invoices WHERE issued_pdf_key IS NOT NULL AND issued_pdf_key <> ''",
  "UNION SELECT 'image/' || user_id || '/' || logo_file FROM user_settings WHERE logo_file IS NOT NULL AND logo_file <> ''",
  "UNION SELECT 'image/' || user_id || '/' || hanko_file FROM user_settings WHERE hanko_file IS NOT NULL AND hanko_file <> ''",
].join(' ');

function referenceKeysArgs() {
  return ['d1', 'execute', db, mode, '--json', '--command', REFERENCED_KEYS_SQL];
}

function queryReferencedKeys() {
  const output = wrangler(referenceKeysArgs());
  const parsed = JSON.parse(output.toString('utf8') || '[]');
  const results = Array.isArray(parsed) ? parsed[0]?.results : null;
  if (!Array.isArray(results)) {
    throw new Error('D1 の参照キーを取得できませんでした（--json の結果に results がありません）');
  }
  return referencedKeys(results);
}

async function main() {
  if (!dryRun) fs.mkdirSync(kvDir, { recursive: true });
  console.log(`バックアップ先: ${targetDir}`);

  // 1. D1
  wrangler(['d1', 'export', db, mode, '--output', d1File, '-y']);
  if (dryRun) {
    console.log('[dry-run] KV はキーごとに `wrangler kv key get` で取得します');
    console.log('[dry-run] 参照キーの問い合わせ（ダンプの解析はしない）:');
    wrangler(referenceKeysArgs());
    return 0;
  }
  if (!fs.existsSync(d1File)) throw new Error(`D1 のエクスポートが作られませんでした: ${d1File}`);
  const d1 = fileInfo(d1File);
  console.log(`D1: ${d1File} (${d1.bytes} bytes)`);

  // 2. KV
  const keys = listKvKeys();
  if (keys === null) {
    fs.writeFileSync(
      path.join(targetDir, 'manifest.json'),
      `${JSON.stringify(buildManifest({ stamp, createdAt: new Date().toISOString(), d1, kv: [] }), null, 2)}\n`,
    );
    throw new Error('KV のバックアップに失敗しました（D1 のエクスポートは残っています）');
  }

  const kvFiles = [];
  for (const key of keys) {
    const body = wrangler(['kv', 'key', 'get', key, '--binding', binding, mode]);
    const file = path.join(kvDir, kvKeyToPath(key));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    kvFiles.push(fileInfo(file, key));
  }
  console.log(`KV: ${kvFiles.length} 件`);

  // 3. 参照切れの検査（issue #43）。D1 が参照するキーが KV に取れているかを見る。
  const referenced = queryReferencedKeys();
  const { missing, extra } = diffKeys(
    referenced,
    kvFiles.map((entry) => entry.key),
  );
  console.log(`参照: ${referenced.length} 件 / 欠落: ${missing.length} 件`);

  // 4. マニフェスト
  const manifest = buildManifest({
    stamp,
    createdAt: new Date().toISOString(),
    d1,
    kv: kvFiles,
    consistency: { referenced, missing, extra },
  });
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  // 欠落はバックアップ中に DB が動いたか、KV のオブジェクトが消えている。
  // manifest は残し（何が欠けたかを追える）、世代の削除より前に失敗させる。
  if (missing.length > 0) {
    throw new Error(
      `バックアップ中に DB が更新され、KV に無い参照が ${missing.length} 件あります。` +
        `もう一度実行してください（再実行しても欠ける場合は KV のオブジェクトが消えています: ${missing.slice(0, 5).join(', ')}）。`,
    );
  }

  // 5. 保持数（今作ったものは消さない）
  const names = fs
    .readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const expired = selectExpired(names, keep).filter((name) => name !== stamp);
  for (const name of expired) {
    fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
    console.log(`削除（保持 ${keep} 世代）: ${name}`);
  }

  console.log(`完了: D1 ${d1.bytes} bytes / KV ${kvFiles.length} 件`);

  // 6. 状態を残す（--check と障害調査用）
  fs.writeFileSync(
    path.join(outDir, 'last-run.json'),
    `${JSON.stringify({ at: new Date().toISOString(), stamp, d1Bytes: d1.bytes, kvCount: kvFiles.length }, null, 2)}\n`,
  );
  fs.rmSync(path.join(outDir, 'last-error.json'), { force: true });
  if (process.env.BACKUP_NOTIFY === 'always') {
    await postWebhook(`invoice バックアップ成功: ${stamp}（D1 ${d1.bytes} bytes / KV ${kvFiles.length} 件）`);
  }

  return 0;
}

if (flag('check')) {
  process.exitCode = await check();
} else {
  try {
    process.exitCode = await main();
  } catch (error) {
    const message = `バックアップに失敗しました: ${error instanceof Error ? error.message : error}`;
    console.error(message);
    await notifyFailure(message);
    process.exitCode = 1;
  }
}
