import { useCallback, useEffect, useState } from 'react';
import type { Route } from './routes';
import { parseHash } from './routes';
import { CustomersPage } from './pages/CustomersPage';
import { InvoiceEditorPage } from './pages/InvoiceEditorPage';
import { InvoiceListPage } from './pages/InvoiceListPage';
import { ItemsPage } from './pages/ItemsPage';
import { SettingsPage } from './pages/SettingsPage';
import { NewInvoiceRedirect } from './pages/NewInvoiceRedirect';

const NAV = [
  { hash: '#/invoices', label: '請求書', match: ['list', 'invoice', 'new'] },
  { hash: '#/customers', label: '顧客', match: ['customers'] },
  { hash: '#/items', label: '品目', match: ['items'] },
  { hash: '#/settings', label: '設定', match: ['settings'] },
];

export function App() {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));

  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  const go = useCallback((hash: string) => {
    window.location.hash = hash;
  }, []);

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
            >
              {item.label}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">ローカル専用</div>
      </aside>
      <main className={isEditor ? 'main main-editor' : 'main'}>
        {route.name === 'list' && <InvoiceListPage go={go} />}
        {route.name === 'new' && <NewInvoiceRedirect go={go} />}
        {route.name === 'invoice' && <InvoiceEditorPage key={route.id} id={route.id} />}
        {route.name === 'customers' && <CustomersPage />}
        {route.name === 'items' && <ItemsPage />}
        {route.name === 'settings' && <SettingsPage />}
      </main>
    </div>
  );
}
