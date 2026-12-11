import { useEffect, useRef, useState } from 'react';

const A4_WIDTH_PX = (210 * 96) / 25.4;
const A4_HEIGHT_PX = (297 * 96) / 25.4;
const MARGIN_PX = (15 * 96) / 25.4;
/** 1ページに載る本文の高さ（A4 から上下 15mm を引いたもの）。改ページの目安に使う。 */
const PAGE_CONTENT_PX = A4_HEIGHT_PX - MARGIN_PX * 2;

export function PreviewPane({ html }: { html: string }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [scale, setScale] = useState(0.8);
  const [contentHeight, setContentHeight] = useState(1123);

  useEffect(() => {
    const element = wrapRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      const width = element.clientWidth - 40;
      setScale(Math.max(0.3, Math.min(1, width / A4_WIDTH_PX)));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const measure = () => {
    const doc = frameRef.current?.contentDocument;
    if (!doc) return;
    const height = Math.max(doc.body.scrollHeight, doc.documentElement.scrollHeight);
    if (height > 0) setContentHeight(height);
  };

  // 画面表示の流れからページ数を概算する。実際の改ページは PDF 出力時に確定する。
  const pages = Math.max(1, Math.ceil(contentHeight / PAGE_CONTENT_PX));

  return (
    <div className="preview-pane" ref={wrapRef}>
      <div className="preview-meta" data-testid="preview-page-count">
        全 {pages} ページ（改ページは目安）
      </div>
      <div className="preview-scale" style={{ height: (contentHeight + MARGIN_PX * 2) * scale }}>
        <div className="sheet" style={{ transform: `scale(${scale})` }}>
          <div className="sheet-pad">
            <div className="preview-content" style={{ height: contentHeight }}>
              {/* テンプレートの HTML を親オリジンで描画しつつ、スクリプトは実行させない（issue #23）。
                  高さ計測で contentDocument を読むため allow-same-origin は必要（allow-scripts は付けない）。 */}
              <iframe
                ref={frameRef}
                title="請求書プレビュー"
                sandbox="allow-same-origin"
                srcDoc={html}
                onLoad={measure}
                style={{ height: contentHeight }}
              />
              {pages > 1 && (
                <div aria-hidden="true">
                  {Array.from({ length: pages - 1 }, (_, index) => (
                    <div
                      key={index}
                      className="page-break"
                      style={{ top: (index + 1) * PAGE_CONTENT_PX }}
                    />
                  ))}
                </div>
              )}
              <div aria-hidden="true">
                {Array.from({ length: pages }, (_, index) => (
                  <span
                    key={index}
                    className="page-badge"
                    style={{ top: index * PAGE_CONTENT_PX + 4 }}
                  >
                    {index + 1} / {pages}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
