import { describe, expect, it } from 'vitest';
import { createLeaveGuard } from '../src/leave-guard';
import { SaveQueue } from '../src/save-queue';

/**
 * サイドバーで移動するときは、自動保存のデバウンスを待たずに保存を確定し、
 * 保存が終わってから移動する。失敗したら移動しない（画面にエラーを出す）。
 */
describe('サイドバー移動前の保存確定（leave-guard）', () => {
  it('登録が無ければそのまま移動する', async () => {
    const guard = createLeaveGuard();
    const events: string[] = [];
    await guard.navigate(() => events.push('move'));
    expect(events).toEqual(['move']);
  });

  it('保存が終わってから移動する（待たずに移動しない）', async () => {
    const guard = createLeaveGuard();
    const events: string[] = [];
    guard.register(async () => {
      events.push('save-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push('save-end');
      return true;
    });

    const result = await guard.navigate(() => events.push('move'));

    expect(result).toBe(true);
    expect(events).toEqual(['save-start', 'save-end', 'move']);
  });

  it('保存に失敗したら移動しない', async () => {
    const guard = createLeaveGuard();
    const events: string[] = [];
    guard.register(async () => {
      events.push('save-failed');
      return false;
    });

    const result = await guard.navigate(() => events.push('move'));

    expect(result).toBe(false);
    expect(events).toEqual(['save-failed']);
  });

  it('自動保存の待ち（デバウンス）中でも saveLatest で保存を確定してから移動する', async () => {
    let saved = 0;
    const queue = new SaveQueue<{ note: string }>({
      persist: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        saved += 1;
        return saved;
      },
      getVersion: () => 1,
      getLatest: () => ({ note: '未保存の編集' }),
    });
    const guard = createLeaveGuard();
    const events: string[] = [];
    guard.register(async () => {
      const ok = await queue.saveLatest();
      if (ok) events.push('saved');
      return ok;
    });

    await guard.navigate(() => events.push('move'));

    expect(saved).toBe(1);
    expect(events).toEqual(['saved', 'move']);
  });
});
