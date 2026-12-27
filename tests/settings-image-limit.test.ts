import { describe, expect, it } from 'vitest';
import { imageSizeError, MAX_IMAGE_BYTES } from '../src/image-limit';

/**
 * 設定画面の画像上限を本番（Cloudflare Workers）の 200KB に合わせる。
 * 選んだ時点で保存を待たずにエラーを出すため、判定を純粋な関数にして確かめる。
 */
describe('設定画面の画像上限（200KB）', () => {
  it('上限は 200KB', () => {
    expect(MAX_IMAGE_BYTES).toBe(200 * 1024);
  });

  it('200KB ちょうどは通す', () => {
    expect(imageSizeError({ type: 'image/png', size: MAX_IMAGE_BYTES })).toBe('');
    expect(imageSizeError({ type: 'image/jpeg', size: 1024 })).toBe('');
  });

  it('200KB を1バイトでも超えたら、その場でエラーにする', () => {
    expect(imageSizeError({ type: 'image/png', size: MAX_IMAGE_BYTES + 1 })).toBe(
      '画像は200KB以下にしてください',
    );
    // 以前は 4MB まで通していたサイズも止める。
    expect(imageSizeError({ type: 'image/jpeg', size: 300 * 1024 })).toBe('画像は200KB以下にしてください');
  });

  it('PNG / JPEG 以外はファイル種別でエラーにする', () => {
    expect(imageSizeError({ type: 'image/gif', size: 1024 })).toBe(
      'PNGまたはJPEGの画像を選択してください',
    );
  });
});
