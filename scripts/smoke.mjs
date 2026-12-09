#!/usr/bin/env node
/**
 * デプロイ後のスモークテスト（issue #19）。
 *
 * 既定は読み取りだけ:
 *   - /api/auth/status が 200 で JSON を返す
 *   - 未ログインで /api/invoices が 401
 *   - フォント Worker の CSS が 200
 *
 * SMOKE_EMAIL / SMOKE_PASSWORD があると、専用ユーザーで
 * 「請求書を1件作る → PDF を1枚生成 → 削除」まで確認する。
 *
 * 使い方:
 *   node scripts/smoke.mjs
 *   BASE_URL=http://127.0.0.1:8790 SMOKE_EMAIL=... SMOKE_PASSWORD=... node scripts/smoke.mjs
 */
const base = (process.env.BASE_URL || 'https://invoice.kaenozu.workers.dev').replace(/\/$/, '');
const fontBase = (process.env.FONT_BASE || 'https://invoice-fonts.kaenozu.workers.dev').replace(/\/$/, '');
const email = process.env.SMOKE_EMAIL ?? '';
const password = process.env.SMOKE_PASSWORD ?? '';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function status(path) {
  const response = await fetch(base + path, { redirect: 'manual' });
  return { status: response.status, response };
}

async function main() {
  const health = await status('/api/auth/status');
  check(health.status === 200, `/api/auth/status が ${health.status}`);
  const body = await health.response.json();
  check(typeof body.hasUser === 'boolean', '/api/auth/status の形が違う');
  console.log('ok: /api/auth/status', JSON.stringify(body));

  const unauthenticated = await status('/api/invoices');
  check(unauthenticated.status === 401, `未認証の /api/invoices が ${unauthenticated.status}`);
  console.log('ok: 未認証の /api/invoices は 401');

  const css = await fetch(`${fontBase}/noto.css`);
  check(css.status === 200, `フォント CSS が ${css.status}`);
  console.log('ok: フォント CSS');

  if (!email || !password) {
    console.log('SMOKE_EMAIL / SMOKE_PASSWORD が無いので、書き込みの確認は省略しました');
    return;
  }

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  check(login.status === 200, `ログインが ${login.status}`);
  const cookie = (login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie') ?? ''])
    .map((value) => value.split(';')[0])
    .filter(Boolean)
    .join('; ');
  check(cookie, 'ログインの Cookie が無い');
  console.log('ok: ログイン');

  const created = await fetch(`${base}/api/invoices`, { method: 'POST', headers: { Cookie: cookie } });
  check(created.status === 201, `請求書の作成が ${created.status}`);
  const invoice = await created.json();
  console.log('ok: 請求書の作成', invoice.number);

  try {
    const saved = await fetch(`${base}/api/invoices/${invoice.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        number: invoice.number,
        issue_date: '2026-12-08',
        due_date: '2027-01-31',
        customer: { name: 'スモークテスト', honorific: '御中' },
        lines: [{ name: '確認', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 10 }],
        revision: invoice.revision,
      }),
    });
    check(saved.status === 200, `請求書の保存が ${saved.status}`);

    const pdf = await fetch(`${base}/api/invoices/${invoice.id}/pdf`, { method: 'POST', headers: { Cookie: cookie } });
    check(pdf.status === 200, `PDF の生成が ${pdf.status}`);
    const head = new TextDecoder().decode(new Uint8Array(await pdf.arrayBuffer()).slice(0, 5));
    check(head === '%PDF-', 'PDF の先頭が %PDF- ではない');
    console.log('ok: PDF の生成');
  } finally {
    const removed = await fetch(`${base}/api/invoices/${invoice.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
    check(removed.status === 204 || removed.status === 404, `請求書の削除が ${removed.status}`);
    console.log('ok: 請求書の削除');
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
  }
}

main().catch((error) => {
  console.error(`スモークテスト失敗: ${error.message}`);
  process.exit(1);
});
