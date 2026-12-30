import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const scriptPath = fileURLToPath(new URL('../scripts/smoke.mjs', import.meta.url));

describe('scripts/smoke.mjs', () => {
  let server: http.Server;
  let base = '';
  let child: ReturnType<typeof spawn>;
  let stdout = '';

  beforeEach(async () => {
    const state = { id: 0, issued: new Set<number>(), deleted: new Set<number>() };
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      if (req.method === 'GET' && path === '/api/auth/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ hasUser: false }));
        return;
      }
      if (req.method === 'GET' && path === '/api/invoices') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method === 'GET' && path === '/noto.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('body{}');
        return;
      }
      if (req.method === 'POST' && path === '/api/auth/login') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'session=smoke' });
        res.end('{}');
        return;
      }
      if (req.method === 'GET' && path === '/api/invoices/template.xlsx') {
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
        res.end(Buffer.from('PK\x03\x04xl/workbook.xml xl/worksheets/sheet1.xml'));
        return;
      }
      if (req.method === 'POST' && path === '/api/invoices') {
        state.id += 1;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: state.id, number: `INV-${state.id}`, revision: 1 }));
        return;
      }
      if (req.method === 'PUT' && /^\/api\/invoices\/\d+$/.test(path)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      if (req.method === 'DELETE' && /^\/api\/invoices\/\d+$/.test(path)) {
        const target = Number(path.split('/')[3]);
        if (state.issued.has(target)) {
          // PDF を作った（発行済みの）請求書は削除できない。
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '発行済みのため削除できません' }));
        } else if (state.deleted.has(target)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        } else {
          state.deleted.add(target);
          res.writeHead(204);
          res.end();
        }
        return;
      }
      if (req.method === 'POST' && /^\/api\/invoices\/\d+\/pdf$/.test(path)) {
        const target = Number(path.split('/')[3]);
        state.issued.add(target);
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(Buffer.from('%PDF-1.4'));
        return;
      }
      if (req.method === 'GET' && /^\/api\/invoices\/\d+$/.test(path)) {
        const target = Number(path.split('/')[3]);
        if (state.deleted.has(target)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: target }));
        }
        return;
      }
      if (req.method === 'POST' && path === '/api/auth/logout') {
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        BASE_URL: base,
        FONT_BASE: base,
        SMOKE_EMAIL: 'smoke@example.com',
        SMOKE_PASSWORD: 'smoke-password',
      },
    });
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
  });

  afterEach(() => {
    child.kill();
    server.close();
  });

  it('下書き削除でデータが残らず、発行済み削除は 409（終了コード 0）', async () => {
    const exitCode = await new Promise<number>((resolve) => {
      child.on('exit', (code) => resolve(code ?? -1));
    });
    expect(exitCode).toBe(0);
    expect(stdout).toContain('ok: 下書きの削除');
    expect(stdout).toContain('ok: 削除後のデータなし');
    expect(stdout).toContain('ok: PDF の生成');
    expect(stdout).toContain('ok: 発行済み削除は409');
    expect(stdout).toContain('ok: テンプレートの Excel');
  }, 20000);
});
