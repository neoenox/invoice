import { afterEach, describe, expect, it } from 'vitest';
import { canLeave, hasUnsavedChanges, registerUnsavedCheck } from '../src/unsaved';

afterEach(() => {
  registerUnsavedCheck(null);
});

describe('未保存の変更があるときの離脱警告', () => {
  it('未保存の変更がなければ、確認せず離れてよい', () => {
    registerUnsavedCheck(() => false);
    const ask = () => {
      throw new Error('確認が出てしまった');
    };
    expect(canLeave(ask)).toBe(true);
  });

  it('未保存の変更があれば、確認が出て、キャンセルすると離れない', () => {
    registerUnsavedCheck(() => true);
    const ask = () => false;
    expect(canLeave(ask)).toBe(false);
    expect(hasUnsavedChanges()).toBe(true);
  });

  it('未保存の変更があれば、確認で OK を選ぶと離れてよい', () => {
    registerUnsavedCheck(() => true);
    expect(canLeave(() => true)).toBe(true);
  });

  it('登録を解除すると、未保存の変更はないとみなす', () => {
    registerUnsavedCheck(() => true);
    registerUnsavedCheck(null);
    expect(hasUnsavedChanges()).toBe(false);
    expect(canLeave(() => false)).toBe(true);
  });
});
