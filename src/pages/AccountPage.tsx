import { useCallback, useEffect, useState } from 'react';
import { api, type AppUser, type UserRole } from '../api';
import { AuditSection } from '../components/AuditSection';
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
  const [userError, setUserError] = useState('');
  const [userMessage, setUserMessage] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);

  const loadUsers = useCallback(async () => {
    try {
      const list = await api.listUsers();
      setUsers(list.users);
      setMe(list.me);
      setIsAdmin(list.isAdmin);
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

  const approve = async (user: AppUser, asAdmin = false) => {
    setUserError('');
    setUserMessage('');
    setBusyId(user.id);
    try {
      const list = await api.approveUser(user.id, asAdmin ? 'admin' : 'user');
      setUsers(list.users);
      setUserMessage(`${user.email} を承認しました（${asAdmin ? '管理者' : '一般ユーザー'}）`);
    } catch (cause) {
      setUserError((cause as Error).message);
    } finally {
      setBusyId(null);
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

  const pending = users.filter((user) => user.status === 'pending');
  const active = users.filter((user) => user.status !== 'pending');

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
            ? '（ユーザーの承認・削除、会社情報の変更ができます）'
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
            <h2 className="card-title">承認待ちのユーザー</h2>
            <p className="hint">
              新規登録した人はここに並びます。承認すると、その人はサインインしてアプリを使えるようになります。
            </p>

            {pending.length ? (
              <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>メールアドレス</th>
                    <th>登録日</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {pending.map((user) => (
                    <tr key={user.id}>
                      <td>{user.email}</td>
                      <td className="muted">{user.created_at.slice(0, 10)}</td>
                      <td className="actions">
                        <button
                          type="button"
                          className="btn btn-small btn-primary"
                          disabled={busyId === user.id}
                          onClick={() => void approve(user)}
                        >
                          承認
                        </button>
                        <button
                          type="button"
                          className="btn btn-small"
                          disabled={busyId === user.id}
                          onClick={() => void approve(user, true)}
                        >
                          管理者として承認
                        </button>
                        <button
                          type="button"
                          className="btn btn-small btn-danger"
                          onClick={() => void removeUser(user)}
                        >
                          拒否
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            ) : (
              <p className="muted">承認待ちのユーザーはいません。</p>
            )}
          </section>

          <section className="card">
            <h2 className="card-title">利用中のユーザー</h2>
            <div className="table-scroll">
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
                {active.map((user) => (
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
            </div>
            {userError ? <p className="error">{userError}</p> : null}
            {userMessage ? <p className="ok">{userMessage}</p> : null}
          </section>

          <AuditSection />
        </>
      ) : null}
    </div>
  );
}
