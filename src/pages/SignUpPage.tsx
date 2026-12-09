import { useState } from 'react';
import { PasswordField } from '../components/PasswordField';

interface Props {
  token: string;
  onNeedSignIn: () => void;
}

/** `?auth=signup-*` のエラーコードを日本語メッセージにする。 */
function messageFor(code: string | null): string {
  switch (code) {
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
 * 新規登録。
 *
 * サインインと同じく、ブラウザのパスワード保存が働くよう通常のフォーム送信で送る。
 * 確認用パスワードの一致だけは送信前にクライアントで確認する。
 */
export function SignUpPage({ token, onNeedSignIn }: Props) {
  const [error, setError] = useState(() => messageFor(new URLSearchParams(window.location.search).get('auth')));

  const checkConfirm = (event: React.FormEvent<HTMLFormElement>) => {
    const form = event.currentTarget;
    const password = (form.elements.namedItem('password') as HTMLInputElement | null)?.value ?? '';
    const confirm = (form.elements.namedItem('confirm') as HTMLInputElement | null)?.value ?? '';
    if (password !== confirm) {
      event.preventDefault();
      setError('確認用パスワードが一致しません');
    }
  };

  return (
    <div className="auth-wrap">
      <form className="auth-card" method="post" action="/api/auth/signup" onSubmit={checkConfirm}>
        <div className="auth-brand">
          <span className="brand-mark">請</span>
          <span>新規登録</span>
        </div>
        <p className="muted auth-lead">
          メールアドレスとパスワードを登録すると、管理者の承認待ちになります。承認されるとアプリを使えます。
        </p>

        {token ? <input type="hidden" name="token" value={token} /> : null}

        {token ? (
          <p className="ok">初期設定用トークンつきで開いています（管理者として登録されます）。</p>
        ) : (
          <p className="hint">承認されると、次回のサインインからそのまま使えます。</p>
        )}

        <div className="field">
          <label htmlFor="signup-email">メールアドレス</label>
          <input
            id="signup-email"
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
          id="signup-password"
          name="password"
          label="パスワード"
          autoComplete="new-password"
          minLength={12}
          hint="12文字以上。メールアドレスを含むものは使えません。"
        />

        <PasswordField
          id="signup-confirm"
          name="confirm"
          label="パスワード（確認）"
          autoComplete="new-password"
          minLength={12}
        />

        {error ? <p className="error">{error}</p> : null}

        <button type="submit" className="btn btn-primary auth-submit">
          登録する
        </button>

        <p className="hint">
          登録済みの場合は{' '}
          <button type="button" className="link-button" onClick={onNeedSignIn}>
            サインイン
          </button>
        </p>
      </form>
    </div>
  );
}
