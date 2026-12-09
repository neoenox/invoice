import { useState } from 'react';
import { api, ApiError } from '../api';
import { PasswordField } from '../components/PasswordField';

interface Props {
  token: string;
  onSignedIn: () => void;
  onNeedSignIn: () => void;
}

export function SignUpPage({ token, onSignedIn, onNeedSignIn }: Props) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (password !== confirm) {
      setError('確認用パスワードが一致しません');
      return;
    }
    setBusy(true);
    try {
      await api.signUp(email, password, token);
      onSignedIn();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '登録できませんでした');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-brand">
          <span className="brand-mark">請</span>
          <span>初回登録</span>
        </div>
        <p className="muted auth-lead">
          管理者から許可されたメールアドレスで登録できます。パスワードはご自身で決めてください。
        </p>

        {token ? (
          <p className="ok">初期設定用トークンつきで開いています（管理者として登録されます）。</p>
        ) : (
          <p className="hint">
            まだ許可されていない場合は、管理者にこのメールアドレスの追加を依頼してください。
          </p>
        )}

        <div className="field">
          <label htmlFor="signup-email">メールアドレス</label>
          <input
            id="signup-email"
            className="input"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </div>
        <PasswordField
          id="signup-password"
          label="パスワード"
          autoComplete="new-password"
          minLength={12}
          value={password}
          onChange={setPassword}
          hint="12文字以上。メールアドレスを含むものは使えません。"
        />
        <PasswordField
          id="signup-confirm"
          label="パスワード（確認）"
          autoComplete="new-password"
          minLength={12}
          value={confirm}
          onChange={setConfirm}
        />

        {error ? <p className="error">{error}</p> : null}

        <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
          {busy ? '登録中…' : '登録する'}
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
