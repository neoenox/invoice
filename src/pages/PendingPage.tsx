import { api } from '../api';

interface Props {
  email: string;
  onSignedOut: () => void;
}

/** 登録直後、管理者の承認待ちの画面。 */
export function PendingPage({ email, onSignedOut }: Props) {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="auth-brand">
          <span className="brand-mark">請</span>
          <span>承認待ち</span>
        </div>
        <p className="muted auth-lead">
          <strong>{email}</strong> で登録しました。管理者が承認すると、この画面からアプリを使えるようになります。
        </p>
        <p className="hint">承認されると、次のサインインからそのまま利用できます。この画面を再読み込みしてください。</p>
        <div className="form-actions">
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            再読み込み
          </button>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              await api.signOut().catch(() => undefined);
              onSignedOut();
            }}
          >
            サインアウト
          </button>
        </div>
      </div>
    </div>
  );
}
