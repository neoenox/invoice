// 一時的な検証用（実行後に削除する）
import fs from 'node:fs';

const BASE = 'https://invoice.kaenozu.workers.dev';
const TOKEN = process.env.SETUP_TOKEN;
const X = { email: 'alpha@example.com', pass: 'Br7-kestrel-plume-64' };
const Y = { email: 'beta@example.com', pass: 'Nc2-verbena-loom-83' };
const out = [];
const log = (line) => out.push(line);

async function req(method, path, { body, cookie } = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, text, cookie: (response.headers.get('set-cookie') ?? '').split(';')[0], json: () => JSON.parse(text) };
}

// 管理者X（トークン付き）
const xSignup = await req('POST', '/api/auth/signup', { body: { ...X, password: X.pass, token: TOKEN } });
const xCookie = xSignup.cookie;
log(`signup X(admin): ${xSignup.status}`);

const xInv = await req('POST', '/api/invoices', { cookie: xCookie });
const xInvId = xInv.json().id;
log(`X create invoice: ${xInv.status} id=${xInvId} number=${xInv.json().number}`);
log(`X list: ${(await req('GET', '/api/invoices', { cookie: xCookie })).json().length}`);

// 一般ユーザーY
const ySignup = await req('POST', '/api/auth/signup', { body: { email: Y.email, password: Y.pass } });
const yCookie = ySignup.cookie;
const users = (await req('GET', '/api/users', { cookie: xCookie })).json();
const yId = users.users.find((user) => user.email === Y.email).id;
await req('POST', `/api/users/${yId}/approve`, { cookie: xCookie, body: { role: 'user' } });
log(`Y approved: 200`);

log(`Y list (should be 0): ${(await req('GET', '/api/invoices', { cookie: yCookie })).json().length}`);
log(`Y GET X's invoice: ${(await req('GET', `/api/invoices/${xInvId}`, { cookie: yCookie })).status}`);

const yInv = await req('POST', '/api/invoices', { cookie: yCookie });
const yInvId = yInv.json().id;
log(`Y create invoice: ${yInv.status} id=${yInvId} number=${yInv.json().number}`);
log(`Y list (should be 1): ${(await req('GET', '/api/invoices', { cookie: yCookie })).json().length}`);
log(`X list (should be 1): ${(await req('GET', '/api/invoices', { cookie: xCookie })).json().length}`);
log(`X GET Y's invoice: ${(await req('GET', `/api/invoices/${yInvId}`, { cookie: xCookie })).status}`);
log(`X delete Y's invoice: ${(await req('DELETE', `/api/invoices/${yInvId}`, { cookie: xCookie })).status}`);

// 設定の分離
await req('PUT', '/api/settings', { cookie: xCookie, body: { company_name: 'アルファ商事' } });
await req('PUT', '/api/settings', { cookie: yCookie, body: { company_name: 'ベータ工業' } });
log(`X settings: ${JSON.parse((await req('GET', '/api/settings', { cookie: xCookie })).text).company_name}`);
log(`Y settings: ${JSON.parse((await req('GET', '/api/settings', { cookie: yCookie })).text).company_name}`);

// 顧客・品目の分離
await req('POST', '/api/customers', { cookie: xCookie, body: { name: 'Xの顧客' } });
await req('POST', '/api/items', { cookie: xCookie, body: { name: 'Xの品目', unit_price: 100, tax_rate: 10 } });
log(`X customers: ${(await req('GET', '/api/customers', { cookie: xCookie })).json().length}`);
log(`Y customers: ${(await req('GET', '/api/customers', { cookie: yCookie })).json().length}`);
log(`X items: ${(await req('GET', '/api/items', { cookie: xCookie })).json().length}`);
log(`Y items: ${(await req('GET', '/api/items', { cookie: yCookie })).json().length}`);

fs.writeFileSync('verify-out.txt', out.join('\n'), 'utf8');
