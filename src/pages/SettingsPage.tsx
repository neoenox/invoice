import { useEffect, useState } from 'react';
import type { Settings } from '../../shared/types';
import { api } from '../api';
import { imageSizeError } from '../image-limit';

type EditableKey = 'company_name' | 'address' | 'tel' | 'email' | 'registration_no' | 'bank_info' | 'default_note';

/** 未保存判定に使う編集可能な項目（画像は別途 logoData などで見る）。 */
const EDITABLE_KEYS: EditableKey[] = [
  'company_name',
  'address',
  'tel',
  'email',
  'registration_no',
  'bank_info',
  'default_note',
];

export function SettingsPage() {
  const [settings, setSettings] = useState<Settings | null>(null);
  /** 読み込み時（または直前の保存時）の値。これと違うときだけ未保存とみなす。 */
  const [original, setOriginal] = useState<Settings | null>(null);
  const [logoData, setLogoData] = useState<string | null>(null);
  const [hankoData, setHankoData] = useState<string | null>(null);
  const [logoCleared, setLogoCleared] = useState(false);
  const [hankoCleared, setHankoCleared] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    api
      .getSettings()
      .then((value) => {
        setSettings(value);
        setOriginal(value);
      })
      .catch((cause: Error) => setError(cause.message));
  }, []);

  /**
   * 未保存の変更があるか。
   * 画像の選択・削除も保存対象なので、判定に含める（早期 return より前で使うため関数にまとめる）。
   */
  const hasUnsavedChanges =
    settings !== null &&
    original !== null &&
    (logoData !== null ||
      hankoData !== null ||
      logoCleared ||
      hankoCleared ||
      settings.show_net_amount !== original.show_net_amount ||
      settings.show_issue_date !== original.show_issue_date ||
      settings.show_due_date !== original.show_due_date ||
      EDITABLE_KEYS.some((key) => settings[key] !== original[key]));

  /** 未保存のままタブを閉じようとしたら確認する（issue #110）。 */
  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUnsavedChanges]);

  if (!settings) {
    return (
      <div className="page">
        {error ? <p className="error">{error}</p> : <p className="muted">読み込み中…</p>}
      </div>
    );
  }

  const patch = (key: EditableKey, value: string) => {
    setSettings({ ...settings, [key]: value });
    setMessage('');
  };

  const readImage = (file: File | undefined, target: 'logo' | 'hanko') => {
    if (!file) return;
    const problem = imageSizeError(file);
    if (problem) {
      setError(problem);
      setMessage('');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result);
      if (target === 'logo') {
        setLogoData(result);
        setLogoCleared(false);
      } else {
        setHankoData(result);
        setHankoCleared(false);
      }
      setError('');
      setMessage('');
    };
    reader.readAsDataURL(file);
  };

  const save = async () => {
    setError('');
    setMessage('');
    setSaving(true);
    const body: Record<string, unknown> = {
      company_name: settings.company_name,
      address: settings.address,
      tel: settings.tel,
      email: settings.email,
      registration_no: settings.registration_no,
      bank_info: settings.bank_info,
      default_note: settings.default_note,
      show_net_amount: settings.show_net_amount,
      show_issue_date: settings.show_issue_date,
      show_due_date: settings.show_due_date,
    };
    if (logoData) body.logo_data_url = logoData;
    else if (logoCleared) body.logo_data_url = null;
    if (hankoData) body.hanko_data_url = hankoData;
    else if (hankoCleared) body.hanko_data_url = null;

    try {
      const updated = await api.saveSettings(body);
      setSettings(updated);
      setOriginal(updated);
      setLogoData(null);
      setHankoData(null);
      setLogoCleared(false);
      setHankoCleared(false);
      setMessage('設定を保存しました');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const dirty = hasUnsavedChanges;
  const saveDisabled = !dirty || saving;

  const logoSrc = logoData ?? (!logoCleared && settings.logo_file ? `/assets/${settings.logo_file}` : null);
  const hankoSrc = hankoData ?? (!hankoCleared && settings.hanko_file ? `/assets/${settings.hanko_file}` : null);

  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <h1>設定</h1>
          <p className="muted">発行元の情報は請求書の右上に、振込先と備考は下部にそのまま印刷されます。</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={save} disabled={saveDisabled}>
          {saving ? '保存中…' : '保存'}
        </button>
      </header>

      {error && <p className="error">{error}</p>}
      {message && <p className="ok">{message}</p>}

      <fieldset className="settings-form" disabled={saving}>
      <section className="section">
        <h2>発行元</h2>
        <div className="form-row">
          <label className="field grow">
            <span>会社名・氏名 *</span>
            <input
              className="input"
              value={settings.company_name}
              onChange={(event) => patch('company_name', event.target.value)}
            />
          </label>
          <label className="field field-fixed">
            <span>登録番号（インボイス）</span>
            <input
              className="input"
              placeholder="T1234567890122"
              value={settings.registration_no}
              onChange={(event) => patch('registration_no', event.target.value)}
            />
          </label>
          <p className="hint">
            「T」+ 13桁。未登録（免税事業者など）なら空欄にすると、帳票に登録番号を表示しません。
          </p>
        </div>
        <label className="field">
          <span>住所</span>
          <input className="input" value={settings.address} onChange={(event) => patch('address', event.target.value)} />
        </label>
        <div className="form-row">
          <label className="field grow">
            <span>電話</span>
            <input className="input" value={settings.tel} onChange={(event) => patch('tel', event.target.value)} />
          </label>
          <label className="field grow">
            <span>メール</span>
            <input className="input" value={settings.email} onChange={(event) => patch('email', event.target.value)} />
          </label>
        </div>
        <p className="hint">登録番号を空にすると、請求書に登録番号を表示しません。</p>
      </section>

      <section className="section">
        <h2>ロゴ・印影</h2>
        <div className="form-row">
          <div className="field grow">
            <span>ロゴ（PNG/JPEG、200KB以下）</span>
            <div className="asset-row">
              {logoSrc ? <img className="asset-preview" src={logoSrc} alt="ロゴ" /> : <div className="asset-empty">未設定</div>}
              <input
                type="file"
                accept="image/png,image/jpeg"
                onChange={(event) => readImage(event.target.files?.[0], 'logo')}
              />
              {logoSrc && (
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => {
                    setLogoData(null);
                    setLogoCleared(true);
                    setMessage('');
                  }}
                >
                  削除
                </button>
              )}
            </div>
          </div>
          <div className="field grow">
            <span>印影（透過PNG推奨、200KB以下）</span>
            <div className="asset-row">
              {hankoSrc ? <img className="asset-preview" src={hankoSrc} alt="印影" /> : <div className="asset-empty">未設定</div>}
              <input
                type="file"
                accept="image/png,image/jpeg"
                onChange={(event) => readImage(event.target.files?.[0], 'hanko')}
              />
              {hankoSrc && (
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => {
                    setHankoData(null);
                    setHankoCleared(true);
                    setMessage('');
                  }}
                >
                  削除
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      <section className="section">
        <h2>帳票の表示</h2>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.show_net_amount === 1}
            onChange={(event) => {
              setSettings({ ...settings, show_net_amount: event.target.checked ? 1 : 0 });
              setMessage('');
            }}
          />
          ご請求金額に税抜金額も並べて表示する
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.show_issue_date === 1}
            onChange={(event) => {
              setSettings({ ...settings, show_issue_date: event.target.checked ? 1 : 0 });
              setMessage('');
            }}
          />
          発行日を表示する
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.show_due_date === 1}
            onChange={(event) => {
              setSettings({ ...settings, show_due_date: event.target.checked ? 1 : 0 });
              setMessage('');
            }}
          />
          支払期限を表示する
        </label>
        <p className="hint">
          オフにすると、帳票（PDF・Excel）に発行日・支払期限の行を出しません。
          発行済みの PDF は発行時の内容のままなので、この設定を変えても変わりません。
        </p>
      </section>

      <section className="section">
        <h2>振込先・備考</h2>
        <label className="field">
          <span>振込先</span>
          <textarea
            className="input textarea"
            rows={2}
            value={settings.bank_info}
            onChange={(event) => patch('bank_info', event.target.value)}
          />
        </label>
        <label className="field">
          <span>備考の初期値（新しい請求書に自動で入ります）</span>
          <textarea
            className="input textarea"
            rows={3}
            value={settings.default_note}
            onChange={(event) => patch('default_note', event.target.value)}
          />
        </label>
      </section>
      </fieldset>

      {/* 画面下部からも保存できるようにする（追従バー）。 */}
      <div className="settings-savebar">
        <span className={dirty ? 'settings-savebar-state dirty' : 'settings-savebar-state'} aria-live="polite">
          {dirty ? '未保存の変更があります' : '変更はありません'}
        </span>
        <button type="button" className="btn btn-primary" onClick={save} disabled={saveDisabled}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </div>
  );
}
