import { useEffect, useRef, useState } from 'react';

const A4_WIDTH_PX = (210 * 96) / 25.4;
const MARGIN_PX = (15 * 96) / 25.4;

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

  return (
    <div className="preview-pane" ref={wrapRef}>
      <div className="preview-scale" style={{ height: (contentHeight + MARGIN_PX * 2) * scale }}>
        <div className="sheet" style={{ transform: `scale(${scale})` }}>
          <div className="sheet-pad">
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
          </div>
        </div>
      </div>
    </div>
  );
}
