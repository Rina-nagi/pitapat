import React, { useEffect, useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import { docBytes, docsError, editorDocContent } from './workspaceDocs.js';
import { workspaceDocTemplates } from './workspaceDocTemplates.js';

export default function WorkspaceDocEditor({ client, workspaceId, part, doc, source, pending, disabled, onSave, onClose }) {
  const [content, setContent] = useState(''), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [confirming, setConfirming] = useState(''), [retry, setRetry] = useState(0), [readError, setReadError] = useState('');
  const initial = useRef('');
  useEffect(() => {
    let alive = true;
    setLoading(true); setError(''); setReadError('');
    editorDocContent(client, workspaceId, part, doc, source, pending).then(value => {
      if (alive) { initial.current = value; setContent(value); setLoading(false); }
    }).catch(error => { if (alive) { setReadError(docsError(error)); setLoading(false); } });
    return () => { alive = false; };
  }, [client, workspaceId, part.key, retry]);
  const close = () => { if (!disabled) content !== initial.current ? setConfirming('close') : onClose(); };
  const template = () => { setContent(workspaceDocTemplates[part.key]); setError(''); setConfirming(''); };
  const save = () => {
    if (disabled || loading || readError) return;
    if (!content.length) { setError('还没写内容；可以取消回去选「先空着」'); return; }
    if (docBytes(content) > 256 * 1024) { setError('超过 256 KiB，用不了'); return; }
    onSave(content);
  };
  return <><Dialog className="workspace-doc-editor" title={`编辑：${part.editor}`} titleId="workspace-doc-editor-title" closeLabel="关闭说明书编辑" closeDisabled={disabled} onCloseRequest={close} actions={<><Button disabled={disabled} onClick={close}>取消</Button><Button variant="primary" disabled={disabled || loading || !!readError} onClick={save}>保存草稿</Button></>}>
    {workspaceDocTemplates[part.key] && <p className="settings-note">不会写？<Button variant="ghost" size="compact" disabled={disabled || loading || !!readError} onClick={() => content.length ? setConfirming('template') : template()}>点击使用模版编辑</Button></p>}
    {doc.state === 'too_large' && <p className="settings-note">原来那份太大打不开，存下去会整份换掉，旧的留底</p>}
    {loading && <LoadingState>正在读取…</LoadingState>}
    <Field as="textarea" id="workspace-doc-content" label="说明书草稿" rows={16} value={content} disabled={disabled || loading || !!readError} onChange={event => { setContent(event.target.value); setError(''); }} />
    <p className="settings-note">草稿只留在这个页面</p>
    {error && <ErrorState>{error}</ErrorState>}
    {readError && <div><ErrorState>{readError}</ErrorState><Button variant="ghost" disabled={disabled} onClick={() => setRetry(value => value + 1)}>重新读取</Button></div>}
  </Dialog>{confirming && <ConfirmDialog title={confirming === 'close' ? '放弃这次编辑？' : '换成模板标题？'} titleId="workspace-doc-editor-confirm" confirmLabel={confirming === 'close' ? '放弃编辑' : '使用模板'} confirmDisabled={disabled} onConfirm={confirming === 'close' ? onClose : template} onCloseRequest={() => setConfirming('')}><p>{confirming === 'close' ? '这次编辑还没有保存草稿，关掉会丢失。' : '框里已经有字，使用模板会替换这些内容；不会写盘。'}</p></ConfirmDialog>}</>;
}
