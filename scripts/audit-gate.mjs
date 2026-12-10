#!/usr/bin/env node
/**
 * `npm audit --json` の結果を検査し、未許可の High/Critical があれば exit 1（issue #49）。
 *
 *   npm audit --json > audit.json || true
 *   node scripts/audit-gate.mjs audit.json [allowlist.json]
 *
 * 例外は `security/audit-allowlist.json` にだけ、理由と期限つきで書く。
 * 期限が切れた例外は CI が落ちる。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBlocking } from './audit-lib.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const [auditArg, allowlistArg] = process.argv.slice(2);

if (!auditArg) {
  console.error('使い方: node scripts/audit-gate.mjs <audit.json> [allowlist.json]');
  process.exit(2);
}

const auditFile = path.resolve(auditArg);
const allowlistFile = path.resolve(allowlistArg ?? path.join(ROOT, 'security', 'audit-allowlist.json'));

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${label}を読めませんでした: ${file}（${error instanceof Error ? error.message : error}）`);
  }
}

function run() {
  const audit = readJson(auditFile, 'audit の結果');
  const allowlist = readJson(allowlistFile, 'allowlist');
  const blocking = findBlocking(audit, allowlist, new Date());
  if (blocking.length === 0) {
    console.log('OK: 未許可の High/Critical はありません');
    return 0;
  }
  console.error(`NG: 未許可の High/Critical が ${blocking.length} 件あります`);
  for (const entry of blocking) {
    console.error(`- ${entry.package} (${entry.severity})`);
    for (const detail of entry.entries) console.error(`    ${detail}`);
  }
  console.error(`修正するか、理由と期限つきで ${path.relative(ROOT, allowlistFile)} に追加してください。`);
  return 1;
}

try {
  process.exitCode = run();
} catch (error) {
  console.error(`NG: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
