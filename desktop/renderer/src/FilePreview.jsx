import React, { useEffect, useRef, useState } from 'react';
import DocumentRenderer from './DocumentRenderer.jsx';
import Button from './Button.jsx';
import FilePreviewMode from './FilePreviewMode.jsx';
import ImageViewer from './ImageViewer.jsx';
import { byteSize } from './byteSize.js';

export function RawFile({ content, line, locateRequest }) {
  const target = useRef(null), automaticScroll = useRef(false), validLine = Number.isInteger(line) && line > 0 && line <= content.split('\n').length;
  const [highlighted, setHighlighted] = useState(validLine);
  useEffect(() => {
    setHighlighted(validLine);
    if (!validLine) return undefined;
    automaticScroll.current = true;
    target.current?.scrollIntoView?.({ block: 'center' });
    const release = setTimeout(() => { automaticScroll.current = false; }, 250);
    return () => clearTimeout(release);
  }, [content, line, validLine, locateRequest]);
  const clearHighlight = () => { if (!automaticScroll.current) setHighlighted(false); };
  return <div className="file-source" tabIndex={0} aria-label="文件原文" onScroll={clearHighlight} onPointerDown={clearHighlight}><pre>{content.split('\n').map((sourceLine, index) => <span ref={index + 1 === line ? target : undefined} className={`file-source-line${highlighted && index + 1 === line ? ' file-source-line-target' : ''}`} key={index}><span className="file-line-number" aria-hidden="true">{index + 1}</span><span>{sourceLine}{'\n'}</span></span>)}</pre></div>;
}
export const isMarkdown = (file, document) => Boolean(document) || (file?.type === 'text' && /\.md$/i.test(file.name));

export function useMarkdownFormat(readingPosition, scope) {
  const [chosen, setChosen] = useState({ scope, value: readingPosition?.formatted });
  const current = chosen.scope === scope ? chosen : { scope, value: readingPosition?.formatted };
  if (current !== chosen) setChosen(current);
  const choose = next => { setChosen({ scope, value: next }); if (readingPosition) readingPosition.formatted = next; };
  return [current.value, choose];
}

export function MarkdownMode({ formatted, onChoose }) {
  return <FilePreviewMode raw={!formatted} previewLabel="排好版" onToggle={() => onChoose(!formatted)} />;
}

export default function FilePreview({ file, document, line, locateRequest, readingPosition }) {
  const markdown = isMarkdown(file, document), [chosen, choose] = useMarkdownFormat(readingPosition), formatted = chosen ?? markdown;
  return <FileView file={file} document={document} line={line} locateRequest={locateRequest} formatted={formatted} mode={markdown && <MarkdownMode formatted={formatted} onChoose={choose} />} />;
}

export function FileView({ file, document, line, locateRequest, formatted, mode }) {
  const [image, setImage] = useState(null), [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
    if (!file?.blob || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mimeType)) return;
    const url = URL.createObjectURL(file.blob);
    setImage({ blob: file.blob, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const content = document?.markdown ?? file?.content ?? '';
  const name = document?.name || file?.name;
  if (!document && file.type === 'image') {
    if (file.truncated) return <p className="file-unavailable" role="status">图片共 {byteSize(file.size)}，超过了 256 KB 的读取上限。这一版看不了完整图片。那台的后台升级以后能看整张。</p>;
    let imageUrl;
    if (file.blob && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mimeType)) imageUrl = image?.blob === file.blob ? image.url : null;
    else if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mimeType) && file.encoding === 'base64') imageUrl = `data:${file.mimeType};base64,${file.content}`;
    else return <p className="file-unavailable">这种图片格式暂时看不了。</p>;
    return <div className="file-image">
      {imageUrl && <Button variant="ghost" className="file-image-open" type="button" aria-label={`查看图片 ${file.name}`} onClick={() => setExpanded(true)}><img src={imageUrl} alt={file.name} /></Button>}
      {expanded && imageUrl && <ImageViewer modal url={imageUrl} name={file.name} onClose={() => setExpanded(false)} />}
    </div>;
  }
  if (!document && file.type !== 'text') return <p className="file-unavailable" role="status">这种文件暂时看不了。类型：{file.mimeType} · 大小：{byteSize(file.size)}</p>;
  return <div className="file-preview">
    {mode}
    {file?.truncated && <p className="file-notice" role="status">全文共 {byteSize(file.size)}，这里只显示开头 {byteSize(file.returnedBytes)}。</p>}
    {isMarkdown(file, document) && formatted ? <DocumentRenderer markdown={content} title={name} /> : <RawFile content={content} line={line} locateRequest={locateRequest} />}
  </div>;
}
