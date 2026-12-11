import { useEffect, useState } from 'react';
import { formatMoney } from '../../shared/calc';
import type { Item } from '../../shared/types';
import { TAX_CATEGORIES } from '../../shared/validate';
import { api } from '../api';

const TAX_RATES = [10, 8, 0];

interface ItemForm {
  name: string;
  unit: string;
  unit_price: string;
  tax_rate: number;
  tax_category: string;
}

const EMPTY: ItemForm = { name: '', unit: '', unit_price: '', tax_rate: 10, tax_category: '' };

/** 入力が編集開始時の値（新規なら空）から変わったか。 */
function isDirty(form: ItemForm, baseline: ItemForm): boolean {
  return (
    form.name !== baseline.name ||
    form.unit !== baseline.unit ||
    form.unit_price !== baseline.unit_price ||
    form.tax_rate !== baseline.tax_rate ||
    form.tax_category !== baseline.tax_category
  );
}

export function ItemsPage() {
  const [rows, setRows] = useState<Item[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<ItemForm>(EMPTY);
  /** 編集開始時の値。dirty 判定と「入力中の内容を破棄しますか？」の要否に使う。 */
  const [baseline, setBaseline] = useState<ItemForm>(EMPTY);
  /** 狭い画面では一覧とフォームを切り替える（広い画面では常に両方表示）。 */
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = () => {
    api
      .listItems(includeArchived)
      .then(setRows)
      .catch((cause: Error) => setError(cause.message));
  };

  useEffect(load, [includeArchived]);

  const dirty = isDirty(form, baseline);

  const startNew = () => {
    if (dirty && !window.confirm('入力中の内容を破棄しますか？')) return;
    setEditingId(null);
    setForm(EMPTY);
    setBaseline(EMPTY);
    setMessage('');
    setShowForm(true);
  };

  const startEdit = (item: Item) => {
    if (dirty && !window.confirm('入力中の内容を破棄しますか？')) return;
    const next: ItemForm = {
      name: item.name,
      unit: item.unit,
      unit_price: String(item.unit_price),
      tax_rate: item.tax_rate,
      tax_category: item.tax_category ?? '',
    };
    setEditingId(item.id);
    setForm(next);
    setBaseline(next);
    setMessage('');
    setShowForm(true);
  };

  /** 入力を捨てて一覧に戻る（狭い画面でフォームから抜ける唯一の道）。 */
  const cancel = () => {
    if (dirty && !window.confirm('入力中の内容を破棄しますか？')) return;
    setEditingId(null);
    setForm(EMPTY);
    setBaseline(EMPTY);
    setShowForm(false);
  };

  const submit = async () => {
    setError('');
    try {
      const body = {
        name: form.name.trim(),
        unit: form.unit,
        unit_price: Math.max(0, Math.trunc(Number(form.unit_price) || 0)),
        tax_rate: form.tax_rate,
        // 税区分は 0% のときだけ送る（8/10% は空に揃える）。
        tax_category: form.tax_rate === 0 ? form.tax_category : '',
      };
      if (editingId === null) {
        await api.createItem(body);
      } else {
        await api.updateItem(editingId, body);
      }
      setEditingId(null);
      setForm(EMPTY);
      setBaseline(EMPTY);
      setMessage('保存しました');
      setShowForm(false);
      load();
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const toggleArchive = async (item: Item) => {
    try {
      await api.updateItem(item.id, { is_archived: item.is_archived ? 0 : 1 });
      setError('');
      setMessage(item.is_archived ? '復帰しました' : 'アーカイブしました');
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
        <button type="button" className="btn" data-testid="item-new" onClick={startNew}>
          ＋ 新規
        </button>
      </header>

      <div className={showForm ? 'two-pane show-form' : 'two-pane'}>
        <div className="pane list-pane" data-testid="item-list">
          {message && <p className="ok">{message}</p>}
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
                  <td>{item.tax_rate === 0 ? item.tax_category || '非課税' : `${item.tax_rate}%`}</td>
                  <td>{item.is_archived ? 'アーカイブ' : '有効'}</td>
                  <td className="actions">
                    <button
                      type="button"
                      className="btn btn-small"
                      data-testid="item-edit"
                      onClick={() => startEdit(item)}
                    >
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

        <div className="pane form-pane" data-testid="item-form">
          <div className="form-head">
            <h2 id="item-form-title">{editingId === null ? '新規品目' : `品目を編集: ${form.name}`}</h2>
            <button type="button" className="btn btn-small form-back" data-testid="item-cancel" onClick={cancel}>
              キャンセル
            </button>
          </div>
          {error && <p className="error">{error}</p>}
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
          {form.tax_rate === 0 && (
            <label className="field">
              <span>税区分</span>
              <select
                className="input"
                value={form.tax_category || '非課税'}
                onChange={(event) => setForm({ ...form, tax_category: event.target.value })}
              >
                {TAX_CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {category}
                  </option>
                ))}
              </select>
            </label>
          )}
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
