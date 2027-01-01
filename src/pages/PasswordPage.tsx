import { useState } from 'react';
import { api } from '../api';
import { PasswordField } from '../components/PasswordField';

/** 自分のパスワードを変更する専用画面。 */
export function PasswordPage() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);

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
      <h1 className="page-title">パスワード変更</h1>

      <section className="card">
        <p className="hint">
          現在のパスワードと、新しいパスワードを入力します。変更すると、他の端末のサインインは解除されます。
        </p>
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
            <a className="btn" href="#/account">
              アカウントへ戻る
            </a>
          </div>
        </form>
      </section>
    </div>
  );
}
