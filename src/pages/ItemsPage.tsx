import { useEffect, useState } from 'react';
import { formatMoney } from '../../shared/calc';
import type { Item } from '../../shared/types';
import { api } from '../api';

const TAX_RATES = [10, 8, 0];

interface ItemForm {
  name: string;
  unit: string;
  unit_price: string;
  tax_rate: number;
}

const EMPTY: ItemForm = { name: '', unit: '', unit_price: '', tax_rate: 10 };

export function ItemsPage() {
  const [rows, setRows] = useState<Item[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<ItemForm>(EMPTY);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = () => {
    api
      .listItems(includeArchived)
      .then(setRows)
      .catch((cause: Error) => setError(cause.message));
  };

  useEffect(load, [includeArchived]);

  const startNew = () => {
    setEditingId(null);
    setForm(EMPTY);
    setMessage('');
  };

  const startEdit = (item: Item) => {
    setEditingId(item.id);
    setForm({
      name: item.name,
      unit: item.unit,
      unit_price: String(item.unit_price),
      tax_rate: item.tax_rate,
    });
    setMessage('');
  };

  const submit = async () => {
    setError('');
    try {
      const body = {
        name: form.name.trim(),
        unit: form.unit,
        unit_price: Math.max(0, Math.trunc(Number(form.unit_price) || 0)),
        tax_rate: form.tax_rate,
      };
      if (editingId === null) {
        await api.createItem(body);
        setMessage('品目を追加しました');
        setForm(EMPTY);
      } else {
        await api.updateItem(editingId, body);
        setMessage('品目を更新しました');
      }
      load();
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const toggleArchive = async (item: Item) => {
    try {
      await api.updateItem(item.id, { is_archived: item.is_archived ? 0 : 1 });
      load();
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>品目</h1>
          <p className="muted">請求書の明細で品目名を選ぶと、単価・単位・税率が入ります。</p>
        </div>
        <button type="button" className="btn" onClick={startNew}>
          ＋ 新規
        </button>
      </header>

      <div className="two-pane">
        <div className="pane">
          <div className="toolbar">
            <label className="check">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(event) => setIncludeArchived(event.target.checked)}
              />
              アーカイブも表示
            </label>
          </div>
          {!rows.length && (
            <div className="card">
              <div className="empty-state">
                <div className="icon">＋</div>
                <div className="title">品目がまだありません</div>
                <div className="desc">よく使う項目を登録すると、明細入力を選ぶだけで済みます。</div>
              </div>
            </div>
          )}

          {rows.length > 0 && (
          <div className="table-scroll">
          <table className="table compact">
            <thead>
              <tr>
                <th>品目名</th>
                <th>単位</th>
                <th className="num">単価</th>
                <th>税率</th>
                <th>状態</th>
                <th className="actions">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr key={item.id} className={item.is_archived ? 'archived' : ''}>
                  <td>{item.name}</td>
                  <td>{item.unit}</td>
                  <td className="num">¥{formatMoney(item.unit_price)}</td>
                  <td>{item.tax_rate === 0 ? '非課税' : `${item.tax_rate}%`}</td>
                  <td>{item.is_archived ? 'アーカイブ' : '有効'}</td>
                  <td className="actions">
                    <button type="button" className="btn btn-small" onClick={() => startEdit(item)}>
                      編集
                    </button>
                    <button type="button" className="btn btn-small" onClick={() => toggleArchive(item)}>
                      {item.is_archived ? '復帰' : 'アーカイブ'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          )}
        </div>

        <div className="pane form-pane">
          <h2>{editingId === null ? '品目を追加' : '品目を編集'}</h2>
          {error && <p className="error">{error}</p>}
          {message && <p className="ok">{message}</p>}
          <label className="field">
            <span>品目名 *</span>
            <input className="input" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
          </label>
          <div className="form-row">
            <label className="field">
              <span>単位</span>
              <input className="input" value={form.unit} onChange={(event) => setForm({ ...form, unit: event.target.value })} />
            </label>
            <label className="field grow">
              <span>単価（円）</span>
              <input
                className="input"
                inputMode="numeric"
                value={form.unit_price}
                onChange={(event) => setForm({ ...form, unit_price: event.target.value.replace(/[^\d]/g, '') })}
              />
            </label>
            <label className="field">
              <span>税率</span>
              <select
                className="input"
                value={form.tax_rate}
                onChange={(event) => setForm({ ...form, tax_rate: Number(event.target.value) })}
              >
                {TAX_RATES.map((rate) => (
                  <option key={rate} value={rate}>
                    {rate === 0 ? '非課税' : `${rate}%`}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="form-actions">
            <button type="button" className="btn btn-primary" onClick={submit} disabled={!form.name.trim()}>
              {editingId === null ? '追加' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
