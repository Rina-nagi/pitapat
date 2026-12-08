import React, { useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import { createPortal } from 'react-dom';
import Button from './Button.jsx';
import Switch from './Switch.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import WorkspaceDocEditor from './WorkspaceDocEditor.jsx';
import WorkspaceDocPicker from './WorkspaceDocPicker.jsx';
import { INCLUDE_KEY, docParts, docSource, docsError, mainAgentNote, partState, pendingDocText, saveDoc, saveOrder, savedDocText } from './workspaceDocs.js';
import { createWorkspaceDocsReader } from './workspaceDocsReader.js';
import { useSubmitEach } from './useSubmit.js';
import deviceAccess from './linkedDeviceAccess.mjs';
import './workspace-docs.css';

export default function WorkspaceDocs({ client, workspaceId, devices, deviceClient, disabled, onSavingChange, overrideWindows, saveLabel, cancelLabel, onSaved, onCancel, onPendingChange, saveRef }) {
  const [snapshot, setSnapshot] = useState(null), [pending, setPending] = useState({}), [results, setResults] = useState({});
  const [error, setError] = useState(''), [modal, setModal] = useState(null);
  const { isPending, run } = useSubmitEach(), busy = isPending('docs');
  const scope = useRef(null), pendingCallback = useRef(onPendingChange), includeLabel = useId();
  pendingCallback.current = onPendingChange;
  const editable = deviceAccess[client?.device?.()?.kind]?.documents.allowed !== false;
  const count = Object.keys(pending).length;
  useEffect(() => { pendingCallback.current?.(count); }, [count]);
  useEffect(() => {
    setSnapshot(null); setPending({}); setResults({}); setError(''); setModal(null);
    if (!editable) return;
    const reader = createWorkspaceDocsReader(client, workspaceId);
    scope.current = reader;
    reader.subscribe(({ snapshot, error }) => { setSnapshot(snapshot); setError(error); });
    void reader.refresh();
    return () => { scope.current = null; reader.dispose(); };
  }, [client, workspaceId, editable]);
  const putPending = (key, value) => {
    if (disabled || isPending('docs')) return;
    setPending(current => { const next = { ...current }; if (value) next[key] = value; else delete next[key]; return next; });
    setResults(current => ({ ...current, [key]: null })); setModal(null);
  };
  const clear = (part, label) => {
    const apply = () => putPending(part.key, snapshot.docs[part.key].state === 'missing' ? null : { kind: 'clear', label });
    if (snapshot.docs[part.key].bytes > 0) setModal({ kind: 'clear', part, label, apply });
    else apply();
  };
  const save = () => {
    const reader = scope.current, changes = pending;
    if (!reader || !editable || disabled || isPending('docs') || !count || !snapshot || error || onSavingChange?.(true) === false) return;
    const current = () => scope.current === reader;
    return run('docs', async () => {
      let failed = false;
      for (const key of saveOrder) {
        if (!changes[key] || !current()) continue;
        try {
          const saved = await saveDoc(client, workspaceId, key, changes[key]);
          if (!current()) return;
          setPending(current => { const next = { ...current }; delete next[key]; return next; });
          setResults(current => ({ ...current, [key]: { text: savedDocText(changes[key], saved) } }));
        } catch (error) {
          failed = true;
          if (current()) setResults(current => ({ ...current, [key]: { error: true, text: docsError(error) } }));
        }
      }
      if (!current()) return;
      await reader.refresh();
      return !failed;
    }, { onSuccess: complete => { if (complete && current()) onSaved(); } }).finally(() => onSavingChange?.(false));
  };
  useImperativeHandle(saveRef, () => ({ save }));
  const closeModal = () => { if (!isPending('docs')) setModal(null); };
  const part = modal?.part;
  if (!editable) return <p className="settings-note">修改 SYSTEM.md / AGENTS.md：回那台电脑上做。</p>;
  const blocked = disabled || busy || !snapshot || !!error;
  const include = pending[INCLUDE_KEY]?.include ?? snapshot?.mainAgentInclude;
  const toggleInclude = checked => putPending(INCLUDE_KEY, checked === snapshot.mainAgentInclude ? null : { kind: 'include', include: checked, label: checked ? '带上' : '不带' });
  const result = key => results[key] && (results[key].error ? <ErrorState>{results[key].text}</ErrorState> : <p className="settings-note" role="status">{results[key].text}</p>);
  return <section className="workspace-docs" aria-label="说明书">
    <h3>说明书</h3>
    <h4>SP <span className="settings-note">系统提示 · 下面几格按顺序带给模型；第三段只有 Claude 窗口带</span></h4>
    {docParts.map(part => {
      const state = partState(snapshot, part), change = pending[part.key];
      return <section className={`workspace-doc-row workspace-doc-part${state.unused ? ' is-unused' : ''}`} key={part.key} aria-label={part.editor}>
        <h4 className="workspace-doc-title">{part.title}</h4><p className="workspace-doc-state">{state.label}</p><p className="settings-note workspace-doc-hint">{part.hint}</p><div className="workspace-doc-detail">
        <div className="workspace-doc-actions"><Button size="compact" disabled={blocked || !state.choose} onClick={() => setModal({ kind: 'picker', part })}>{part.source ? '上传我自己改过的' : '选已有文件'}</Button><Button size="compact" disabled={blocked || !state.edit} onClick={() => setModal({ kind: 'editor', part })}>现在去写</Button>{part.key !== 'mainAgent' && <Button size="compact" variant="ghost" disabled={blocked || !state.choose || (!state.clear && !change)} onClick={() => clear(part, '先空着')}>先空着</Button>}{part.source && <Button size="compact" variant="ghost" disabled={blocked || !state.choose || (!state.clear && !change)} onClick={() => clear(part, '恢复成 App 自带的')}>恢复成 App 自带的</Button>}</div>
        {change && <p className="settings-note" role="status">待保存：{pendingDocText(change)}</p>}
        {result(part.key)}
        {part.key === 'mainAgent' && <>
          <div className="workspace-doc-include"><span className="settings-note" id={includeLabel}>带上</span><Switch aria-labelledby={includeLabel} aria-checked={include === true} disabled={blocked} onClick={() => toggleInclude(include !== true)} /></div>
          {snapshot && snapshot.mainAgentInclude === null && <ErrorState>「带上」那份设置读不到；这里是主 agent 时窗口会开不起来，打开「带上」再保存就能重写</ErrorState>}
          {mainAgentNote(snapshot, workspaceId) && <p className="settings-note">{mainAgentNote(snapshot, workspaceId)}</p>}
          {pending[INCLUDE_KEY] && <p className="settings-note" role="status">待保存：{pendingDocText(pending[INCLUDE_KEY])}</p>}
          {result(INCLUDE_KEY)}
        </>}</div>
      </section>;
    })}
    <p className="settings-note">上面的用途只是建议，各段可以按需自由编辑。</p>
    <p className="settings-note">保存后不影响正在跑的窗口；窗口下一次开起来或换新会话以后才照新的带。</p>
    {overrideWindows?.map(window => <p className="settings-note" key={window.id}>「{window.name}」窗口另设了文件夹，读不到这里的说明书。</p>)}
    {error && <div><ErrorState>{error}</ErrorState><Button variant="ghost" disabled={disabled || busy} onClick={() => scope.current?.refresh(true)}>重新读取说明书</Button></div>}
    <div className="workspace-doc-save"><Button variant="primary" disabled={blocked || !count} busy={busy} onClick={save}>{saveLabel || '保存这次选择'}</Button><Button disabled={disabled || busy} onClick={() => { if (!isPending('docs')) { setPending({}); setModal(null); onCancel(); } }}>{cancelLabel || '取消'}</Button></div>
    {modal && createPortal(<div onCancel={event => event.stopPropagation()} onSubmit={event => { event.preventDefault(); event.stopPropagation(); }}>
      {modal.kind === 'editor' && <WorkspaceDocEditor client={client} workspaceId={workspaceId} part={part} doc={snapshot.docs[part.key]} source={docSource(snapshot, part)} pending={pending[part.key]} disabled={disabled || busy} onClose={closeModal} onSave={content => putPending(part.key, { kind: 'content', content, label: '写好了' })} />}
      {modal.kind === 'picker' && <WorkspaceDocPicker client={client} devices={devices} deviceClient={deviceClient} part={part} disabled={disabled || busy} onClose={closeModal} onError={text => setResults(current => ({ ...current, [part.key]: { error: true, text } }))} onSelect={(content, label) => putPending(part.key, { kind: 'content', content, label })} />}
      {modal.kind === 'clear' && <ConfirmDialog title={`${part.editor}：${modal.label}？`} titleId="workspace-doc-clear-title" confirmLabel={modal.label} onCloseRequest={closeModal} onConfirm={modal.apply} confirmDisabled={disabled || busy}><p>点「保存这次选择」时才清空；旧的会留底在工作区的 .mousecrew/doc-history/。{part.source ? `${part.editor}会恢复成 App 自带的。` : ''}</p></ConfirmDialog>}
    </div>, document.body)}
  </section>;
}
