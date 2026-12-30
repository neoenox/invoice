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
 * 「下書きの請求書 → 削除（データが残らないこと）」と
 * 「PDF を1枚生成した請求書 → 発行済みなので削除できないこと（409）」まで確認する。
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

async function json(response) {
  return response.json();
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

  // テンプレートの Excel がログイン後に 200 で返り、開ける .xlsx（ZIP）であること。
  const template = await fetch(`${base}/api/invoices/template.xlsx`, { headers: { Cookie: cookie } });
  check(template.status === 200, `テンプレートの Excel が ${template.status}`);
  check(
    (template.headers.get('content-type') ?? '').includes('spreadsheetml.sheet'),
    'テンプレートの Excel の Content-Type が違う',
  );
  const templateXlsx = new Uint8Array(await template.arrayBuffer());
  check(
    templateXlsx[0] === 0x50 && templateXlsx[1] === 0x4b && templateXlsx[2] === 0x03 && templateXlsx[3] === 0x04,
    'テンプレートの Excel が ZIP（xlsx）ではない',
  );
  const templateXml = new TextDecoder().decode(templateXlsx);
  check(
    templateXml.includes('xl/workbook.xml') && templateXml.includes('xl/worksheets/sheet1.xml'),
    'テンプレートの Excel にワークブックやシートがない',
  );
  console.log('ok: テンプレートの Excel');

  const createInvoice = async () => {
    const response = await fetch(`${base}/api/invoices`, { method: 'POST', headers: { Cookie: cookie } });
    check(response.status === 201, `請求書の作成が ${response.status}`);
    const invoice = await json(response);
    console.log('ok: 請求書の作成', invoice.number);
    return invoice;
  };

  const saveInvoice = async (invoice) => {
    const response = await fetch(`${base}/api/invoices/${invoice.id}`, {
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
    check(response.status === 200, `請求書の保存が ${response.status}`);
  };

  // 流れ1: 下書きの請求書を作って削除できること。削除後もデータが残らないこと。
  const draft = await createInvoice();
  await saveInvoice(draft);
  const removedDraft = await fetch(`${base}/api/invoices/${draft.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
  check(removedDraft.status === 204, `下書きの削除が ${removedDraft.status}`);
  console.log('ok: 下書きの削除');
  const fetchedDraft = await fetch(`${base}/api/invoices/${draft.id}`, { headers: { Cookie: cookie } });
  check(fetchedDraft.status === 404, `削除後の GET が ${fetchedDraft.status}`);
  console.log('ok: 削除後のデータなし');

  // 流れ2: PDF を1枚生成すると発行済みになり、削除すると 409 になること。
  const issued = await createInvoice();
  await saveInvoice(issued);
  const pdf = await fetch(`${base}/api/invoices/${issued.id}/pdf`, { method: 'POST', headers: { Cookie: cookie } });
  check(pdf.status === 200, `PDF の生成が ${pdf.status}`);
  const head = new TextDecoder().decode(new Uint8Array(await pdf.arrayBuffer()).slice(0, 5));
  check(head === '%PDF-', 'PDF の先頭が %PDF- ではない');
  console.log('ok: PDF の生成');
  const removedIssued = await fetch(`${base}/api/invoices/${issued.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
  check(removedIssued.status === 409, `発行済み削除が ${removedIssued.status}`);
  console.log('ok: 発行済み削除は409');

  await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
}

main().catch((error) => {
  console.error(`スモークテスト失敗: ${error.message}`);
  process.exit(1);
});
