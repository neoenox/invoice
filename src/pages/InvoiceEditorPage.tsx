import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { formatDateJa, formatMoney, lineAmount, parseQuantity } from '../../shared/calc';
import type { Customer, Item, Settings } from '../../shared/types';
import { MAX_LINES, TAX_CATEGORIES } from '../../shared/validate';
import { api } from '../api';
import { downloadBlob } from '../download';
import { SaveQueue } from '../save-queue';
import { PreviewPane } from '../components/PreviewPane';
import {
  draftTotals,
  emptyLine,
  invalidQuantityLines,
  reorderLines,
  sortLinesByTradedAt,
  toDraft,
  toPayload,
  type Draft,
  type DraftLine,
} from '../draft';

const HONORIFICS = ['御中', '様'];
const TAX_RATES = [10, 8, 0];

/** 税率セレクトの表示（入れ子の三項を避ける）。 */
function taxRateOptionLabel(rate: number): string {
  if (rate === 8) return '8%（軽減）';
  if (rate === 0) return '0%（非課税など）';
  return `${rate}%`;
}
/** 入力/プレビューの並び順（←→ と Home / End の移動先に使う）。 */
const PANES = ['form', 'preview'] as const;
/** 明細の入力欄の種類（Enter での移動先とフォーカスに使う）。 */
type LineField = 'traded_at' | 'name' | 'quantity' | 'unit' | 'unit_price';
type Pane = (typeof PANES)[number];
/** ダイアログ内で Tab 移動の対象になる要素（無効化されたものは除く）。 */
const FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 数量が読めない行をユーザーに伝える（index は 0 始まり）。 */
function quantityErrorMessage(index: number): string {
  return `数量は数字（小数3桁まで）で入力してください（${index + 1}行目）`;
}

/** 保存の状態は読み上げ対象にする（自動保存なので、目で追えない利用者にも伝える）。 */
function SaveState({ state, savedAt, unsaved }: { state: string; savedAt: string; unsaved: boolean }) {
  let text = '';
  if (state === 'saving') text = '保存中…';
  else if (state === 'error') text = '保存に失敗しました';
  else if (state === 'invalid') text = '未保存（数量を確認）';
  else if (unsaved) text = '未保存';
  else if (state === 'saved') text = `保存済み ${savedAt}`;
  return (
    <span className={state === 'error' || state === 'invalid' ? 'save-state error' : 'save-state'} aria-live="polite">
      {text}
    </span>
  );
}

