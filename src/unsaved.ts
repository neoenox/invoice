/** 画面を離れるときに使う確認文。 */
export const UNSAVED_LEAVE_MESSAGE = '保存していない変更があります。破棄して移動しますか？';

type DirtyCheck = () => boolean;

let dirtyCheck: DirtyCheck | null = null;

/** 未保存の変更を持つ画面が、その判定を登録する（アンマウント時に null で解除）。 */
export function registerUnsavedCheck(check: DirtyCheck | null): void {
  dirtyCheck = check;
}

/** 未保存の変更があるか。 */
export function hasUnsavedChanges(): boolean {
  return dirtyCheck?.() ?? false;
}

/** 画面を離れてよいか。未保存なら確認する。移動してよければ true。 */
export function canLeave(ask: (message: string) => boolean = (message) => window.confirm(message)): boolean {
  return !hasUnsavedChanges() || ask(UNSAVED_LEAVE_MESSAGE);
}
