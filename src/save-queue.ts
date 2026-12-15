/**
 * 編集画面の自動保存キュー（純粋ロジック、React なし）。
 *
 * `InvoiceEditorPage` の保存競合（P1-01/P1-03）の再現と修正をここに集約する。
 * ブラウザなしでテストできるよう、保存 API と版の読み書きを外から渡す。
 *
 * 旧契約の問題: 保存中に編集された内容はサーバーに保存済みでなくても
 * `save()` が `true` を返していた。そのため発行/Excel が古い内容で進んだ。
 * 新契約: `save()` は「渡した版が保存完了時点で最新だったときだけ」`true`。
 * `saveLatest()` はキューが空き、最新版が保存済みになるまで繰り返す。
 */

export interface SaveQueueDeps<T> {
  /** 1回分の保存。成功したらサーバーの revision を返す。失敗したら throw する。 */
  persist: (value: T) => Promise<number | null>;
  /** 現在のドラフト版（編集のたびに増える）。 */
  getVersion: () => number;
  /** 現在のドラフト内容（保存し直すときに使う）。 */
  getLatest: () => T;
  /** 保存してはいけない内容なら理由の文字列を返す（空は保存可）。既定は常に保存可。 */
  validate?: (value: T) => string;
}

/** 保存1件の結果。`ok` は完了時点で最新版が保存済みかどうか。 */
export interface SaveResult {
  ok: boolean;
  /** 保存自体が失敗した（競合・通信エラー）。true のとき再試行せず呼び出し側で中断する。 */
  failed: boolean;
  /** 失敗時のメッセージ（failed のとき）。 */
  error?: string;
  /** この保存でサーバーに残った版。失敗時は前回の保存済み版のまま。 */
  savedVersion: number;
  /** 完了時点の最新版。 */
  currentVersion: number;
}

export class SaveQueue<T> {
  #queue: Promise<unknown> = Promise.resolve();
  #savedVersion = -1;
  #lastError = '';
  readonly #deps: SaveQueueDeps<T>;

  constructor(deps: SaveQueueDeps<T>) {
    this.#deps = deps;
  }

  /** 最後に保存が成功した版。 */
  get savedVersion(): number {
    return this.#savedVersion;
  }

  /** 直近の保存失敗のメッセージ（成功したら空）。 */
  get lastError(): string {
    return this.#lastError;
  }

  /** 渡した内容を直列キューで1回保存する。最新版でなければ `ok=false`。 */
  save(value: T, version: number): Promise<SaveResult> {
    const run = this.#queue.then(async (): Promise<SaveResult> => {
      try {
        const revision = await this.#deps.persist(value);
        void revision;
        this.#savedVersion = version;
        this.#lastError = '';
        const currentVersion = this.#deps.getVersion();
        return { ok: version === currentVersion, failed: false, savedVersion: version, currentVersion };
      } catch (cause) {
        this.#lastError = cause instanceof Error ? cause.message : String(cause);
        return {
          ok: false,
          failed: true,
          error: this.#lastError,
          savedVersion: this.#savedVersion,
          currentVersion: this.#deps.getVersion(),
        };
      }
    });
    // キュー自体は失敗しても止めない（次を詰める）。
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /**
   * 最新版が保存済みになるまで保存し直す。発行/Excel の前提条件に使う。
   * 保存中・デバウンス中に編集された場合は、その最新内容を保存してから返す。
   * 保存自体が失敗したら即 `false`（無限リトライしない）。
   * 最新内容が保存不可（数量エラー等）なら保存せず `false` を返す。
   */
  async saveLatest(): Promise<boolean> {
    for (;;) {
      const version = this.#deps.getVersion();
      if (this.#savedVersion === version) return true;
      const latest = this.#deps.getLatest();
      const invalid = this.#deps.validate?.(latest) ?? '';
      if (invalid) {
        this.#lastError = invalid;
        return false;
      }
      const result = await this.save(latest, version);
      // 保存自体が失敗したら即中断する（無限リトライしない）。
      if (result.failed) return false;
      // 保存は成功したが、その間に編集された。最新版を保存し直す。
      if (!result.ok) continue;
      return true;
    }
  }
}
