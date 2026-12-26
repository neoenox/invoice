import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * ロゴ・印影の差し替え/削除の順序（Issue #68 P2）。
 *
 * D1 の参照を更新する前に旧 KV を消すと、D1 更新が失敗したときに参照先だけが
 * 消える。ここでは「新しい画像を置く → D1 更新 → 成功後に旧画像を消す」を検証する。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const PASSWORD = 'Zx9-torikae-2026';

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==`;
const JPEG = `data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==`;

const PNG2 = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;

type SQLValue = string | number | bigint | null | Uint8Array;

let failUpdateSettings = false;
let failDelete = false;

function d1(db: DatabaseSync): D1Database {
  const statement = (sql: string, values: SQLValue[]) => ({
    bind: (...bound: unknown[]) => statement(sql, bound as SQLValue[]),
    first: async <T,>() => (db.prepare(sql).get(...values) as T | undefined) ?? null,
    all: async <T,>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => {
      if (failUpdateSettings && /UPDATE user_settings/.test(sql)) throw new Error('injected settings update failure');
      const result = db.prepare(sql).run(...values);
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    batch: async (statements: { run: () => Promise<unknown> }[]) => {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const entry of statements) results.push(await entry.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

let dir = '';
let db: DatabaseSync;
let database: D1Database;
let owner: number;
let cookie = '';
let images: Map<string, Uint8Array>;

beforeEach(async () => {
  failUpdateSettings = false;
  failDelete = false;
  images = new Map();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-settings-assets-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  owner = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
  const context = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  cookie = (await sessionCookie(context, owner)).split(';')[0] ?? '';
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function env(): Env {
  return {
    DB: database,
    ASSETS_KV: {
      get: async (key: string) => (images.get(key) ?? null) as unknown as ArrayBuffer | null,
      put: async (key: string, value: Uint8Array) => {
        images.set(key, value);
      },
      delete: async (key: string) => {
        if (failDelete) throw new Error('injected kv delete failure');
        images.delete(key);
      },
    },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

async function request(path: string, method: string, body: unknown): Promise<Response> {
  const init: RequestInit = {
    method,
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
  };
  if (method !== 'GET' && method !== 'HEAD') init.body = JSON.stringify(body);
  return app.request(`https://invoice.example.com${path}`, init, env());
}

const logoKey = (name: string) => `image/${owner}/${name}`;

async function storedLogo(): Promise<string | null> {
  const response = await request('/api/settings', 'GET', {});
  const settings = (await response.json()) as { logo_file: string | null };
  return settings.logo_file;
}

/** 画像を1つ保存し、D1 に入ったファイル名を返す。 */
async function seedLogo(data: string = PNG): Promise<string> {
  const response = await request('/api/settings', 'PUT', { company_name: 'テスト', logo_data_url: data });
  expect(response.status).toBe(200);
  const name = await storedLogo();
  expect(name).not.toBeNull();
  return name!;
}

describe('ロゴの差し替えと削除（KV/D1 の順序・#100）', () => {
  it('D1 の更新が失敗したら、新しい画像を片付けて旧画像を残す', async () => {
    const oldName = await seedLogo();

    failUpdateSettings = true;
    const response = await request('/api/settings', 'PUT', { company_name: 'テスト', logo_data_url: JPEG });

    expect(response.status).toBe(500);
    expect(await storedLogo()).toBe(oldName);
    expect([...images.keys()]).toEqual([logoKey(oldName)]);
  });

  it('差し替えが成功したら、D1 を新しい画像に切り替えてから旧画像を消す', async () => {
    const oldName = await seedLogo();

    const response = await request('/api/settings', 'PUT', { company_name: 'テスト', logo_data_url: JPEG });

    expect(response.status).toBe(200);
    const newName = (await storedLogo())!;
    expect(newName).not.toBe(oldName);
    expect(images.has(logoKey(newName))).toBe(true);
    expect(images.has(logoKey(oldName))).toBe(false);
  });

  it('同じ拡張子の差し替えでも、D1 失敗時に旧画像が残る', async () => {
    const oldName = await seedLogo(PNG);

    failUpdateSettings = true;
    expect((await request('/api/settings', 'PUT', { company_name: 'テスト', logo_data_url: PNG2 })).status).toBe(500);
    expect(await storedLogo()).toBe(oldName);
    expect([...images.keys()]).toEqual([logoKey(oldName)]);

    failUpdateSettings = false;
    expect((await request('/api/settings', 'PUT', { company_name: 'テスト', logo_data_url: PNG2 })).status).toBe(200);
    const newName = (await storedLogo())!;
    expect(newName).not.toBe(oldName);
    expect(images.has(logoKey(newName))).toBe(true);
    expect(images.has(logoKey(oldName))).toBe(false);
  });

  it('base64 として壊れた画像は 500 ではなく 400 で返す', async () => {
    for (const dataUrl of ['data:image/png;base64,===', 'data:image/png;base64,A']) {
      const response = await request('/api/settings', 'PUT', { company_name: 'テスト', logo_data_url: dataUrl });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain('画像');
    }
    expect(images.size).toBe(0);
  });

  it('削除は D1 を先に外し、KV の削除失敗は孤児として残す', async () => {
    const oldName = await seedLogo();

    failDelete = true;
    const response = await request('/api/settings', 'PUT', { company_name: 'テスト', logo_data_url: null });

    expect(response.status).toBe(200);
    expect(await storedLogo()).toBeNull();
    // D1 は参照していないので、KV に残っていても実害はない（孤児）。
    expect(images.has(logoKey(oldName))).toBe(true);
  });
});
