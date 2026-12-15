import { describe, expect, it } from 'vitest';
import { isValidRegistrationNo } from '../shared/validate';

/**
 * 登録番号の検査用数字（P2-01）。法人番号は検査用数字1桁 + 基礎番号12桁で、
 * 検査用数字は基礎番号の最下位から奇数桁×1・偶数桁×2した積の桁和から求める。
 * 旧実装は末尾基準で先頭12桁を見ていたため、有効な番号を拒否していた。
 */
describe('isValidRegistrationNo（検査用数字は先頭1桁）', () => {
  it('従来拒否されていた有効な番号を受け付ける', () => {
    // 基礎番号 982642521100 の検査用数字は 2。
    expect(isValidRegistrationNo('T2982642521100')).toBe(true);
  });

  it('国税庁の計算例どおりの番号を受け付ける', () => {
    // 基礎番号 700110005901 の検査用数字は 8（国税庁「チェックデジットの計算」）。
    expect(isValidRegistrationNo('T8700110005901')).toBe(true);
    // 既存の保存データで使う番号も公式仕様で有効。
    expect(isValidRegistrationNo('T1234567890122')).toBe(true);
    // 国税庁法人番号 7000012050002。
    expect(isValidRegistrationNo('T7000012050002')).toBe(true);
  });

  it('合計を9で割った余りが0のとき、検査用数字は9になる', () => {
    // 基礎番号が全て0なら桁和は0で、9 - 0 = 9。
    expect(isValidRegistrationNo('T9000000000000')).toBe(true);
    expect(isValidRegistrationNo('T0000000000000')).toBe(false);
  });

  it('検査用数字が合わない番号を拒否する', () => {
    expect(isValidRegistrationNo('T0234567890122')).toBe(false);
    expect(isValidRegistrationNo('T1234567890123')).toBe(false);
    expect(isValidRegistrationNo('T8140000000009')).toBe(false);
  });

  it('形式が違う番号を拒否する', () => {
    expect(isValidRegistrationNo('1234567890122')).toBe(false);
    expect(isValidRegistrationNo('T123')).toBe(false);
    expect(isValidRegistrationNo('T12345678901224')).toBe(false);
    expect(isValidRegistrationNo('X1234567890122')).toBe(false);
    expect(isValidRegistrationNo('')).toBe(false);
  });
});