export function InvoiceEditorPage({
  id,
  registerLeaveGuard,
}: {
  id: number;
  /** サイドバーで移動する前に呼ばれる。保存が済んだら true、失敗したら false。 */
  registerLeaveGuard: (handler: (() => Promise<boolean>) | null) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [html, setHtml] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saveState, setSaveState] = useState('idle');
  const [savedAt, setSavedAt] = useState('');
  /** 入力が変わってから保存が終わるまでの間 true（離脱警告と「未保存」表示に使う）。 */
  const [unsaved, setUnsaved] = useState(false);
  const [exporting, setExporting] = useState(false);
  /** Excel 出力中。PDF の `exporting` とは別に持つ（確認ダイアログの状態と混ぜない）。 */
  const [exportingExcel, setExportingExcel] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const pdfButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const formTabRef = useRef<HTMLButtonElement>(null);
  const previewTabRef = useRef<HTMLButtonElement>(null);
  /** スマホ幅で「入力」と「プレビュー」を切り替える（PCでは常に両方表示）。 */
  const [pane, setPane] = useState<Pane>('form');
  /** ドラッグ中の行（0 始まり）。ドラッグしていないときは null。 */
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  /** ドロップ先の行（0 始まり）。離したらその位置へ移動する。 */
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const skipSave = useRef(true);
  const draftRef = useRef<Draft | null>(null);
  draftRef.current = draft;
  /** サーバーが返した最新の revision（楽観ロック用）。 */
  const revisionRef = useRef<number | null>(null);
  /**
   * 入力が変わった回数。保存の完了時に「まだ最新の内容か」を判定する（issue #74）。
   * 保存中に編集されたら、古い保存の完了で「保存済み」にしてはいけない。
   */
  const draftVersionRef = useRef(0);
  /** 自動保存を1本ずつ直列に流す（古い内容が新しい内容を上書きするのを防ぐ）。 */
  const saveQueueRef = useRef<SaveQueue<Draft> | null>(null);
  if (!saveQueueRef.current) {
    saveQueueRef.current = new SaveQueue<Draft>({
      persist: async (value) => {
        const saved = await api.saveInvoice(id, toPayload(value), revisionRef.current);
        revisionRef.current = saved.revision ?? revisionRef.current;
        return saved.revision ?? null;
      },
      getVersion: () => draftVersionRef.current,
      getLatest: () => draftRef.current as Draft,
      // 不正な数量を 0 で上書き保存しない。最新内容が不正なら発行/Excel を止める。
      validate: (value) => {
        const invalid = invalidQuantityLines(value);
        return invalid.length ? quantityErrorMessage(invalid[0]!) : '';
      },
    });
  }
  const saveQueue = saveQueueRef.current;

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getInvoice(id), api.listCustomers(), api.listItems(), api.getSettings()])
      .then(([invoice, customerList, itemList, settingsValue]) => {
        if (cancelled) return;
        revisionRef.current = invoice.revision ?? null;
        setDraft(toDraft(invoice));
        setCustomers(customerList);
        setItems(itemList);
        setSettings(settingsValue);
      })
      .catch((cause: Error) => !cancelled && setError(cause.message));
    return () => {
      cancelled = true;
    };
  }, [id]);

  /**
   * 保存はキュー（{@link SaveQueue}）で直列化する。同時に走るのは1本だけなので、
   * 先に飛んだ古い保存が後から着地して新しい内容を上書きすることはない。
   * revision は実行時に読む（直前の保存で更新された値を使う）。
   * 完了時は開始時の版と比べ、古ければ `false`（未保存）を返し「保存済み」にしない。
   */
  const save = useCallback(
    (value: Draft): Promise<boolean> => {
      setSaveState('saving');
      const version = draftVersionRef.current;
      return saveQueue
        .save(value, version)
        .then((result) => {
          if (result.failed) {
            // 409（他の場所で更新）もここで表示する。自動リトライや強制上書きはしない。
            setSaveState('error');
            setError(saveQueue.lastError);
            return false;
          }
          if (!result.ok) {
            // 保存中に編集された。この内容はサーバーに残っているが、手元は未保存のまま。
            // 数量エラーの表示（保存を呼ばない）だけは上書きしない。
            // 発行/Excel は saveLatest() で最新版を保存し直してから進める（P1-01/P1-03）。
            setSaveState((current) => (current === 'invalid' ? current : 'saving'));
            return false;
          }
          setSavedAt(new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }));
          setSaveState('saved');
          setUnsaved(false);
          setError('');
          return true;
        })
        .catch(() => {
          // SaveQueue.save() は throw しない想定。ここに来たらキュー側の問題として扱う。
          setSaveState('error');
          return false;
        });
    },
    [saveQueue],
  );

  /**
   * 画面の最新内容がサーバーに保存済みになるまで待つ（発行/Excel の前提条件）。
   * 保存中に編集されたら最新内容を保存し直す。失敗したら `false` を返し、
   * 呼び出し側は古い内容で出力しない。
   */
  const saveLatest = useCallback(
    async (): Promise<boolean> => {
      setSaveState('saving');
      const ok = await saveQueue.saveLatest();
      if (!ok) {
        setSaveState('error');
        setError(saveQueue.lastError || '保存に失敗しました');
        return false;
      }
      setSavedAt(new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }));
      setSaveState('saved');
      setUnsaved(false);
      setError('');
      return true;
    },
    [saveQueue],
  );

  // サイドバーで移動するときは、自動保存の待ちを待たずにここで保存を確定する。
  useEffect(() => {
    registerLeaveGuard(async () => {
      if (draftRef.current?.status === 'issued') return true;
      if (!unsaved && saveState !== 'error' && saveState !== 'invalid') return true;
      return saveLatest();
    });
    return () => registerLeaveGuard(null);
  }, [registerLeaveGuard, saveLatest, unsaved, saveState]);

  useEffect(() => {
    if (!draft) return;
    if (skipSave.current) {
      skipSave.current = false;
      return;
    }
    draftVersionRef.current += 1;
    setUnsaved(true);
    // 不正な数量を 0 で上書き保存しないよう、保存を呼ばずにエラー表示へ切り替える。
    const invalid = invalidQuantityLines(draft);
    if (invalid.length) {
      setSaveState('invalid');
      setError(quantityErrorMessage(invalid[0]!));
      return;
    }
    const timer = setTimeout(() => void save(draft), 700);
    return () => clearTimeout(timer);
  }, [draft, save]);

  useEffect(() => {
    if (!draft) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        // 発行済みは発行時の会社情報・振込先でプレビューする（下書きは現在の設定）。
        .preview(toPayload(draft), draft.status === 'issued' ? id : undefined)
        .then((result) => !cancelled && setHtml(result.html))
        .catch(() => undefined);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [draft, id]);

  /** 未保存や保存失敗のまま閉じられないようにする（ブラウザの確認ダイアログ）。 */
  useEffect(() => {
    if (!unsaved && saveState !== 'error' && saveState !== 'invalid') return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved, saveState]);

  /** 発行前確認: 開いたら「キャンセル」、閉じたら元の「PDF出力」にフォーカスを戻す。 */
  useEffect(() => {
    if (!confirming) return;
    cancelButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setConfirming(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      const outside = !active || !dialog.contains(active);
      // 端（とダイアログの外）では折り返す。背後の画面にフォーカスを逃がさない。
      if (event.shiftKey ? active === first || outside : active === last || outside) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      pdfButtonRef.current?.focus();
    };
  }, [confirming]);

  const totals = useMemo(() => (draft ? draftTotals(draft) : null), [draft]);

  /** タブの選択とフォーカスを同時に移す（roving tabindex）。 */
  const focusPane = (next: Pane) => {
    setPane(next);
    (next === 'form' ? formTabRef : previewTabRef).current?.focus();
  };

  /** タブは ←→ と Home / End でも切り替えられるようにする。 */
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const index = PANES.indexOf(pane);
    let next: Pane | null = null;
    if (event.key === 'ArrowLeft') next = PANES[(index - 1 + PANES.length) % PANES.length]!;
    else if (event.key === 'ArrowRight') next = PANES[(index + 1) % PANES.length]!;
    else if (event.key === 'Home') next = PANES[0]!;
    else if (event.key === 'End') next = PANES[PANES.length - 1]!;
    if (!next) return;
    event.preventDefault();
    focusPane(next);
  };

  if (!draft) {
    return (
      <div className="page">
        {error ? <p className="error">{error}</p> : <p className="muted">読み込み中…</p>}
      </div>
    );
  }

  const update = (patch: Partial<Draft>) => setDraft((current) => (current ? { ...current, ...patch } : current));
  /** 発行済みは内容を変更できない（サーバーも 409 で拒否する）。訂正は一覧からの複製で行う。 */
  const isIssued = draft.status === 'issued';
  const updateLine = (index: number, patch: Partial<DraftLine>) =>
    setDraft((current) =>
      current
        ? { ...current, lines: current.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)) }
        : current,
    );

  const applyCustomer = (customerId: string) => {
    const customer = customers.find((entry) => String(entry.id) === customerId);
    if (!customer) return;
    update({
      customer: {
        name: customer.name,
        department: customer.department,
        honorific: customer.honorific,
        postal_code: customer.postal_code,
        address: customer.address,
        email: customer.email,
      },
    });
  };

  const applyItem = (index: number, name: string) => {
    const master = items.find((entry) => entry.name === name);
    if (!master) {
      updateLine(index, { name, item_id: null });
      return;
    }
    updateLine(index, {
      name,
      item_id: master.id,
      unit: master.unit,
      unit_price: String(master.unit_price),
      tax_rate: master.tax_rate,
      tax_category: master.tax_rate === 0 ? (master.tax_category ?? '') : '',
    });
  };

  const moveLine = (index: number, offset: number) => {
    setDraft((current) => {
      if (!current) return current;
      const target = index + offset;
      if (target < 0 || target >= current.lines.length) return current;
      return { ...current, lines: reorderLines(current.lines, index, target) };
    });
  };

  /** 取引日時が早い順に並べ替える（未入力の行は末尾）。 */
  const sortByTradedAt = () => {
    setDraft((current) => (current ? { ...current, lines: sortLinesByTradedAt(current.lines) } : current));
  };

  const moveLineTo = (from: number, to: number) => {
    setDraft((current) => {
      if (!current) return current;
      const lines = reorderLines(current.lines, from, to);
      return lines === current.lines ? current : { ...current, lines };
    });
  };

  const endDrag = () => {
    setDragIndex(null);
    setDropIndex(null);
  };

  /** ドラッグの開始（並べ替えのつまみ）。発行済みは動かさない。 */
  const onDragStartLine = (index: number) => (event: ReactDragEvent<HTMLElement>) => {
    if (isIssued) {
      event.preventDefault();
      return;
    }
    setDragIndex(index);
    event.dataTransfer.effectAllowed = 'move';
    // Firefox はデータを入れないとドラッグを始めない。
    event.dataTransfer.setData('text/plain', String(index));
  };

  const onDragOverLine = (index: number) => (event: ReactDragEvent<HTMLTableRowElement>) => {
    if (dragIndex === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropIndex !== index) setDropIndex(index);
  };

  const onDropLine = (index: number) => (event: ReactDragEvent<HTMLTableRowElement>) => {
    if (dragIndex === null) return;
    event.preventDefault();
    moveLineTo(dragIndex, index);
    endDrag();
  };

  /** 指定した行・項目の入力へフォーカスする（追加・削除・Enter 移動用）。 */
  const focusLine = (index: number, field: LineField) => {
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-line="${index}"][data-field="${field}"]`)?.focus();
    });
  };

  const removeLine = (index: number) => {
    const remaining = draft.lines.length - 1;
    setDraft((current) =>
      current ? { ...current, lines: current.lines.filter((_, i) => i !== index) } : current,
    );
    if (remaining > 0) focusLine(Math.min(index, remaining - 1), 'name');
  };

  const duplicateLine = (index: number) =>
    setDraft((current) => {
      if (!current) return current;
      // 複製でも 300 行の上限を超えない（issue #111。サーバーも 400 で拒否する）。
      if (current.lines.length >= MAX_LINES) return current;
      const line = current.lines[index];
      if (!line) return current;
      const lines = [...current.lines];
      lines.splice(index + 1, 0, { ...line, key: crypto.randomUUID() });
      return { ...current, lines };
    });

  /** 上限に達したら行を増やさない（issue #46。サーバーも 300 行超を 400 で拒否する）。 */
  const atLineLimit = draft.lines.length >= MAX_LINES;
  const addLine = () => {
    if (atLineLimit) return;
    const index = draft.lines.length;
    setDraft((current) =>
      current && current.lines.length < MAX_LINES
        ? { ...current, lines: [...current.lines, emptyLine()] }
        : current,
    );
    focusLine(index, 'name');
  };

  /** Enter で次の入力欄へ。最後の単価なら次の行の品目、次の行が無ければ行を追加する。 */
  const advanceLine = (index: number, field: LineField) => {
    const order = ['traded_at', 'name', 'quantity', 'unit', 'unit_price'] as const;
    const position = order.indexOf(field);
    if (position < order.length - 1) {
      focusLine(index, order[position + 1]!);
      return;
    }
    if (index + 1 < draft.lines.length) {
      focusLine(index + 1, 'name');
      return;
    }
    addLine();
  };

  const onEnter = (index: number, field: LineField) =>
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      advanceLine(index, field);
    };

  const invalidQuantity = invalidQuantityLines(draft);
  const canExport =
    draft.customer.name.trim().length > 0 && draft.lines.length > 0 && invalidQuantity.length === 0;
  const exportBlockedReason = invalidQuantity.length
    ? quantityErrorMessage(invalidQuantity[0]!)
    : '宛名と明細を入力してください';

  const exportPdf = async () => {
    const current = draftRef.current;
    if (!current) return;
    // 同じガードをここにも置き、不正な数量のまま保存も PDF 取得もしない。
    const invalid = invalidQuantityLines(current);
    if (invalid.length) {
      setSaveState('invalid');
      setError(quantityErrorMessage(invalid[0]!));
      return;
    }
    setExporting(true);
    setError('');
    try {
      // 画面の最新内容がサーバーに保存済みになるまで待つ。保存中に編集されたら
      // その最新内容を保存し直す。失敗したら古い内容で発行しない（P1-01/P1-03）。
      if (!(await saveLatest())) return;
      const { blob, filename } = await api.downloadPdf(id);
      downloadBlob(blob, filename);
      // 発行はサーバー側で確定している。手元の status だけを反映するので、
      // 自動保存の useEffect を走らせない（「未保存」表示と余計な PUT を避ける。issue #127）。
      if (draftRef.current) skipSave.current = true;
      setDraft((value) => (value ? { ...value, status: 'issued' } : value));
      setNotice('発行済みにしました。訂正する場合は一覧から複製してください。');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setExporting(false);
      // 確認ダイアログは閉じる（失敗時は背後のエラーバナーを読めるようにする）。
      setConfirming(false);
    }
  };

  /** 数量が不正なら保存も取得もしない。保存が済んでから、その内容の Excel を落とす。 */
  const exportExcel = async () => {
    const current = draftRef.current;
    if (!current) return;
    const invalid = invalidQuantityLines(current);
    if (invalid.length) {
      setSaveState('invalid');
      setError(quantityErrorMessage(invalid[0]!));
      return;
    }
    setExportingExcel(true);
    setError('');
    try {
      // PDF と同じ前提。画面の最新内容が保存済みになってから Excel を落とす。
      if (!(await saveLatest())) return;
      const { blob, filename } = await api.downloadInvoiceXlsx(id);
      downloadBlob(blob, filename);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setExportingExcel(false);
    }
  };

  /**
   * 編集画面の「設定を開く」リンク。サイドバーと同じく、未保存の変更を保存し終えてから移る
   * （保存失敗なら移らず、編集画面にエラーを出す）。
   */
  const openSettings = async (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (draftRef.current?.status === 'issued' || (!unsaved && saveState !== 'error' && saveState !== 'invalid')) {
      window.location.hash = '#/settings';
      return;
    }
    if (await saveLatest()) window.location.hash = '#/settings';
  };

  /** 未保存のまま「← 一覧」で抜けると入力が消えるので、遷移前に確認する。 */
  const guardLeave = () => {
    if (unsaved || saveState === 'error' || saveState === 'invalid') {
      if (!window.confirm('保存できていない変更があります。移動しますか？')) return;
    }
    window.location.hash = '#/invoices';
  };

  return (
    <div className="editor-shell">
      <div className="editor-topbar">
        <button type="button" className="back" onClick={guardLeave}>
          ← 一覧
        </button>
        <span className="editor-title">{draft.number}</span>
        <span className={draft.status === 'issued' ? 'badge badge-issued' : 'badge'}>
          {draft.status === 'issued' ? '発行済み' : '下書き'}
        </span>
        {!isIssued && <SaveState state={saveState} savedAt={savedAt} unsaved={unsaved} />}
        <div className="pane-switch" role="tablist" aria-label="表示の切替" onKeyDown={onTabKeyDown}>
          <button
            ref={formTabRef}
            type="button"
            role="tab"
            id="tab-form"
            aria-controls="panel-form"
            aria-selected={pane === 'form'}
            tabIndex={pane === 'form' ? 0 : -1}
            className={pane === 'form' ? 'on' : ''}
            onClick={() => setPane('form')}
          >
            入力
          </button>
          <button
            ref={previewTabRef}
            type="button"
            role="tab"
            id="tab-preview"
            aria-controls="panel-preview"
            aria-selected={pane === 'preview'}
            tabIndex={pane === 'preview' ? 0 : -1}
            className={pane === 'preview' ? 'on' : ''}
            onClick={() => setPane('preview')}
          >
            プレビュー
          </button>
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => void exportExcel()}
          disabled={exportingExcel}
          title="請求書を Excel でダウンロード"
        >
          {exportingExcel ? 'Excel出力中…' : 'Excel'}
        </button>
        <button
          ref={pdfButtonRef}
          type="button"
          className="btn btn-primary"
          onClick={() => setConfirming(true)}
          disabled={exporting || !canExport}
          title={canExport ? '' : exportBlockedReason}
        >
          {exporting ? 'PDF生成中…' : 'PDF出力'}
        </button>
      </div>

      {isIssued && (
        <div className="lock-banner">発行済みのため変更できません。訂正する場合は一覧から複製してください。</div>
      )}
      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          {saveState === 'error' && !invalidQuantity.length && (
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                const current = draftRef.current;
                if (current) void save(current);
              }}
            >
              再試行
            </button>
          )}
        </div>
      )}

      {notice && <p className="ok editor-notice">{notice}</p>}

      {settings && (
        <div className="issuer-summary">
          <span className="issuer-label">発行元</span>
          <span className="issuer-name">{settings.company_name || '未設定'}</span>
          {settings.registration_no && (
            <span className="issuer-reg">登録番号 {settings.registration_no}</span>
          )}
          <a className="link" href="#/settings" onClick={(event) => void openSettings(event)}>
            設定を開く
          </a>
          {!settings.company_name && <span className="issuer-warning">会社名が未設定です</span>}
        </div>
      )}

      <div className={`editor-body pane-${pane}`}>
        <fieldset
          className="editor-form"
          id="panel-form"
          role="tabpanel"
          aria-labelledby="tab-form"
          disabled={isIssued}
        >
          <section className="section">
            <div className="section-head">
              <h2>宛先</h2>
              <select className="input input-inline" value="" onChange={(event) => applyCustomer(event.target.value)}>
                <option value="">顧客マスタから選択</option>
                {customers.map((customer) => (
                  <option key={customer.id} value={customer.id}>
                    {customer.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-row">
              <label className="field grow">
                <span>顧客名</span>
                <input
                  className="input"
                  placeholder="例）株式会社サンプル"
                  value={draft.customer.name}
                  onChange={(event) => update({ customer: { ...draft.customer, name: event.target.value } })}
                />
              </label>
              <label className="field">
                <span>敬称</span>
                <select
                  className="input"
                  value={draft.customer.honorific}
                  onChange={(event) => update({ customer: { ...draft.customer, honorific: event.target.value } })}
                >
                  {HONORIFICS.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="field">
              <span>部署・担当者</span>
              <input
                className="input"
                placeholder="例）購買部 山田"
                value={draft.customer.department}
                onChange={(event) => update({ customer: { ...draft.customer, department: event.target.value } })}
              />
            </label>
            <div className="form-row">
              <label className="field field-fixed">
                <span>郵便番号</span>
                <input
                  className="input"
                  placeholder="例）100-0001"
                  value={draft.customer.postal_code}
                  onChange={(event) => update({ customer: { ...draft.customer, postal_code: event.target.value } })}
                />
              </label>
              <label className="field grow">
                <span>住所</span>
                <input
                  className="input"
                  placeholder="例）東京都千代田区千代田1-1"
                  value={draft.customer.address}
                  onChange={(event) => update({ customer: { ...draft.customer, address: event.target.value } })}
                />
              </label>
            </div>
            <label className="field">
              <span>メール</span>
              <input
                className="input"
                placeholder="例）buyer@example.com"
                value={draft.customer.email}
                onChange={(event) => update({ customer: { ...draft.customer, email: event.target.value } })}
              />
            </label>
          </section>

          <section className="section">
            <div className="section-head">
              <h2>日付・番号</h2>
            </div>
            <div className="form-row">
              <label className="field grow">
                <span>請求書番号</span>
                <input
                  className="input"
                  placeholder="例）202612-001"
                  value={draft.number}
                  onChange={(event) => update({ number: event.target.value })}
                />
              </label>
              <label className="field">
                <span>発行日</span>
                <input
                  type="date"
                  className="input"
                  value={draft.issue_date}
                  onChange={(event) => update({ issue_date: event.target.value })}
                />
              </label>
              <label className="field">
                <span>支払期限</span>
                <input
                  type="date"
                  className="input"
                  value={draft.due_date}
                  onChange={(event) => update({ due_date: event.target.value })}
                />
              </label>
            </div>
          </section>

          <section className="section">
            <div className="section-head">
              <h2>明細</h2>
              <div className="section-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={sortByTradedAt}
                  disabled={draft.lines.length < 2}
                  title="取引日時が早い順に並べ替えます（未入力は末尾）"
                >
                  取引日時順に並べ替え
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={addLine}
                  disabled={atLineLimit}
                  title={atLineLimit ? `明細は${MAX_LINES}行までです` : undefined}
                >
                  ＋ 行を追加
                </button>
              </div>
            </div>
            <datalist id="item-options">
              {items.map((item) => (
                <option key={item.id} value={item.name} />
              ))}
            </datalist>
            <div className="lines-scroll">
            <table className="lines-input">
              <thead>
                <tr>
                  <th className="c-traded">取引日時</th>
                  <th className="c-name">品目</th>
                  <th className="c-qty">数量</th>
                  <th className="c-unit">単位</th>
                  <th className="c-price">単価</th>
                  <th className="c-amount">金額</th>
                  <th className="c-tax">税率</th>
                  <th className="c-ops" />
                </tr>
              </thead>
              <tbody>
                {draft.lines.map((line, index) => {
                  const quantity = parseQuantity(line.quantity);
                  const amount = lineAmount(quantity ?? 0, Number(line.unit_price) || 0);
                  return (
                    <tr
                      key={line.key}
                      className={
                        dragIndex === index ? 'dragging' : dragIndex !== null && dropIndex === index ? 'drop-target' : undefined
                      }
                      onDragOver={onDragOverLine(index)}
                      onDrop={onDropLine(index)}
                    >
                      <td className="c-traded" data-label="取引日時">
                        <input
                          type="datetime-local"
                          className="cell-input"
                          value={line.traded_at}
                          title={line.traded_at}
                          data-line={index}
                          data-field="traded_at"
                          onKeyDown={onEnter(index, 'traded_at')}
                          onChange={(event) => updateLine(index, { traded_at: event.target.value })}
                        />
                      </td>
                      <td className="c-name" data-label="品目">
                        <input
                          className="cell-input"
                          list="item-options"
                          value={line.name}
                          title={line.name}
                          placeholder="例）Web制作費"
                          data-line={index}
                          data-field="name"
                          onKeyDown={onEnter(index, 'name')}
                          onChange={(event) => applyItem(index, event.target.value)}
                        />
                      </td>
                      <td className="c-qty" data-label="数量">
                        <input
                          className={quantity === null ? 'cell-input invalid' : 'cell-input'}
                          inputMode="decimal"
                          placeholder="例）1"
                          value={line.quantity}
                          onFocus={(event) => event.target.select()}
                          data-line={index}
                          data-field="quantity"
                          onKeyDown={onEnter(index, 'quantity')}
                          onChange={(event) => updateLine(index, { quantity: event.target.value })}
                        />
                      </td>
                      <td className="c-unit" data-label="単位">
                        <input
                          className="cell-input"
                          placeholder="例）式"
                          value={line.unit}
                          data-line={index}
                          data-field="unit"
                          onKeyDown={onEnter(index, 'unit')}
                          onChange={(event) => updateLine(index, { unit: event.target.value })}
                        />
                      </td>
                      <td className="c-price" data-label="単価">
                        <input
                          className="cell-input num"
                          inputMode="numeric"
                          placeholder="例）10000"
                          value={line.unit_price}
                          data-line={index}
                          data-field="unit_price"
                          onKeyDown={onEnter(index, 'unit_price')}
                          onChange={(event) =>
                            updateLine(index, { unit_price: event.target.value.replace(/[^\d]/g, '') })
                          }
                        />
                      </td>
                      <td className="c-amount" data-label="金額">{formatMoney(amount)}</td>
                      <td className="c-tax" data-label="税率">
                        <select
                          className="cell-input"
                          value={line.tax_rate}
                          onChange={(event) => {
                            const taxRate = Number(event.target.value);
                            updateLine(index, {
                              tax_rate: taxRate,
                              tax_category: taxRate === 0 ? line.tax_category : '',
                            });
                          }}
                        >
                          {TAX_RATES.map((rate) => (
                            <option key={rate} value={rate}>
                              {taxRateOptionLabel(rate)}
                            </option>
                          ))}
                        </select>
                        {line.tax_rate === 0 && (
                          <select
                            className="cell-input"
                            title="税区分"
                            value={line.tax_category || '非課税'}
                            onChange={(event) => updateLine(index, { tax_category: event.target.value })}
                          >
                            {TAX_CATEGORIES.map((category) => (
                              <option key={category} value={category}>
                                {category}
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td className="c-ops" data-label="操作">
                        <button
                          type="button"
                          className="icon-btn drag-handle"
                          draggable
                          title="ドラッグで並べ替え"
                          aria-label={`${index + 1}行目をドラッグで並べ替え`}
                          onDragStart={onDragStartLine(index)}
                          onDragEnd={endDrag}
                        >
                          <span aria-hidden="true">⠿</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="上へ"
                          aria-label={`${index + 1}行目を上へ移動`}
                          onClick={() => moveLine(index, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="下へ"
                          aria-label={`${index + 1}行目を下へ移動`}
                          onClick={() => moveLine(index, 1)}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-label"
                          title="この行を複製"
                          aria-label={`${index + 1}行目を複製`}
                          onClick={() => duplicateLine(index)}
                        >
                          <span aria-hidden="true">⧉</span>
                          複製
                        </button>
                        <button
                          type="button"
                          className="icon-btn danger"
                          title="削除"
                          aria-label={`${index + 1}行目を削除`}
                          onClick={() => removeLine(index)}
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {!draft.lines.length && (
                  <tr>
                    <td colSpan={8} className="empty">
                      行がありません
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            </div>

            {totals && (
              <div className="totals-bar">
                <span>
                  小計 <b>¥{formatMoney(totals.subtotal)}</b>
                </span>
                {totals.taxGroups
                  .filter((group) => group.rate > 0)
                  .map((group) => (
                    <span key={group.rate}>
                      消費税 {group.rate}% <b>¥{formatMoney(group.tax)}</b>
                    </span>
                  ))}
                <span className="grand">
                  合計 <b>¥{formatMoney(totals.total)}</b>
                </span>
              </div>
            )}
          </section>

          <section className="section">
            <div className="section-head">
              <h2>備考</h2>
            </div>
            <textarea
              className="input textarea"
              rows={3}
              placeholder="例）お世話になっております。下記の通りご請求申し上げます。"
              value={draft.note}
              onChange={(event) => update({ note: event.target.value })}
            />
          </section>
        </fieldset>

        <div className="editor-preview" id="panel-preview" role="tabpanel" aria-labelledby="tab-preview">
          <PreviewPane html={html} />
        </div>
      </div>

      {confirming && totals && (
        <div className="dialog-backdrop">
          <div
            ref={dialogRef}
            className="publish-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="publish-title"
          >
            <h2 id="publish-title">この内容で発行しますか？</h2>
            <dl className="publish-summary">
              <div>
                <dt>宛先</dt>
                <dd>
                  {draft.customer.name} {draft.customer.honorific}
                </dd>
              </div>
              <div>
                <dt>請求書番号</dt>
                <dd>{draft.number}</dd>
              </div>
              <div>
                <dt>発行日</dt>
                <dd>{formatDateJa(draft.issue_date)}</dd>
              </div>
              <div>
                <dt>支払期限</dt>
                <dd>{formatDateJa(draft.due_date)}</dd>
              </div>
              <div>
                <dt>小計</dt>
                <dd>¥{formatMoney(totals.subtotal)}</dd>
              </div>
              {totals.taxGroups
                .filter((group) => group.rate > 0)
                .map((group) => (
                  <div key={group.rate}>
                    <dt>消費税 {group.rate}%</dt>
                    <dd>¥{formatMoney(group.tax)}</dd>
                  </div>
                ))}
              <div className="grand">
                <dt>合計</dt>
                <dd>¥{formatMoney(totals.total)}</dd>
              </div>
            </dl>
            <p className="publish-note">
              発行すると編集できなくなります。訂正は複製して新しい請求書を作ります。
            </p>
            <div className="dialog-actions">
              <button ref={cancelButtonRef} type="button" className="btn" onClick={() => setConfirming(false)}>
                キャンセル
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void exportPdf()}
                disabled={exporting}
              >
                {exporting ? 'PDF生成中…' : '発行してPDFを保存'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
