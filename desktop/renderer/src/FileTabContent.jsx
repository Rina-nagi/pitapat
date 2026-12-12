import React, { useEffect, useRef, useState } from 'react';
import { InfoIcon } from '@phosphor-icons/react/dist/csr/Info';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import FileGrid from './FileGrid.jsx';
import { FileView, MarkdownMode, isMarkdown, useMarkdownFormat } from './FilePreview.jsx';
import FilePreviewMode from './FilePreviewMode.jsx';
import Icon from './Icon.jsx';
import IconButton from './IconButton.jsx';
import Button from './Button.jsx';
import HtmlFilePreview, { HTML_SANDBOX_NOTE } from './HtmlFilePreview.jsx';
import { createFileReadSelection } from './fileReadSelection.js';
import { fileTabError } from './fileErrors.js';
import { readAddress } from './fileAddressReader.js';
import Tooltip from './Tooltip.jsx';
import './files.css';

export function FileTabIdle() {
  return <div className="side-panel-start"><EmptyState as="div"><p>从一个文件开始</p><p>点消息里的路径后，会在这里打开。</p></EmptyState></div>;
}

export default function FileTabContent({ tab, client, connected, capabilities, onClose, onOpenFile, onPersistable, onRetryDevice, readingPosition, toolbar = true }) {
  const [loaded, setLoaded] = useState(null), [retry, setRetry] = useState(0), [previewRetry, setPreviewRetry] = useState(0);
  const container = useRef(null);
  const html = /\.html?$/i.test(tab.path), filesAnywhere = capabilities.includes('files-anywhere'), images = capabilities.includes('files-image'), previewAvailable = capabilities.includes('file-preview');
  const modeVersion = `${tab.key}:${tab.line || ''}:${tab.requestId || 0}:${client?.revision?.()}`, defaultMode = !previewAvailable ? 'raw' : readingPosition?.htmlMode || 'web';
  const [modeState, setModeState] = useState({ version: modeVersion, value: defaultMode }), [htmlState, setHtmlState] = useState(null);
  const mode = html && modeState.version === modeVersion ? modeState.value : defaultMode;
  const previewState = htmlState?.version === modeVersion ? htmlState : null;
  const wantsWeb = html && mode === 'web' && previewAvailable;
  const outsideWorkspace = tab.location === 'disk' || /^disk:[A-Za-z]$/.test(tab.location) || tab.location === 'home';
  const version = `${modeVersion}:${connected}:${retry}:${images}:${filesAnywhere}:${wantsWeb}`;
  useEffect(() => {
    if (wantsWeb || !connected) { setLoaded(null); return; }
    if (outsideWorkspace && !filesAnywhere) {
      onPersistable(tab.key, true);
      setLoaded({ version, loading: false, data: null, error: { code: 'backend_too_old', text: fileTabError({ code: 'backend_too_old' }) } });
      return;
    }
    const address = { deviceId: tab.deviceId, location: { id: tab.location }, path: tab.path, kind: 'file' };
    const reader = createFileReadSelection({ version }, { loading: true, error: null }, signal => readAddress(address, client.fileService, client.projectService, { images, signal }).catch(error => {
      if (error?.code !== 'not_file') throw error;
      return readAddress({ ...address, kind: 'directory' }, client.fileService, client.projectService, { signal });
    }), {
      ignoreAbort: true,
      ready: () => onPersistable(tab.key, true), failed: error => onPersistable(tab.key, error?.code !== 'protected_path'),
      formatError: error => ({ code: error?.code, text: fileTabError(error) }),
    });
    void reader.start(setLoaded);
    return reader.dispose;
  }, [version, client, wantsWeb]);
  const current = loaded?.version === version ? loaded : null;
  const data = current?.data?.file || current?.data?.document ? current.data : null, directory = current?.data?.directory;
  const [chosenFormat, chooseFormat] = useMarkdownFormat(readingPosition, version), markdown = Boolean(data) && isMarkdown(data.file, data.document), formatted = chosenFormat ?? markdown;
  useEffect(() => {
    if (!readingPosition || !container.current || wantsWeb) return undefined;
    const restore = () => {
      for (const node of container.current.querySelectorAll('.file-source, .document-scroll')) {
        const position = readingPosition[node.className];
        if (position) { node.scrollTop = position.top; node.scrollLeft = position.left; }
      }
    };
    restore();
    const changes = new MutationObserver(restore);
    changes.observe(container.current, { childList: true, subtree: true });
    return () => changes.disconnect();
  }, [current?.data, readingPosition, wantsWeb]);
  const remember = event => {
    const node = event.target;
    if (readingPosition && node.matches('.file-source, .document-scroll')) readingPosition[node.className] = { top: node.scrollTop, left: node.scrollLeft };
  };
  const chooseMode = value => { setHtmlState(null); setModeState({ version: modeVersion, value }); if (readingPosition) readingPosition.htmlMode = value; };
  const refresh = () => {
    if (wantsWeb) { setHtmlState(null); setPreviewRetry(value => value + 1); }
    else setRetry(value => value + 1);
  };
  const previewReady = () => { setHtmlState(null); onPersistable(tab.key, true); };
  const previewFailed = error => {
    const protectedFile = error?.code === 'protected_path';
    onPersistable(tab.key, !protectedFile);
    if (error?.code === 'too_large') {
      setHtmlState({ version: modeVersion, notice: '文件太大，只能看原样', error: null });
      setModeState({ version: modeVersion, value: 'raw' });
      return;
    }
    setHtmlState({ version: modeVersion, notice: null, error: { code: error?.code, text: fileTabError(error) } });
  };
  const error = previewState?.error || current?.error;
  const notice = previewState?.notice || (html && !previewAvailable ? '这台后台太旧，HTML 只能看原样' : null);
  const htmlMode = html && <FilePreviewMode raw={!wantsWeb} previewLabel="网页" disabled={!previewAvailable} onToggle={() => chooseMode(wantsWeb ? 'raw' : 'web')} />;
  const markdownMode = markdown && <MarkdownMode formatted={formatted} onChoose={chooseFormat} />;
  const view = data && <FileView key={tab.key} file={data.file} document={data.document} line={tab.line} locateRequest={tab.requestId} formatted={formatted} mode={!toolbar && markdownMode} />;
  if (!connected) return <section className="side-panel-file" aria-label={tab.name}>
    {toolbar && <FileTabToolbar tab={tab} onRefresh={refresh} />}
    <div className="side-panel-file-state"><ErrorState as="section"><h3>那台设备断开了</h3><p>标签和路径先留着，设备回来后再读。</p></ErrorState><div><Button variant="secondary" size="compact" className="file-state-retry" onClick={() => onRetryDevice?.(tab.deviceId)}>重新连接</Button><Button variant="secondary" size="compact" className="file-state-close" onClick={onClose}>关掉标签</Button></div></div>
  </section>;
  return <section ref={container} className="side-panel-file" aria-label={tab.name} onScrollCapture={remember}>
    {toolbar && <FileTabToolbar tab={tab} folder={Boolean(directory)} mode={!error && (htmlMode || markdownMode)} sandbox={wantsWeb} onRefresh={refresh} />}
    {error && <div className="side-panel-file-state"><ErrorState as="section"><h3>{error.code === 'protected_path' ? '受保护的文件' : error.code === 'path_not_found' ? '文件已经不在了' : '这次读不了'}</h3><p>{error.text}</p></ErrorState><div>{error.code !== 'protected_path' && error.code !== 'backend_too_old' && <Button variant="secondary" size="compact" className="file-state-retry" onClick={refresh}>重新读取</Button>}<Button variant="secondary" size="compact" className="file-state-close" onClick={onClose}>关掉标签</Button></div></div>}
    {html && !error && <div className={`side-panel-file-preview${toolbar && wantsWeb ? ' is-web' : ''}`}><div className="side-panel-html">
      {!toolbar && htmlMode}
      {notice && <p className="file-notice" role="status">{notice}</p>}
      {!toolbar && wantsWeb && <p className="side-panel-html-banner">{HTML_SANDBOX_NOTE}</p>}
      {wantsWeb ? <HtmlFilePreview location={tab.location} path={tab.path} service={client.fileService} revision={client.revision?.()} refresh={previewRetry} onReady={previewReady} onError={previewFailed} /> : (!current || current.loading) ? <LoadingState>正在读取…</LoadingState> : view}
    </div></div>}
    {!html && !error && (!current || current.loading) && <LoadingState>正在读取…</LoadingState>}
    {!html && view && <div className="side-panel-file-preview">{view}</div>}
    {!html && !error && directory && <div className="side-panel-file-preview"><FolderListing tab={tab} directory={directory} files={client.fileService} images={images} onOpenFile={onOpenFile} /></div>}
  </section>;
}

