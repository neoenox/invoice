import { useCallback, useEffect, useState } from 'react';
import { api, type AppUser } from '../api';
import { PasswordField } from '../components/PasswordField';

export function AccountPage() {
  const [email, setEmail] = useState('');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);

  const [users, setUsers] = useState<AppUser[]>([]);
  const [me, setMe] = useState<number | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [userError, setUserError] = useState('');
  const [userMessage, setUserMessage] = useState('');
  const [adding, setAdding] = useState(false);

  const loadUsers = useCallback(async () => {
    try {
      const list = await api.listUsers();
      setUsers(list.users);
      setMe(list.me);
    } catch (cause) {
      setUserError((cause as Error).message);
    }
  }, []);

  useEffect(() => {
    api
      .getAccount()
      .then((account) => setEmail(account.email))
      .catch((cause: Error) => setError(cause.message));
    void loadUsers();
  }, [loadUsers]);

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

  const addUser = async (event: React.FormEvent) => {
    event.preventDefault();
    setUserError('');
    setUserMessage('');
    setAdding(true);
    try {
      const list = await api.createUser(newEmail, newPassword);
      setUsers(list.users);
      setUserMessage(`${newEmail} を追加しました。この初期パスワードを本人に伝えてください。`);
      setNewEmail('');
      setNewPassword('');
    } catch (cause) {
      setUserError((cause as Error).message);
    } finally {
      setAdding(false);
    }
  };

  const removeUser = async (user: AppUser) => {
    if (!window.confirm(`${user.email} を削除しますか？`)) return;
    setUserError('');
    setUserMessage('');
    try {
      const list = await api.deleteUser(user.id);
      setUsers(list.users);
      setUserMessage(`${user.email} を削除しました`);
    } catch (cause) {
      setUserError((cause as Error).message);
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

      <section className="card">
        <h2 className="card-title">ユーザー（管理者）</h2>
        <p className="hint">
          ログインできる人を追加します。追加した人には初期パスワードを伝え、本人がこの画面で変更してください。
          データ（請求書・顧客・設定）は全員で共有します。
        </p>

        <table className="table">
          <thead>
            <tr>
              <th>メールアドレス</th>
              <th>追加日</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id}>
                <td>
                  {user.email}
                  {user.id === me ? <span className="badge">自分</span> : null}
                </td>
                <td className="muted">{user.created_at.slice(0, 10)}</td>
                <td>
                  {user.id === me ? null : (
                    <button type="button" className="btn btn-small btn-danger" onClick={() => void removeUser(user)}>
                      削除
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <form onSubmit={addUser}>
          <div className="form-row">
            <div className="field">
              <label htmlFor="new-user-email">追加するメールアドレス</label>
              <input
                id="new-user-email"
                className="input"
                type="email"
                autoComplete="off"
                value={newEmail}
                onChange={(event) => setNewEmail(event.target.value)}
                required
              />
            </div>
            <PasswordField
              id="new-user-password"
              label="初期パスワード"
              autoComplete="new-password"
              minLength={12}
              value={newPassword}
              onChange={setNewPassword}
            />
          </div>
          {userError ? <p className="error">{userError}</p> : null}
          {userMessage ? <p className="ok">{userMessage}</p> : null}
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={adding}>
              {adding ? '追加中…' : 'ユーザーを追加'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
