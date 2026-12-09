import { PasswordField } from '../components/PasswordField';

interface Props {
  onNeedSignUp: () => void;
}

/** `?auth=...` のエラーコードを日本語メッセージにする。 */
function messageFor(code: string | null): string {
  switch (code) {
    case 'login-failed':
      return 'メールアドレスまたはパスワードが違います。';
    case 'signup-exists':
      return 'このメールアドレスは登録済みです。サインインしてください。';
    case 'signup-weak':
      return 'パスワードは12文字以上で、メールアドレスを含まないものにしてください。';
    case 'signup-token':
      return '最初の登録には初期設定用のURL（トークン付き）が必要です。';
    case 'signup-email':
      return 'メールアドレスを確認してください。';
    case 'signup-error':
      return '登録できませんでした。時間をおいて再度お試しください。';
    default:
      return '';
  }
}

/**
 * サインイン。
 *
 * ブラウザのパスワード保存（Chrome / Safari / Edge）が働くよう、fetch ではなく
 * 通常のフォーム送信でサーバーへ送り、サーバーが Cookie を付けて 303 で戻す。
 */
export function SignInPage({ onNeedSignUp }: Props) {
  const error = messageFor(new URLSearchParams(window.location.search).get('auth'));

  return (
    <div className="auth-wrap">
      <form className="auth-card" method="post" action="/api/auth/login">
        <div className="auth-brand">
          <span className="brand-mark">請</span>
          <span>請求書アプリ</span>
        </div>
        <p className="muted auth-lead">メールアドレスとパスワードでサインインします。</p>

        <div className="field">
          <label htmlFor="signin-email">メールアドレス</label>
          <input
            id="signin-email"
            className="input"
            type="email"
            name="email"
            autoComplete="username"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            required
          />
        </div>

        <PasswordField
          id="signin-password"
          name="password"
          label="パスワード"
          autoComplete="current-password"
        />

        {error ? <p className="error">{error}</p> : null}

        <button type="submit" className="btn btn-primary auth-submit">
          サインイン
        </button>

        <p className="hint">
          アカウントをお持ちでない方は{' '}
          <button type="button" className="link-button" onClick={onNeedSignUp}>
            新規登録
          </button>
          （管理者の承認が必要です）
        </p>
      </form>
    </div>
  );
}
