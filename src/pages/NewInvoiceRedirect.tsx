import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

export function NewInvoiceRedirect({ go }: { go: (hash: string) => void }) {
  const [error, setError] = useState('');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api
      .createInvoice()
      .then((invoice) => go(`#/invoices/${invoice.id}`))
      .catch((cause: Error) => setError(cause.message));
  }, [go]);

  return (
    <div className="page">
      <p className="muted">新しい請求書を作成しています…</p>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
