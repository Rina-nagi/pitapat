import React, { useEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import ImageViewer from './ImageViewer.jsx';
import Button from './Button.jsx';
import { createHomeAttachmentReader } from './homeAttachmentReader.js';

export default function HomeAttachment({ attachment, client, onResize }) {
  const [result, setResult] = useState(null), [expanded, setExpanded] = useState(false);
  const current = useRef(null);
  useEffect(() => {
    const reader = createHomeAttachmentReader(client, attachment.url);
    current.current = reader; setResult(null); setExpanded(false);
    reader.subscribe(setResult);
    return () => { current.current = null; reader.dispose(); };
  }, [client, attachment.url]);
  const load = () => current.current?.open();
  return <div className="home-attachment">
    <Button variant="secondary" size="compact" className="home-attachment-load" type="button" onClick={load} disabled={!!result?.loading || !!result?.url || !!result?.unsupported}>附件 · {attachment.name}{result?.loading ? '（读取中…）' : result?.unsupported ? '（暂不支持打开）' : ''}</Button>
    {result?.error && <ErrorState>{result.error}</ErrorState>}
    {result?.url && <Button variant="ghost" type="button" className="home-attachment-image" aria-label={`查看图片 ${attachment.name}`} onClick={() => setExpanded(true)}><img src={result.url} alt={attachment.name} onLoad={onResize} onError={() => { setExpanded(false); current.current?.unsupported(); }} /></Button>}
    {expanded && result?.url && <ImageViewer modal url={result.url} name={attachment.name} onClose={() => setExpanded(false)} />}
  </div>;
}
