/**
 * 画面の移動（サイドバー）の前に、編集画面の保存を確定させるためのガード。
 *
 * 編集画面が `register` で「移動前に保存する処理」を登録する。
 * ガードが `false` を返したら（保存失敗・入力エラー）、移動しない。
 */
export type LeaveHandler = () => Promise<boolean>;

export interface LeaveGuard {
  register: (handler: LeaveHandler | null) => void;
  /** 登録された処理が成功したら `go` を実行して移動する。 */
  navigate: (go: () => void) => Promise<boolean>;
}

export function createLeaveGuard(): LeaveGuard {
  let handler: LeaveHandler | null = null;
  return {
    register(next) {
      handler = next;
    },
    async navigate(go) {
      const current = handler;
      if (current) {
        const ok = await current();
        if (!ok) return false;
      }
      go();
      return true;
    },
  };
}
