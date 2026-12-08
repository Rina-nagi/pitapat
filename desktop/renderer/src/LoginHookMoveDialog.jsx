import React, { useState } from 'react';
import Button from './Button.jsx';
import Dialog from './Dialog.jsx';
import LoginHookPaths from './LoginHookPaths.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import { claudeHookSources, moveClaudeHooks } from './workspaceHookReads.js';
import { groupHooksByEvent, hookEventName, hookManifestPath, hookMatcherText, hookMoveErrorText, hookStayingReason } from './hookText.js';
import './login-hooks.css';


function HookList({ items, note }) {
  return <ul className="login-hook-list">{groupHooksByEvent(items).flatMap(group => group.items.map((item, index) =>
    <li key={`${group.event}-${index}`}><span className="login-hook-event">{index === 0 && group.name}</span><span><code>{item.command || item.type}</code>{note(item)}</span></li>))}</ul>;
}

const matcherNote = item => hookMatcherText(item.matcher) === '—' ? null : <span className="login-hook-meta">管 {item.matcher}</span>;

function MoveDetails({ preview, brandName }) {
  return <div className="login-hook-details">
    {preview.movable.length > 0 && <><h4>要搬的</h4><HookList items={preview.movable} note={matcherNote} /></>}
    {preview.staying.length > 0 && <><h4>搬不过去的</h4><HookList items={preview.staying} note={item => <span className="login-hook-meta">{hookStayingReason(item.why, brandName)}</span>} /></>}
    {preview.already.length > 0 && <><h4>清单里已经有的</h4><HookList items={preview.already} note={matcherNote} /></>}
  </div>;
}

function MoveError({ error, freshPreview }) {
  const backups = error.code === 'restore_failed' ? error.details?.backups || [] : [];
  return <ErrorState as="div"><p>{hookMoveErrorText(error, { freshPreview })}</p>{backups.length > 0 && <ul className="login-hook-backups">{backups.map(item => <li key={item.path}><code>{item.absolutePath}</code></li>)}</ul>}</ErrorState>;
}

function globalCount(preview) {
  return preview.global.reduce((sum, item) => sum + Object.values(item.counts).reduce((a, b) => a + b, 0), 0);
}

function MovePreview({ preview, brandName, details }) {
  const removed = preview.movable.length + preview.already.length;
  return <>
    <h3 className="login-hook-headline">要搬 {preview.movable.length} 条，{preview.staying.length} 条搬不过去，{globalCount(preview)} 条全局的不动</h3>
    <p className="login-description">搬完：这 {removed} 条从 <LoginHookPaths paths={claudeHookSources(preview.movable, preview.already)} /> 里删掉、进 <code>{hookManifestPath}</code>{preview.already.length > 0 && `（其中 ${preview.already.length} 条清单里已经有，只从原文件删掉）`}；原文件先整份备份。</p>
    <p className="login-description">代价：以后在 App 外面直接开 {brandName} 跑这个文件夹，就不带这 {removed} 条了。</p>
    {details && <MoveDetails preview={preview} brandName={brandName} />}
  </>;
}

function globalText(item) {
  if (item.status !== 'ready') return item.status === 'missing' ? '没有' : '读不了';
  const parts = Object.entries(item.counts).filter(([, count]) => count > 0).map(([event, count]) => `${hookEventName(event)} ${count} 条`);
  return parts.length ? parts.join('、') : '没有';
}

function MoveDone({ preview, result, brandName, onOpenBackup }) {
  return <>
    <h3 className="login-hook-section">✓ 搬进 App <span>{result.moved.length} 条，现在各家都跑</span></h3>
    <HookList items={result.moved} note={matcherNote} />
    {result.already.length > 0 && <p className="login-description">另有 {result.already.length} 条清单里本来就有，这次只从原文件删掉。</p>}
    {result.staying.length > 0 && <><h3 className="login-hook-section">✗ 搬不过去 <span>{result.staying.length} 条，留在 <LoginHookPaths paths={claudeHookSources(result.staying)} /> 里，{brandName} 窗口照旧跑</span></h3>
      <HookList items={result.staying} note={item => <span className="login-hook-meta">{hookStayingReason(item.why, brandName)}</span>} /></>}
    <h3 className="login-hook-section">只列，不搬 <span>管的是这台电脑上所有项目，不归这个工作区</span></h3>
    <ul className="login-hook-list">
      {preview.global.map(item => <li key={item.path}><span className="login-hook-event">全局</span><span><code>{item.path}</code>：{globalText(item)}</span></li>)}
      <li><span className="login-hook-event">插件带的</span><span>{preview.plugins.length ? preview.plugins.map(item => item.name).join('、') : '没有'}</span></li>
    </ul>
    <h3 className="login-hook-section">备份</h3>
    <ul className="login-hook-list">{result.backups.map(item => <li key={item.path}><span className="login-hook-event">{item.of}</span><span><code>{item.absolutePath}</code>{onOpenBackup && <Button size="compact" className="login-hook-open" onClick={() => onOpenBackup(item.path)}>打开</Button>}</span></li>)}</ul>
    <p className="login-description">以后在 App 外面直接开 {brandName} 跑这个文件夹，不带这 {result.moved.length + result.already.length} 条了。</p>
  </>;
}

export default function LoginHookMoveDialog({ client, workspace, preview, failed, brandName, targetName, onOpenFile, onReread, onMoved, onClose, onContinue }) {
  const [details, setDetails] = useState(false), [result, setResult] = useState(null);
  const submit = useSubmit({ errorText: reason => reason });
  const move = async () => {
    const outcome = await submit.run(() => moveClaudeHooks(client, workspace.id, preview.fingerprint), { onSuccess: value => { setResult(value); onMoved(); } });
    if (outcome.error?.code === 'changed_since_preview') onReread();
  };
  const close = () => { if (!submit.pending) onClose(); };
  const name = workspace.displayName || workspace.id;
  const openFile = path => onOpenFile({ deviceId: client.deviceId, location: `workspace:${workspace.id}`, path });
  const openManifest = () => openFile(result.manifest);
  const actions = result
    ? <>{onOpenFile && <Button onClick={openManifest}>打开清单</Button>}<Button variant="primary" onClick={onContinue}>好，接着换成 {targetName}</Button></>
    : <><Button disabled={submit.pending} onClick={close}>取消</Button><Button variant="disclosure" aria-expanded={details} disabled={!preview} onClick={() => setDetails(value => !value)}>看明细</Button><Button variant="primary" busy={submit.pending} disabled={!preview} onClick={move}>搬</Button></>;
  return <Dialog className="login-hook-dialog" title={result ? `搬完了 · 工作区 ${name}` : `搬进 App · 工作区 ${name}`} titleId="login-hook-move-title" closeLabel="关闭" closeDisabled={submit.pending} onCloseRequest={close} actions={actions}>
    {result ? <MoveDone preview={preview} result={result} brandName={brandName} onOpenBackup={onOpenFile && openFile} />
      : <>{preview ? <MovePreview preview={preview} brandName={brandName} details={details} />
        : failed ? <><ErrorState as="div">Hook 读不了，请检查连接后重试。</ErrorState><Button onClick={onReread}>重试</Button></> : <LoadingState>正在读取 Hook…</LoadingState>}
        {submit.error && <MoveError error={submit.error} freshPreview={!!preview} />}</>}
  </Dialog>;
}