function FolderListing({ tab, directory, files, images, onOpenFile }) {
  const address = { location: { id: tab.location }, path: tab.path.replace(/\/+$/, '') };
  const open = entry => onOpenFile?.({ deviceId: tab.deviceId, location: tab.location, path: [address.path, entry.name].filter(Boolean).join('/') });
  return <div className="file-directory">
    {directory.truncated && <p className="file-notice" role="status">一共 {directory.total} 项，这里只显示前 {directory.returned} 项。</p>}
    <FileGrid entries={directory.entries} files={files} address={address} images={images} onOpen={open} />
    {!directory.entries.length && <EmptyState>这个文件夹是空的。</EmptyState>}
  </div>;
}

function FileTabToolbar({ tab, folder, mode, sandbox, onRefresh }) {
  return <header className="side-panel-file-toolbar">
    <strong>{tab.name}</strong>
    <Tooltip text={tab.path}><span className="side-panel-file-path">{tab.path}{tab.line ? `:${tab.line}` : ''}</span></Tooltip>
    {mode}
    <Tooltip text={sandbox ? `只读文件，不能在这里改。\n${HTML_SANDBOX_NOTE}` : folder ? '只读文件夹，不能在这里改。' : '只读文件，不能在这里改。'}><IconButton aria-label="文件说明"><InfoIcon size={16} aria-hidden="true" /></IconButton></Tooltip>
    <Tooltip text="重新读取"><IconButton aria-label="重新读取文件" onClick={onRefresh}><Icon name="forge" size={14} /></IconButton></Tooltip>
  </header>;
}
