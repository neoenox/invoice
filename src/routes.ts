export type Route =
  | { name: 'list' }
  | { name: 'new' }
  | { name: 'invoice'; id: number }
  | { name: 'customers' }
  | { name: 'items' }
  | { name: 'settings' }
  | { name: 'account' }
  | { name: 'password' };

export function parseHash(hash: string): Route {
  const path = hash.replace(/^#/, '');
  if (path === '/invoices/new') return { name: 'new' };
  const invoice = /^\/invoices\/(\d+)$/.exec(path);
  if (invoice) return { name: 'invoice', id: Number(invoice[1]) };
  if (path === '/customers') return { name: 'customers' };
  if (path === '/items') return { name: 'items' };
  if (path === '/settings') return { name: 'settings' };
  if (path === '/account') return { name: 'account' };
  if (path === '/password') return { name: 'password' };
  return { name: 'list' };
}
