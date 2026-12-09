import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PreviewPane } from '../src/components/PreviewPane';

/**
 * プレビューの iframe の sandbox（issue #23）。
 * `useEffect` は実行されないので、ResizeObserver は不要。
 */

describe('プレビューの sandbox', () => {
  const html = renderToStaticMarkup(<PreviewPane html="<p>請求書</p>" />);

  it('sandbox に allow-same-origin を付け、スクリプトは許可しない', () => {
    expect(html).toContain('sandbox="allow-same-origin"');
    expect(html).not.toContain('allow-scripts');
  });

  it('srcDoc とスクロール高さの初期値はこれまでどおり描画する', () => {
    expect(html).toMatch(/srcdoc="&lt;p&gt;請求書&lt;\/p&gt;"/i);
    expect(html).toContain('style="height:1123px"');
  });
});
