import { useEffect, useState } from 'react';
import type { Customer, CustomerSnapshot } from '../../shared/types';
import { api } from '../api';

const EMPTY: CustomerSnapshot = {
  name: '',
  department: '',
  honorific: '御中',
  postal_code: '',
  address: '',
  email: '',
};

/** 入力が編集開始時の値（新規なら空）から変わったか。 */
function isDirty(form: CustomerSnapshot, baseline: CustomerSnapshot): boolean {
  return (Object.keys(baseline) as (keyof CustomerSnapshot)[]).some((key) => form[key] !== baseline[key]);
}

export function CustomersPage() {
  const [rows, setRows] = useState<Customer[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<CustomerSnapshot>(EMPTY);
  /** 編集開始時の値。dirty 判定と「入力中の内容を破棄しますか？」の要否に使う。 */
  const [baseline, setBaseline] = useState<CustomerSnapshot>(EMPTY);
  /** 狭い画面では一覧とフォームを切り替える（広い画面では常に両方表示）。 */
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = () => {
    api
      .listCustomers(includeArchived)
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

  const startEdit = (customer: Customer) => {
    if (dirty && !window.confirm('入力中の内容を破棄しますか？')) return;
    const next: CustomerSnapshot = {
      name: customer.name,
      department: customer.department,
      honorific: customer.honorific,
      postal_code: customer.postal_code,
      address: customer.address,
      email: customer.email,
    };
    setEditingId(customer.id);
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
      if (editingId === null) {
        await api.createCustomer(form);
      } else {
        await api.updateCustomer(editingId, form);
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

  const toggleArchive = async (customer: Customer) => {
    try {
      await api.updateCustomer(customer.id, { is_archived: customer.is_archived ? 0 : 1 });
      setError('');
      setMessage(customer.is_archived ? '復帰しました' : 'アーカイブしました');
      load();
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>顧客</h1>
          <p className="muted">請求書の宛先として選択できます。</p>
        </div>
        <button type="button" className="btn" data-testid="customer-new" onClick={startNew}>
          ＋ 新規
        </button>
      </header>

      <div className={showForm ? 'two-pane show-form' : 'two-pane'}>
        <div className="pane list-pane" data-testid="customer-list">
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
                <div className="title">顧客がまだありません</div>
                <div className="desc">取引先を登録すると、請求書の宛名入力が不要になります。</div>
              </div>
            </div>
          )}

          {rows.length > 0 && (
          <div className="table-scroll">
          <table className="table compact">
            <thead>
              <tr>
                <th>顧客名</th>
                <th>部署・担当</th>
                <th>状態</th>
                <th className="actions">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((customer) => (
                <tr key={customer.id} className={customer.is_archived ? 'archived' : ''}>
                  <td>
                    <button type="button" className="link-button" onClick={() => startEdit(customer)}>
                      {customer.name}
                    </button>
                    <div className="sub">{customer.address}</div>
                  </td>
                  <td>{customer.department}</td>
                  <td>{customer.is_archived ? 'アーカイブ' : '有効'}</td>
                  <td className="actions">
                    <button
                      type="button"
                      className="btn btn-small"
                      data-testid="customer-edit"
                      onClick={() => startEdit(customer)}
                    >
                      編集
                    </button>
                    <button type="button" className="btn btn-small" onClick={() => toggleArchive(customer)}>
                      {customer.is_archived ? '復帰' : 'アーカイブ'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          )}
        </div>

        <div className="pane form-pane" data-testid="customer-form">
          <div className="form-head">
            <h2 id="customer-form-title">
              {editingId === null ? '新規顧客' : `顧客を編集: ${form.name}`}
            </h2>
            <button type="button" className="btn btn-small form-back" data-testid="customer-cancel" onClick={cancel}>
              キャンセル
            </button>
          </div>
          {error && <p className="error">{error}</p>}
          <label className="field">
            <span>顧客名 *</span>
            <input className="input" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
          </label>
          <label className="field">
            <span>部署・担当者</span>
            <input
              className="input"
              value={form.department}
              onChange={(event) => setForm({ ...form, department: event.target.value })}
            />
          </label>
          <label className="field">
            <span>敬称</span>
            <select
              className="input"
              value={form.honorific}
              onChange={(event) => setForm({ ...form, honorific: event.target.value })}
            >
              <option value="御中">御中</option>
              <option value="様">様</option>
            </select>
          </label>
          <label className="field">
            <span>郵便番号</span>
            <input
              className="input"
              value={form.postal_code}
              onChange={(event) => setForm({ ...form, postal_code: event.target.value })}
            />
          </label>
          <label className="field">
            <span>住所</span>
            <input
              className="input"
              value={form.address}
              onChange={(event) => setForm({ ...form, address: event.target.value })}
            />
          </label>
          <label className="field">
            <span>メール</span>
            <input
              className="input"
              value={form.email}
              onChange={(event) => setForm({ ...form, email: event.target.value })}
            />
          </label>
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
