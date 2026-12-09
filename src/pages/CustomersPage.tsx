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

export function CustomersPage() {
  const [rows, setRows] = useState<Customer[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<CustomerSnapshot>(EMPTY);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = () => {
    api
      .listCustomers(includeArchived)
      .then(setRows)
      .catch((cause: Error) => setError(cause.message));
  };

  useEffect(load, [includeArchived]);

  const startNew = () => {
    setEditingId(null);
    setForm(EMPTY);
    setMessage('');
  };

  const startEdit = (customer: Customer) => {
    setEditingId(customer.id);
    setForm({
      name: customer.name,
      department: customer.department,
      honorific: customer.honorific,
      postal_code: customer.postal_code,
      address: customer.address,
      email: customer.email,
    });
    setMessage('');
  };

  const submit = async () => {
    setError('');
    try {
      if (editingId === null) {
        await api.createCustomer(form);
        setMessage('顧客を追加しました');
        setForm(EMPTY);
      } else {
        await api.updateCustomer(editingId, form);
        setMessage('顧客を更新しました');
      }
      load();
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const toggleArchive = async (customer: Customer) => {
    try {
      await api.updateCustomer(customer.id, { is_archived: customer.is_archived ? 0 : 1 });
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
                    <button type="button" className="btn btn-small" onClick={() => startEdit(customer)}>
                      編集
                    </button>
                    <button type="button" className="btn btn-small" onClick={() => toggleArchive(customer)}>
                      {customer.is_archived ? '復帰' : 'アーカイブ'}
                    </button>
                  </td>
                </tr>
              ))}
              {!rows.length && (
                <tr>
                  <td colSpan={4}>
                    <div className="empty-state">
                      <div className="icon">＋</div>
                      <div className="title">顧客がまだありません</div>
                      <div className="desc">取引先を登録すると、請求書の宛名入力が不要になります。</div>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
        </div>

        <div className="pane form-pane">
          <h2>{editingId === null ? '顧客を追加' : '顧客を編集'}</h2>
          {error && <p className="error">{error}</p>}
          {message && <p className="ok">{message}</p>}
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
