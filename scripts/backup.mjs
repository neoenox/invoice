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
import { buildManifest, formatStamp, isInside, kvKeyToPath, selectExpired } from './backup-lib.mjs';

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

function main() {
  if (!dryRun) fs.mkdirSync(kvDir, { recursive: true });
  console.log(`バックアップ先: ${targetDir}`);

  // 1. D1
  wrangler(['d1', 'export', db, mode, '--output', d1File, '-y']);
  if (dryRun) {
    console.log('[dry-run] KV はキーごとに `wrangler kv key get` で取得します');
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

  // 3. マニフェスト
  const manifest = buildManifest({ stamp, createdAt: new Date().toISOString(), d1, kv: kvFiles });
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  // 4. 保持数（今作ったものは消さない）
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
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`バックアップに失敗しました: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
