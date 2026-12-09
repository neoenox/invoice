import { useCallback, useEffect, useState } from 'react';
import { api, type AuditEntry } from '../api';

const ENTITY_LABELS: Record<string, string> = {
  invoice: '請求書',
  customer: '顧客',
  item: '品目',
  settings: '設定',
  user: 'ユーザー',
};

const ACTION_LABELS: Record<string, string> = {
  create: '作成',
  update: '更新',
  delete: '削除',
  duplicate: '複製',
  approve: '承認',
  'status:issued': '発行',
  'status:draft': '下書きに戻す',
};

function entityLabel(entry: AuditEntry): string {
  const label = ENTITY_LABELS[entry.entity] ?? entry.entity;
  const id = entry.entity_id ?? entry.invoice_id;
  return id ? `${label} #${id}` : label;
}

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

function formatAt(at: string): string {
  // ISO（UTC）をローカル時刻で読みやすくする。
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  return date.toLocaleString('ja-JP', { hour12: false });
}

/** 管理者向けの変更履歴。検索と CSV 出力（issue #21）。 */
export function AuditSection() {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (search: string) => {
    setLoading(true);
    setError('');
    try {
      const data = await api.listAudit(search);
      setRows(data.rows);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load('');
  }, [load]);

  const csvHref = `/api/audit/export${query ? `?q=${encodeURIComponent(query)}` : ''}`;

  return (
    <section className="card">
      <h2 className="card-title">変更履歴</h2>
      <p className="hint">
        設定・顧客・品目・請求書・ユーザーの変更を記録しています。各行は前の行のハッシュにつながっており、途中で書き換えると検証で分かります。
      </p>
      <form
        className="form-actions"
        onSubmit={(event) => {
          event.preventDefault();
          void load(query);
        }}
      >
        <input
          className="input"
          placeholder="操作・操作者・変更内容で検索"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button type="submit" className="btn" disabled={loading}>
          検索
        </button>
        <a className="btn" href={csvHref} download>
          CSV
        </a>
      </form>

      {error ? <p className="error">{error}</p> : null}
      {rows.length ? (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>日時</th>
                <th>操作者</th>
                <th>対象</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((entry) => (
                <tr key={entry.id}>
                  <td className="muted">{formatAt(entry.at)}</td>
                  <td className="muted">{entry.actor ?? '-'}</td>
                  <td>{entityLabel(entry)}</td>
                  <td>{actionLabel(entry.action)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">{loading ? '読み込み中…' : 'まだ記録はありません。'}</p>
      )}
    </section>
  );
}
