import { useCallback, useEffect, useState } from 'react';
import { api, type AllowedEmail, type AppUser, type UserRole } from '../api';
import { PasswordField } from '../components/PasswordField';

export function AccountPage() {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRole>('user');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);

  const [users, setUsers] = useState<AppUser[]>([]);
  const [me, setMe] = useState<number | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [allowed, setAllowed] = useState<AllowedEmail[]>([]);
  const [newEmail, setNewEmail] = useState('');
  const [userError, setUserError] = useState('');
  const [userMessage, setUserMessage] = useState('');
  const [adding, setAdding] = useState(false);

  const loadUsers = useCallback(async () => {
    try {
      const list = await api.listUsers();
      setUsers(list.users);
      setMe(list.me);
      setIsAdmin(list.isAdmin);
      if (list.isAdmin) {
        const emails = await api.listAllowedEmails();
        setAllowed(emails.emails);
      }
    } catch (cause) {
      setUserError((cause as Error).message);
    }
  }, []);

  useEffect(() => {
    api
      .getAccount()
      .then((account) => {
        setEmail(account.email);
        setRole(account.role);
      })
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

  const allow = async (event: React.FormEvent) => {
    event.preventDefault();
    setUserError('');
    setUserMessage('');
    setAdding(true);
    try {
      const result = await api.addAllowedEmail(newEmail);
      setAllowed(result.emails);
      setUserMessage(`${newEmail} を許可しました。本人がそのアドレスで新規登録してください。`);
      setNewEmail('');
    } catch (cause) {
      setUserError((cause as Error).message);
    } finally {
      setAdding(false);
    }
  };

  const unallow = async (entry: AllowedEmail) => {
    setUserError('');
    setUserMessage('');
    try {
      const result = await api.removeAllowedEmail(entry.email);
      setAllowed(result.emails);
    } catch (cause) {
      setUserError((cause as Error).message);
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
        <p className="hint">
          権限: <strong>{role === 'admin' ? '管理者' : '一般ユーザー'}</strong>
          {role === 'admin'
            ? '（ユーザーの許可・削除、会社情報の変更ができます）'
            : '（請求書の作成・編集ができます）'}
        </p>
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

      {isAdmin ? (
        <>
          <section className="card">
            <h2 className="card-title">ログインを許可するメールアドレス</h2>
            <p className="hint">
              ここに追加したアドレスだけが、自分で新規登録できます（パスワードは本人が決めます）。
              登録が済むと一覧から自動で消えます。
            </p>

            {allowed.length ? (
              <table className="table">
                <thead>
                  <tr>
                    <th>メールアドレス</th>
                    <th>追加日</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {allowed.map((entry) => (
                    <tr key={entry.email}>
                      <td>{entry.email}</td>
                      <td className="muted">{entry.created_at.slice(0, 10)}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-small btn-danger"
                          onClick={() => void unallow(entry)}
                        >
                          取消
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="muted">許可済みのメールアドレスはありません。</p>
            )}

            <form onSubmit={allow}>
              <div className="form-row">
                <div className="field">
                  <label htmlFor="allowed-email">追加するメールアドレス</label>
                  <input
                    id="allowed-email"
                    className="input"
                    type="email"
                    autoComplete="off"
                    value={newEmail}
                    onChange={(event) => setNewEmail(event.target.value)}
                    required
                  />
                </div>
              </div>
              {userError ? <p className="error">{userError}</p> : null}
              {userMessage ? <p className="ok">{userMessage}</p> : null}
              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={adding}>
                  {adding ? '追加中…' : '許可する'}
                </button>
              </div>
            </form>
          </section>

          <section className="card">
            <h2 className="card-title">登録済みユーザー</h2>
            <table className="table">
              <thead>
                <tr>
                  <th>メールアドレス</th>
                  <th>権限</th>
                  <th>登録日</th>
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
                    <td className="muted">{user.role === 'admin' ? '管理者' : '一般'}</td>
                    <td className="muted">{user.created_at.slice(0, 10)}</td>
                    <td>
                      {user.id === me ? null : (
                        <button
                          type="button"
                          className="btn btn-small btn-danger"
                          onClick={() => void removeUser(user)}
                        >
                          削除
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      ) : null}
    </div>
  );
}
