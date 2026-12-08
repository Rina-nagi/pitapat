import React, { useEffect, useRef, useState } from 'react';
import { LoadingState } from './StatusMessage.jsx';
import { createFileReadSelection } from './fileReadSelection.js';

export const HTML_SANDBOX_NOTE = '隔开的小页面：脚本能跑；不能联网、不能碰 App，也加载不了旁边单放的 CSS / 图片。';

export default function HtmlFilePreview({ location, path, service, revision, refresh, onReady, onError }) {
  const [loaded, setLoaded] = useState(null), ready = useRef(onReady), failed = useRef(onError);
  ready.current = onReady; failed.current = onError;
  const version = `${location}:${path}:${revision}:${refresh}`;
  useEffect(() => {
    let finishPreview;
    const previewLifetime = new Promise(resolve => { finishPreview = resolve; });
    const reader = createFileReadSelection({ version }, { loading: true, error: null }, signal => service.preview(location, path, { signal }), {
      ignoreAbort: true,
      ready(link) { ready.current?.(link); return previewLifetime; }, failed: error => failed.current?.(error),
    });
    void reader.start(setLoaded);
    return () => { reader.dispose(); finishPreview(); };
  }, [version, service]);
  const current = loaded?.version === version ? loaded : null;
  return <div className="side-panel-html-preview">
    {(!current || current.loading) && <LoadingState>正在准备隔开的小页面…</LoadingState>}
    {current?.data?.url && <iframe key={current.data.url} className="side-panel-html-frame" title={`HTML 预览：${path.split('/').at(-1)}`} src={current.data.url} sandbox="allow-scripts" referrerPolicy="no-referrer" />}
  </div>;
}
