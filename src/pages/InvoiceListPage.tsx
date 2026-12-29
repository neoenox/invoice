import { useEffect, useState } from 'react';
import { formatDateJa, formatMoney } from '../../shared/calc';
import type { InvoiceSummary } from '../../shared/types';
import { api } from '../api';
import { downloadBlob } from '../download';

/** 1ページの件数（issue #112）。サーバーの既定と同じ。 */
const PAGE_SIZE = 50;

/** 削除後に表示するページ。いまのページに残りが無ければ1つ前へ戻す。 */
export function nextPageAfterDelete(page: number, remainingRows: number): number {
  return remainingRows <= 0 && page > 0 ? page - 1 : page;
}

export function InvoiceListPage({ go }: { go: (hash: string) => void }) {
  const [rows, setRows] = useState<InvoiceSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [templateExporting, setTemplateExporting] = useState(false);

  // 検索条件が変わったら1ページ目に戻す。
  useEffect(() => {
    setPage(0);
  }, [query, status]);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .listInvoices(query.trim(), status, { limit: PAGE_SIZE, offset: page * PAGE_SIZE })
        .then((data) => {
          if (!cancelled) {
            setRows(data.rows);
            setTotal(data.total);
            setError('');
          }
        })
        .catch((cause: Error) => !cancelled && setError(cause.message))
        .finally(() => !cancelled && setLoading(false));
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, status, page]);

  const duplicate = async (id: number) => {
    try {
      const copy = await api.duplicateInvoice(id);
      go(`#/invoices/${copy.id}`);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const remove = async (row: InvoiceSummary) => {
    if (!window.confirm(`請求書 ${row.number}（${row.customer_name || '宛名なし'}）を削除しますか？`)) return;
    try {
      await api.deleteInvoice(row.id);
      setRows((current) => current.filter((item) => item.id !== row.id));
      // 件数とページを合わせる（2ページ目の最後の1件を消すと、空のまま行き止まりになる）。
      setTotal((current) => Math.max(0, current - 1));
      const nextPage = nextPageAfterDelete(page, rows.length - 1);
      if (nextPage !== page) setPage(nextPage);
      setError('');
      setMessage(`${row.number} を削除しました`);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  /**
   * 発行済みの PDF を再ダウンロードする。下書きはここから発行させない
   * （PDF API は下書きを発行済みにするため）。下書きは編集画面で確認してもらう。
   */
  const download = async (row: InvoiceSummary) => {
    if (row.status !== 'issued') {
      go(`#/invoices/${row.id}`);
      return;
    }
    try {
      const { blob, filename } = await api.downloadPdf(row.id);
      downloadBlob(blob, filename);
      setRows((current) =>
        current.map((item) => (item.id === row.id ? { ...item, status: 'issued' } : item)),
      );
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  /** 請求書1件を Excel で落とす。状態は変えない（PDF と違って発行も保存もしない）。 */
  const downloadExcel = async (row: InvoiceSummary) => {
    try {
      const { blob, filename } = await api.downloadInvoiceXlsx(row.id);
      downloadBlob(blob, filename);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  /** 請求書テンプレート（空の請求書）を Excel で落とす。現在の設定が入る。 */
  const downloadTemplate = async () => {
    setError('');
    setTemplateExporting(true);
    try {
      const { blob, filename } = await api.downloadInvoiceTemplateXlsx();
      downloadBlob(blob, filename);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setTemplateExporting(false);
    }
  };

  const exportXlsx = async () => {
    setError('');
    setExporting(true);
    try {
      const { blob, filename } = await api.exportInvoicesXlsx(query.trim(), status);
      downloadBlob(blob, filename);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setExporting(false);
    }
  };

  /** 検索条件が入っているか（0件のとき「未作成」と「該当なし」を区別する）。 */
  const hasFilter = query.trim() !== '' || status !== '';
  const resetFilter = () => {
    setQuery('');
    setStatus('');
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>請求書</h1>
          <p className="muted">
            {rows.length} 件{hasFilter ? '（絞り込み中）' : ''}
          </p>
        </div>
        <div className="head-actions">
          <button
            type="button"
            className="btn"
            onClick={() => void downloadTemplate()}
            disabled={templateExporting}
            title="請求書テンプレートを Excel でダウンロード"
          >
            {templateExporting ? '出力中…' : 'テンプレート（Excel）'}
          </button>
          <button type="button" className="btn" onClick={() => void exportXlsx()} disabled={exporting || !rows.length}>
            {exporting ? '出力中…' : 'Excel出力'}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => go('#/invoices/new')}>
            ＋ 新規作成
          </button>
        </div>
      </header>

      <div className="toolbar">
        <label className="sr-only" htmlFor="invoice-search">
          請求書を検索
        </label>
        <input
          id="invoice-search"
          className="input search"
          placeholder="請求書番号・顧客名で検索"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <label className="sr-only" htmlFor="invoice-status">
          状態で絞り込む
        </label>
        <select
          id="invoice-status"
          className="input"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
        >
          <option value="">すべて</option>
          <option value="draft">下書き</option>
          <option value="issued">発行済み</option>
        </select>
      </div>

      {error && <p className="error">{error}</p>}
      {message && <p className="ok">{message}</p>}

      {!rows.length && !loading && (
        <div className="card">
          {hasFilter ? (
            <div className="empty-state">
              <div className="icon">?</div>
              <div className="title">検索条件に一致する請求書がありません</div>
              <div className="desc">検索語や状態の絞り込みを変えるか、条件を解除してください。</div>
              <button type="button" className="btn" onClick={resetFilter}>
                条件を解除
              </button>
            </div>
          ) : (
            <div className="empty-state">
              <div className="icon">＋</div>
              <div className="title">まだ請求書がありません</div>
              <div className="desc">
                右上の「＋ 新規作成」から作成できます。顧客と品目を登録しておくと、入力が数タップで済みます。
              </div>
              <button type="button" className="btn btn-primary" onClick={() => go('#/invoices/new')}>
                ＋ 新規作成
              </button>
            </div>
          )}
        </div>
      )}

      {rows.length > 0 && (
      <div className="table-scroll">
      <table className="table invoice-table">
        <thead>
          <tr>
            <th>請求書番号</th>
            <th>顧客</th>
            <th>発行日</th>
            <th>支払期限</th>
            <th className="num">金額（税込）</th>
            <th>状態</th>
            <th className="actions">操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td data-label="請求書番号">
                <a className="link" href={`#/invoices/${row.id}`}>
                  {row.number}
                </a>
              </td>
              <td data-label="顧客">{row.customer_name || <span className="muted">（宛名なし）</span>}</td>
              <td data-label="発行日">{formatDateJa(row.issue_date)}</td>
              <td data-label="支払期限">{formatDateJa(row.due_date)}</td>
              <td className="num" data-label="金額（税込）">
                ¥{formatMoney(row.total)}
              </td>
              <td data-label="状態">
                <span className={row.status === 'issued' ? 'badge badge-issued' : 'badge'}>
                  {row.status === 'issued' ? '発行済み' : '下書き'}
                </span>
              </td>
              <td className="actions" data-label="操作">
                {row.status === 'issued' ? (
                  <button
                    type="button"
                    className="btn btn-small"
                    title="発行済みの PDF を再ダウンロード"
                    onClick={() => void download(row)}
                  >
                    PDF再出力
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-small"
                    title="編集画面で内容を確認してから発行します"
                    onClick={() => go(`#/invoices/${row.id}`)}
                  >
                    開いて確認
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-small"
                  title="請求書を Excel でダウンロード"
                  onClick={() => void downloadExcel(row)}
                >
                  Excel
                </button>
                <button type="button" className="btn btn-small" onClick={() => duplicate(row.id)}>
                  複製
                </button>
                {/* 発行済みは証憑なので消せない（訂正は複製。issue #119）。
                    サーバーも 409 で拒否するが、押せないようにしておく。 */}
                {row.status !== 'issued' && (
                  <button type="button" className="btn btn-small btn-danger" onClick={() => remove(row)}>
                    削除
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {/* ページ送り（issue #112）。1ページに収まるときは出さない。 */}
      {total > PAGE_SIZE && (
        <div className="pager">
          <span className="muted">
            全 {total} 件中 {page * PAGE_SIZE + 1}–{Math.min(total, (page + 1) * PAGE_SIZE)} 件
          </span>
          <button
            type="button"
            className="btn btn-small"
            disabled={page === 0}
            onClick={() => setPage((current) => Math.max(0, current - 1))}
          >
            前へ
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={(page + 1) * PAGE_SIZE >= total}
            onClick={() => setPage((current) => current + 1)}
          >
            次へ
          </button>
        </div>
      )}
      </div>
      )}
    </div>
  );
}
