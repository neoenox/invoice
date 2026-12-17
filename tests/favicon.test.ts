import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { app } from '../worker/worker';

/**
 * ファビコンの配信と index.html の link を確かめる。
 *
 * - public/ のアイコンが実在し、形式（PNG の寸法・ICO のエントリ）が正しい。
 * - index.html が SVG・PNG（16/32）・ICO・Apple Touch Icon と theme-color を指す。
 * - ワーカーがログイン前でも favicon のパスを Static Assets へそのまま渡し、
 *   Content-Type を保ったまま返す。
 */

const ROOT = process.cwd();

const STATIC_TYPES: Record<string, string> = {
  '/favicon.svg': 'image/svg+xml',
  // Cloudflare Workers の Static Assets は .ico を image/vnd.microsoft.icon で返す。
  '/favicon.ico': 'image/vnd.microsoft.icon',
  '/favicon-16x16.png': 'image/png',
  '/favicon-32x32.png': 'image/png',
  '/apple-touch-icon.png': 'image/png',
};

let dir = '';
let db: DatabaseSync;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-favicon-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('index.html', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

  it('favicon と apple-touch-icon の link を列挙する', () => {
    expect(html).toMatch(/<link\s+rel="icon"\s+href="\/favicon\.svg"\s+type="image\/svg\+xml"\s*\/?>/);
    expect(html).toMatch(/<link\s+rel="icon"\s+href="\/favicon-32x32\.png"\s+type="image\/png"\s+sizes="32x32"\s*\/?>/);
    expect(html).toMatch(/<link\s+rel="icon"\s+href="\/favicon-16x16\.png"\s+type="image\/png"\s+sizes="16x16"\s*\/?>/);
    expect(html).toMatch(/<link\s+rel="icon"\s+href="\/favicon\.ico"\s+sizes="any"\s*\/?>/);
    expect(html).toMatch(/<link\s+rel="apple-touch-icon"\s+href="\/apple-touch-icon\.png"\s+sizes="180x180"\s*\/?>/);
  });

  it('theme-color をアクセント色に合わせる', () => {
    expect(html).toMatch(/<meta\s+name="theme-color"\s+content="#245a8d"\s*\/?>/);
  });
});

describe('public のアイコン', () => {
  function pngSize(file: string): { width: number; height: number } {
    const bytes = fs.readFileSync(path.join(ROOT, 'public', file));
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }

  it('SVG はアクセント色と書類の形を持つ', () => {
    const svg = fs.readFileSync(path.join(ROOT, 'public', 'favicon.svg'), 'utf8');
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*viewBox="0 0 64 64"/);
    expect(svg).toContain('#245a8d');
    expect(svg).toContain('stroke-linecap="round"');
  });

  it('PNG の寸法が正しい', () => {
    expect(pngSize('favicon-16x16.png')).toEqual({ width: 16, height: 16 });
    expect(pngSize('favicon-32x32.png')).toEqual({ width: 32, height: 32 });
    expect(pngSize('apple-touch-icon.png')).toEqual({ width: 180, height: 180 });
  });

  it('ICO に 16x16 と 32x32 の画像が入っている', () => {
    const ico = fs.readFileSync(path.join(ROOT, 'public', 'favicon.ico'));
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    const count = ico.readUInt16LE(4);
    expect(count).toBe(2);
    const sizes = Array.from({ length: count }, (_, index) => {
      const entry = 6 + index * 16;
      return { width: ico[entry], height: ico[entry + 1] };
    });
    expect(sizes).toEqual([
      { width: 16, height: 16 },
      { width: 32, height: 32 },
    ]);
  });
});

describe('ワーカーからの配信', () => {
  function assetsStub(): { fetch: (request: Request) => Promise<Response> } {
    return {
      fetch: async (request: Request) => {
        const pathname = new URL(request.url).pathname;
        // Static Assets は拡張子に応じた Content-Type を自動で付ける。
        const type = STATIC_TYPES[pathname];
        if (!type) return new Response('not found', { status: 404 });
        return new Response(fs.readFileSync(path.join(ROOT, 'public', pathname.slice(1))), {
          headers: { 'Content-Type': type },
        });
      },
    };
  }

  function testEnv(): Env {
    return {
      DB: {} as D1Database,
      ASSETS_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
      ASSETS: assetsStub(),
      BROWSER: {},
      PASSWORD_PEPPER: 'test-pepper',
      SESSION_SECRET: 'test-session-secret',
    } as unknown as Env;
  }

  it.each(Object.keys(STATIC_TYPES))('未ログインでも %s を正しい Content-Type で返す', async (urlPath) => {
    const response = await app.request(`https://invoice.example.com${urlPath}`, { headers: { Accept: '*/*' } }, testEnv());
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(STATIC_TYPES[urlPath]);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.byteLength).toBeGreaterThan(0);
  });
});
