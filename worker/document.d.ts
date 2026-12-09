/**
 * Workers では DOM ライブラリを読み込まない（Request/Response/Headers を
 * @cloudflare/workers-types 側に揃えるため）。page.evaluate の中だけは
 * ブラウザ側で実行されるので、必要な API だけを最小限ここで宣言する。
 */
declare const document: {
  fonts: { ready: Promise<unknown> };
  images: Iterable<{ decode: () => Promise<void> }> & { length: number };
};
