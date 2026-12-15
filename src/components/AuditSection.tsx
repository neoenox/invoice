import { useCallback, useEffect, useState } from 'react';
import { api, type AuditEntry, type SystemHealth } from '../api';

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
  const [health, setHealth] = useState<SystemHealth | null>(null);
  const [healthError, setHealthError] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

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

  const loadHealth = useCallback(async () => {
    try {
      setHealth(await api.getSystemHealth());
    } catch {
      // ローカル版など未対応の環境では、状態欄を出さずに履歴だけを見せる。
      setHealth(null);
    }
  }, []);

  useEffect(() => {
    void load('');
    void loadHealth();
  }, [load, loadHealth]);

  const repair = useCallback(async () => {
    setBusy(true);
    setMessage('');
    setHealthError('');
    try {
      const result = await api.repairAudit();
      if (result.brokenId != null) {
        setHealthError(`壊れた監査行（${result.brokenId}）があるため直せませんでした。`);
      } else if ((result.audit.legacyIds ?? []).length) {
        setHealthError('直せなかった旧形式の行が残っています。');
      } else {
        setMessage(result.repaired ? `${result.repaired}行を直しました。` : '直す行はありませんでした。');
      }
      await loadHealth();
    } catch (cause) {
      setHealthError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }, [loadHealth]);

  const cleanupPdfs = useCallback(async () => {
    setBusy(true);
    setMessage('');
    setHealthError('');
    try {
      // 状態欄で見たキーだけを渡す。渡さない呼び出しはサーバー側で受け付けない。
      const result = await api.cleanupOrphanPdfs(health?.orphanPdfs ?? []);
      setMessage(result.deleted.length ? `${result.deleted.length}件を削除しました。` : '削除するファイルはありませんでした。');
      await loadHealth();
    } catch (cause) {
      setHealthError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }, [health, loadHealth]);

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

      {health ? (
      <div className="health-box">
          {health.audit.supported ? (
            health.audit.brokenId != null ? (
              <p className="error">監査ログに壊れた行があります（行 {health.audit.brokenId}）。直す前に管理者に確認してください。</p>
            ) : (health.audit.legacyIds ?? []).length ? (
              <p className="hint health-line">
                旧形式の監査行が {(health.audit.legacyIds ?? []).length} 件あります。この行は対象IDの書き換えを検出できません。
                <button type="button" className="btn btn-small" onClick={() => void repair()} disabled={busy}>
                  旧形式を直す
                </button>
              </p>
            ) : (
              <p className="hint">監査ログの状態: 問題ありません。</p>
            )
          ) : (
            <p className="hint">監査ログの状態: {health.audit.detail ?? 'この環境では利用できません。'}</p>
          )}
          {health.orphanPdfError ? (
            <p className="hint">残ったPDFを確認できませんでした: {health.orphanPdfError}</p>
          ) : health.orphanPdfs.length ? (
            <p className="hint health-line">
              使われていない発行済みPDFが {health.orphanPdfs.length} 件残っています。
              <button type="button" className="btn btn-small" onClick={() => void cleanupPdfs()} disabled={busy}>
                残ったファイルを削除
              </button>
            </p>
          ) : null}
          {healthError ? <p className="error">{healthError}</p> : null}
          {message ? <p className="ok">{message}</p> : null}
        </div>
      ) : null}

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
