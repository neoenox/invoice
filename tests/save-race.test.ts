import { describe, expect, it, vi } from 'vitest';
import { SaveQueue } from '../src/save-queue';

/**
 * P1-01 / P1-03 の再現テスト。
 * 保存中に編集があった場合、発行/Excel が古い内容で進んではいけない。
 * 旧コード（保存中に編集されても `true`）ではこのテストが落ちる。
 */

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('保存競合（P1-01/P1-03）', () => {
  it('保存中に編集されたら save() は false を返す（旧コードは true だった）', async () => {
    let version = 1;
    const gate = deferred<number | null>();
    const queue = new SaveQueue<string>({
      persist: () => gate.promise,
      getVersion: () => version,
      getLatest: () => 'latest',
    });

    const pending = queue.save('old', 1);
    version = 2; // 保存中に編集
    gate.resolve(2);

    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.savedVersion).toBe(1);
    expect(result.currentVersion).toBe(2);
  });

  it('編集が無ければ save() は true を返す', async () => {
    const queue = new SaveQueue<string>({
      persist: async () => 2,
      getVersion: () => 1,
      getLatest: () => 'v1',
    });
    const result = await queue.save('v1', 1);
    expect(result.ok).toBe(true);
  });

  it('保存に失敗したら save() は false を返す', async () => {
    const queue = new SaveQueue<string>({
      persist: async () => {
        throw new Error('409 conflict');
      },
      getVersion: () => 1,
      getLatest: () => 'v1',
    });
    const result = await queue.save('v1', 1);
    expect(result.ok).toBe(false);
  });

  it('saveLatest(): 保存中に編集されたら最新内容を保存し直してから true を返す', async () => {
    let version = 1;
    let latest = 'v1-content';
    const gates = [deferred<number | null>(), deferred<number | null>()];
    const persisted: string[] = [];
    let call = 0;
    const queue = new SaveQueue<string>({
      persist: (value) => {
        persisted.push(value);
        return gates[Math.min(call++, gates.length - 1)].promise;
      },
      getVersion: () => version,
      getLatest: () => latest,
    });

    const pending = queue.saveLatest();
    // 最初の保存が飛んだ後に編集する
    await Promise.resolve();
    version = 2;
    latest = 'v2-content';
    gates[0].resolve(2);

    // 2回目（最新内容の保存）が始まるのを待つ
    for (let i = 0; i < 20 && persisted.length < 2; i++) await Promise.resolve();
    gates[1].resolve(3);

    await expect(pending).resolves.toBe(true);
    // サーバーには最新内容（v2）が保存されていなければいけない
    expect(persisted).toEqual(['v1-content', 'v2-content']);
    expect(queue.savedVersion).toBe(2);
  });

  it('saveLatest(): 保存が失敗したら false を返す（発行を中断する信号）', async () => {
    const persist = vi.fn(async () => {
      throw new Error('network');
    });
    const queue = new SaveQueue<string>({
      persist,
      getVersion: () => 1,
      getLatest: () => 'v1',
    });
    await expect(queue.saveLatest()).resolves.toBe(false);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('saveLatest(): 既に保存済みなら保存を呼ばずに true を返す', async () => {
    const persist = vi.fn(async () => 2 as number | null);
    const queue = new SaveQueue<string>({
      persist,
      getVersion: () => 1,
      getLatest: () => 'v1',
    });
    await queue.save('v1', 1);
    persist.mockClear();
    await expect(queue.saveLatest()).resolves.toBe(true);
    expect(persist).not.toHaveBeenCalled();
  });

  it('発行の前提: saveLatest() が false の間は出力を進めないこと', async () => {
    // 旧フローの再現: save() の戻り値だけを見て進めると古い内容で発行する。
    // 新フローでは saveLatest() の true が必須条件になる。
    let version = 1;
    const gate = deferred<number | null>();
    const queue = new SaveQueue<string>({
      persist: () => gate.promise,
      getVersion: () => version,
      getLatest: () => 'v2',
    });

    const autoSave = queue.save('v1', 1);
    version = 2; // 保存中に編集
    gate.resolve(2);
    const autoResult = await autoSave;

    // 旧コードはここで true になり、そのまま発行していた
    expect(autoResult.ok).toBe(false);
  });

  it('saveLatest(): 最新内容が保存不可（数量エラー等）なら保存せず false', async () => {
    const persist = vi.fn(async () => 2 as number | null);
    const queue = new SaveQueue<{ quantity: string }>({
      persist,
      getVersion: () => 1,
      getLatest: () => ({ quantity: 'abc' }),
      validate: (v) => (Number.isNaN(Number(v.quantity)) ? 'bad quantity' : ''),
    });
    await expect(queue.saveLatest()).resolves.toBe(false);
    expect(persist).not.toHaveBeenCalled();
    expect(queue.lastError).toBe('bad quantity');
  });

  it('saveLatest(): 保存中に不正な数量へ編集されたら再保存せず false', async () => {
    let version = 1;
    let latest = { quantity: '1' };
    const gate = deferred<number | null>();
    const persisted: string[] = [];
    const queue = new SaveQueue<{ quantity: string }>({
      persist: async (v) => {
        persisted.push(v.quantity);
        await gate.promise;
        return 2;
      },
      getVersion: () => version,
      getLatest: () => latest,
      validate: (v) => (Number.isNaN(Number(v.quantity)) ? 'bad quantity' : ''),
    });

    const pending = queue.saveLatest();
    await Promise.resolve();
    version = 2;
    latest = { quantity: 'x' }; // 保存中に不正な数量へ編集
    gate.resolve(2);

    await expect(pending).resolves.toBe(false);
    expect(persisted).toEqual(['1']);
    expect(queue.lastError).toBe('bad quantity');
  });
});
