/**
 * 設定画面で選んだ画像の上限。
 *
 * 本番（Cloudflare Workers）の上限 200KB に画面を合わせる（環境で出し分けしない）。
 * 選んだ時点でエラーを出し、保存を待たずに分かるようにする。
 */
export const MAX_IMAGE_BYTES = 200 * 1024;

/** 画像ファイルがだめな理由。問題なければ空文字。 */
export function imageSizeError(file: { type: string; size: number }): string {
  if (!/^image\/(png|jpeg)$/.test(file.type)) return 'PNGまたはJPEGの画像を選択してください';
  if (file.size > MAX_IMAGE_BYTES) return '画像は200KB以下にしてください';
  return '';
}
