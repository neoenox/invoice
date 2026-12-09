import { useEffect, useState } from 'react';
import { api } from '../api';
import { PasswordField } from '../components/PasswordField';

export function AccountPage() {
  const [email, setEmail] = useState('');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .getAccount()
      .then((account) => setEmail(account.email))
      .catch((cause: Error) => setError(cause.message));
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setMessage('');
    if (next !== confirm) {
      setError('確認用パスワードが一致しません');
      return;
    }
    setSaving(true);
    try {
      await api.changePassword(current, next);
      setCurrent('');
      setNext('');
      setConfirm('');
      setMessage('パスワードを変更しました');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="page">
      <h1 className="page-title">アカウント</h1>

      <section className="card">
        <div className="field">
          <label htmlFor="account-email">メールアドレス</label>
          <input id="account-email" className="input" value={email} readOnly />
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn"
            onClick={async () => {
              await api.signOut().catch(() => undefined);
              window.location.reload();
            }}
          >
            サインアウト
          </button>
        </div>
      </section>

      <section className="card">
        <h2 className="card-title">パスワードの変更</h2>
        <form onSubmit={submit}>
          <PasswordField
            id="current"
            label="現在のパスワード"
            autoComplete="current-password"
            value={current}
            onChange={setCurrent}
          />
          <PasswordField
            id="next"
            label="新しいパスワード"
            autoComplete="new-password"
            minLength={12}
            value={next}
            onChange={setNext}
            hint="12文字以上。メールアドレスを含むものは使えません。"
          />
          <PasswordField
            id="confirm"
            label="新しいパスワード（確認）"
            autoComplete="new-password"
            minLength={12}
            value={confirm}
            onChange={setConfirm}
          />
          {error ? <p className="error">{error}</p> : null}
          {message ? <p className="ok">{message}</p> : null}
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? '変更中…' : '変更する'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
