/**
 * `npm audit --json` の結果から、CI を止めるべき脆弱性を選ぶ純粋な部分（issue #49）。
 * `scripts/audit-gate.mjs` から使い、テストはこのモジュールだけを import する。
 */

const BLOCKING_SEVERITIES = new Set(['high', 'critical']);

/**
 * `via` は文字列（直接の依存名）とオブジェクト（推移的な依存・勧告）の配列。
 * オブジェクトからは照合と表示に使う source / url / title / name を拾う。
 */
function collectEntries(via) {
  const entries = [];
  for (const item of Array.isArray(via) ? via : []) {
    if (typeof item === 'string') {
      entries.push(item);
      continue;
    }
    if (item === null || typeof item !== 'object') continue;
    for (const field of ['source', 'url', 'title', 'name']) {
      const value = item[field];
      if (value === undefined || value === null || value === '') continue;
      entries.push(String(value));
    }
  }
  return entries;
}

/** allowlist の1件がこの脆弱性を許可するか。期限が無い・読めない・切れていれば許可しない。 */
function isAllowed(rule, name, entries, now) {
  if (rule === null || typeof rule !== 'object' || rule.package !== name) return false;
  const id = rule.id;
  if (id !== undefined && id !== null && id !== '') {
    if (!entries.includes(String(id))) return false;
  }
  const expires = new Date(rule.expires);
  if (Number.isNaN(expires.getTime())) return false;
  return expires.getTime() >= now.getTime();
}

export function findBlocking(audit, allowlist, now) {
  // レジストリ障害や出力の破損を「脆弱性なし」と取り違えないようにする。
  if (audit === null || typeof audit !== 'object' || audit.metadata === undefined || audit.metadata === null) {
    throw new Error('audit の結果を読めません（metadata がありません）');
  }
  const vulnerabilities = audit.vulnerabilities ?? {};
  const rules = Array.isArray(allowlist) ? allowlist : [];
  const blocking = [];
  for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
    const severity = vulnerability?.severity;
    if (!BLOCKING_SEVERITIES.has(severity)) continue;
    const entries = collectEntries(vulnerability.via);
    if (rules.some((rule) => isAllowed(rule, name, entries, now))) continue;
    blocking.push({ package: name, severity, entries });
  }
  return blocking;
}
