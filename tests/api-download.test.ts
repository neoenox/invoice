import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../src/api';

/**
 * ダウンロード系（PDF / Excel）のエラー処理（issue #125）。
 *
 * `request()` を通らない `fetch` 直呼びだったため、401（セッション切れ）でも
 * `invoice:unauthorized` を出さず、サインイン画面に戻らなかった。
 * ここでは fetch と window を差し替えて、合図とエラーの型だけを確かめる。
 */

function stubWindow(): string[] {
  const events: string[] = [];
  vi.stubGlobal('window', {
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  });
  return events;
}

/** 呼ばれるたびに新しい Response を返す（本文は1回しか読めないため）。 */
function stubFetch(make: () => Response): void {
  vi.stubGlobal('fetch', async () => make());
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ダウンロードのエラー処理', () => {
  it('401 はサインイン画面へ戻す合図を出し、ApiError を投げる', async () => {
    const events = stubWindow();
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: 'ログインが必要です' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    const error = await api.downloadPdf(1).catch((cause: unknown) => cause as ApiError);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, message: 'ログインが必要です' });
    expect(events).toContain('invoice:unauthorized');
  });

  it('Excel（一覧・1件）の 401 でも同じ合図を出す', async () => {
    const events = stubWindow();
    stubFetch(() => new Response(JSON.stringify({ error: 'ログインが必要です' }), { status: 401 }));

    await expect(api.exportInvoicesXlsx('', '')).rejects.toMatchObject({ status: 401 });
    await expect(api.downloadInvoiceXlsx(1)).rejects.toMatchObject({ status: 401 });
    await expect(api.downloadInvoiceTemplateXlsx()).rejects.toMatchObject({ status: 401 });
    expect(events.filter((type) => type === 'invoice:unauthorized')).toHaveLength(3);
  });

  it('401 以外は合図を出さない（404 はメッセージ付きの ApiError）', async () => {
    const events = stubWindow();
    stubFetch(() => new Response(JSON.stringify({ error: '請求書が見つかりません' }), { status: 404 }));

    await expect(api.downloadPdf(999)).rejects.toMatchObject({ status: 404, message: '請求書が見つかりません' });
    expect(events).not.toContain('invoice:unauthorized');
  });

  it('成功時は Content-Disposition からファイル名を取る', async () => {
    stubWindow();
    stubFetch(
      () =>
        new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': "attachment; filename=\"invoice-1.pdf\"; filename*=UTF-8''%E8%AB%8B%E6%B1%82%E6%9B%B8_1.pdf",
          },
        }),
    );

    const result = await api.downloadPdf(1);
    expect(result.filename).toBe('請求書_1.pdf');
    expect(result.blob.size).toBe(4);
  });

  it('Content-Disposition が無ければ既定の名前を使う', async () => {
    stubWindow();
    stubFetch(() => new Response(new Uint8Array([0x50, 0x4b]), { status: 200 }));

    expect((await api.downloadInvoiceXlsx(1)).filename).toBe('invoice.xlsx');
    expect((await api.exportInvoicesXlsx('', '')).filename).toBe('invoices.xlsx');
    expect((await api.downloadInvoiceTemplateXlsx()).filename).toBe('invoice-template.xlsx');
  });
});
