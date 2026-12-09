import { useState } from 'react';
import { api, ApiError } from '../api';
import { PasswordField } from '../components/PasswordField';

interface Props {
  onSignedIn: () => void;
  onNeedSignUp: () => void;
  /** 初回登録の案内を出すか（まだユーザーがいない場合） */
  showSignUp: boolean;
}

export function SignInPage({ onSignedIn, onNeedSignUp, showSignUp }: Props) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      await api.signIn(email, password);
      onSignedIn();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'サインインできませんでした');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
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
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </div>
        <PasswordField
          id="signin-password"
          label="パスワード"
          autoComplete="current-password"
          value={password}
          onChange={setPassword}
        />

        {error ? <p className="error">{error}</p> : null}

        <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
          {busy ? 'サインイン中…' : 'サインイン'}
        </button>

        {showSignUp ? (
          <p className="hint">
            アカウントがまだありません。{' '}
            <button type="button" className="link-button" onClick={onNeedSignUp}>
              初回登録へ
            </button>
          </p>
        ) : null}
      </form>
    </div>
  );
}
