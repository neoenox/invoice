/** Excel が数式の先頭文字とみなす記号。引用符で囲んでも中の数式は評価されるため、別途無害化する。 */
const FORMULA_LEAD = /^[=+\-@\t\r]/;

/**
 * CSV の1セル分をエスケープする。
 * 文字列の先頭が数式記号なら `'` を前置して数式化を防ぎ、その後カンマ・引用符・改行を含むときだけ引用する。
 * 数値は負の数や金額を壊さないよう対象外。
 */
export function csvCell(value: string | number): string {
  const isText = typeof value === 'string';
  let text = String(value);
  if (isText && FORMULA_LEAD.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
