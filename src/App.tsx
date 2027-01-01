import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { api } from './api';
import type { Route } from './routes';
import { parseHash } from './routes';
import { AccountPage } from './pages/AccountPage';
import { CustomersPage } from './pages/CustomersPage';
import { InvoiceEditorPage } from './pages/InvoiceEditorPage';
import { InvoiceListPage } from './pages/InvoiceListPage';
import { ItemsPage } from './pages/ItemsPage';
import { SettingsPage } from './pages/SettingsPage';
import { PasswordPage } from './pages/PasswordPage';
import { PendingPage } from './pages/PendingPage';
import { SignInPage } from './pages/SignInPage';
import { SignUpPage } from './pages/SignUpPage';
import { NewInvoiceRedirect } from './pages/NewInvoiceRedirect';
import { createLeaveGuard } from './leave-guard';

const NAV = [
  { hash: '#/invoices', label: '請求書', match: ['list', 'invoice', 'new'] },
  { hash: '#/customers', label: '顧客', match: ['customers'] },
  { hash: '#/items', label: '品目', match: ['items'] },
  { hash: '#/settings', label: '設定', match: ['settings'] },
];

type AuthState =
  | { phase: 'loading' }
  | { phase: 'out'; hasUser: boolean; token: string; mode: 'signin' | 'signup' }
  | { phase: 'in'; email: string; role: 'admin' | 'user'; status: 'active' | 'pending' };

/** 初回登録用トークン（?token=... で渡される）。 */
function readSetupToken(): string {
  return new URLSearchParams(window.location.search).get('token') ?? '';
}

/** トークンは使い捨て。読み取ったら URL（履歴・Referer）に残さない。ハッシュはそのまま。 */
function forgetSetupToken(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('token')) return;
  url.searchParams.delete('token');
  window.history.replaceState(
    window.history.state,
    '',
    `${url.pathname}${url.search}${url.hash}`,
  );
}

export function App() {
  const [auth, setAuth] = useState<AuthState>({ phase: 'loading' });
  const [setupToken] = useState(readSetupToken);
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));

  // トークンは state に取ったので、URL（履歴・Referer）からは消す。
  useEffect(() => {
    forgetSetupToken();
  }, []);

  const refresh = useCallback(async () => {
    try {
      const status = await api.authStatus();
      if (status.signedIn && status.email) {
        setAuth({
          phase: 'in',
          email: status.email,
          role: status.role ?? 'user',
          status: status.status ?? 'active',
        });
        return;
      }
      const mode = status.hasUser ? 'signin' : 'signup';
      setAuth({ phase: 'out', hasUser: status.hasUser, token: setupToken, mode });
    } catch {
      setAuth({ phase: 'out', hasUser: true, token: setupToken, mode: 'signin' });
    }
  }, [setupToken]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  useEffect(() => {
    const onUnauthorized = () => void refresh();
    window.addEventListener('invoice:unauthorized', onUnauthorized);
    return () => window.removeEventListener('invoice:unauthorized', onUnauthorized);
  }, [refresh]);

  const go = useCallback((hash: string) => {
    window.location.hash = hash;
  }, []);

  // 編集画面の未保存の変更を、サイドバーで移動する前に保存し終える（保存失敗なら移動しない）。
  const leaveGuardRef = useRef<ReturnType<typeof createLeaveGuard> | null>(null);
  if (!leaveGuardRef.current) leaveGuardRef.current = createLeaveGuard();
  const leaveGuard = leaveGuardRef.current;
  const navigateFromSidebar = (hash: string) => {
    void leaveGuard.navigate(() => {
      window.location.hash = hash;
    });
  };
  const onLinkClick = (hash: string) => (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateFromSidebar(hash);
  };

  if (auth.phase === 'loading') {
    return <div className="auth-wrap muted">読み込み中…</div>;
  }

  if (auth.phase === 'in' && auth.status === 'pending') {
    return <PendingPage email={auth.email} onSignedOut={() => void refresh()} />;
  }

  if (auth.phase === 'out') {
    if (auth.mode === 'signup') {
      return (
        <SignUpPage token={auth.token} onNeedSignIn={() => setAuth({ ...auth, mode: 'signin' })} />
      );
    }
    return (
      <SignInPage onNeedSignUp={() => setAuth({ ...auth, mode: 'signup' })} />
    );
  }

  const isEditor = route.name === 'invoice';

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">請</span>
          <span className="brand-text">請求書</span>
        </div>
        <nav className="nav">
          {NAV.map((item) => (
            <a
              key={item.hash}
              href={item.hash}
              className={item.match.includes(route.name) ? 'active' : ''}
              onClick={onLinkClick(item.hash)}
            >
              {item.label}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <a className="sidebar-user" href="#/account" title="アカウント設定" onClick={onLinkClick('#/account')}>
            <span className="avatar">{auth.email.slice(0, 1)}</span>
            <span className="who">{auth.email}</span>
          </a>
          <button
            type="button"
            onClick={() => {
              // 編集画面の未保存の変更は、サイドバーの移動と同じく保存し終えてからサインアウトする。
              void leaveGuard.navigate(() => {
                void (async () => {
                  await api.signOut().catch(() => undefined);
                  void refresh();
                })();
              });
            }}
          >
            サインアウト
          </button>
        </div>
      </aside>
      <main className={isEditor ? 'main main-editor' : 'main'}>
        {route.name === 'list' && <InvoiceListPage go={go} />}
        {route.name === 'new' && <NewInvoiceRedirect go={go} />}
        {route.name === 'invoice' && (
          <InvoiceEditorPage key={route.id} id={route.id} registerLeaveGuard={leaveGuard.register} />
        )}
        {route.name === 'customers' && <CustomersPage />}
        {route.name === 'items' && <ItemsPage />}
        {route.name === 'settings' && <SettingsPage />}
        {route.name === 'account' && <AccountPage />}
        {route.name === 'password' && <PasswordPage />}
      </main>
    </div>
  );
}
