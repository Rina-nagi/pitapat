import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Icon from './Icon.jsx';
import ImportFlow from './ImportFlow.js';
import Dialog from './Dialog.jsx';
import { byteSize } from './byteSize.js';
import Button from './Button.jsx';
import PageEnd from './PageEnd.jsx';

const sources = [['web', 'Claude 网页版导出', '选择导出的会话 JSON 文件。'],
  ...[['claude-code', 'Claude Code'], ['codex', 'Codex'], ['pi', 'pi']].map(([id, name]) => [id, `这台电脑上的 ${name}`, `查找本机 ${name} 会话；导入时洗成纯文本并新建会话，原会话不变。`])];
const steps = ['窗口', '来源', '文件', '会话', '结果'];
const keyOf = item => item.uuid || item.sessionId;
const compressionText = (plan, account) => `前 ${plan.compressCount} 条压缩，后 ${plan.keepCount} 条保留原文，要调用模型 ${plan.compressCalls ?? '待确认'} 次，会用掉${account}的额度。`;
const date = value => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '日期未知';
const size = value => value == null ? '大小未知' : byteSize(value);

export default function ImportDialog({ client, windows, workspaces = [], sides, selectedWindowId, onClose, onImported, onOpenWindow, flow: suppliedFlow }) {
  const [flow] = useState(() => suppliedFlow || new ImportFlow({
    windows, workspaces, sides, windowId: selectedWindowId, bridge: client.bridge, onImported,
    readSessions: id => client.api(`/api/agents/${encodeURIComponent(id)}/sessions`),
  }));
  const state = useSyncExternalStore(flow.subscribe, flow.snapshot, flow.snapshot);
  const compressionAccount = state.windows[state.windowId]?.runner === 'pi' ? '这扇窗口所用模型' : '这个 Claude 账号';
  const closeButton = useRef(null), closingId = useRef(null);
  const [closePrompt, setClosePrompt] = useState(false), [closeAfterCancel, setCloseAfterCancel] = useState(false), [closeNotice, setCloseNotice] = useState('');
  useEffect(() => { flow.setWorkspaces(workspaces, sides); }, [flow, workspaces, sides]);
  useEffect(() => { flow.setWindows(windows); }, [flow, windows]);
  useEffect(() => () => flow.dispose(), [flow]);
  useEffect(() => {
    const preventWindowClose = event => {
      if (!flow.snapshot().compression) return;
      event.preventDefault(); event.returnValue = ''; setClosePrompt(true);
    };
    window.addEventListener('beforeunload', preventWindowClose);
    return () => window.removeEventListener('beforeunload', preventWindowClose);
  }, [flow]);
  useEffect(() => {
    if (!closeAfterCancel || state.busy) return;
    const result = state.results.find(row => row.id === closingId.current);
    setCloseAfterCancel(false); setClosePrompt(false);
    if (result?.kind === 'cancelled' || result?.kind === 'skipped') onClose();
    else setCloseNotice('导入已经结束，请先查看这条会话的实际结果。');
  }, [closeAfterCancel, state.busy, state.results, onClose]);
  const titles = ['选择窗口', '选择来源', state.source === 'web' ? '选择会话文件' : '查找本机会话', '选择会话', state.busy ? '正在导入会话…' : '导入结果'];
  const close = () => { if (state.compression) setClosePrompt(true); else if (!state.busy) onClose(); };
  const cancelAndClose = () => { closingId.current = state.compression?.id; setCloseAfterCancel(true); flow.cancelCompression(); };
  return <Dialog className="import-dialog" title={<><Icon name="import" size={15} />导入对话</>} titleId="import-dialog-heading" closeLabel="关闭导入" closeDisabled={!!state.busy && !state.compression} onCloseRequest={close} closeButtonRef={closeButton} initialFocusRef={closeButton}
    actions={<>{state.step > 0 && state.step < 4 && <Button disabled={!!state.busy} onClick={() => flow.back()}><Icon name="back" size={12} />返回</Button>}<Button variant="primary" disabled={!!state.busy || (state.step === 0 && !flow.canChoose(state.windowId)) || (state.step === 2 && state.source === 'web' && !state.filePath) || (state.step === 3 && !flow.canImport())} onClick={() => state.step === 4 ? close() : state.step === 3 ? flow.importSelected() : flow.next()}>{state.busy ? '请稍候…' : state.step === 4 ? '完成' : state.step === 3 ? '导入选中的会话' : state.step === 2 ? state.source === 'web' ? '读取会话' : '开始查找' : '继续'}</Button></>}>
    <p className="login-preview-note">把会话导入一个窗口，再到那扇窗口继续聊。</p>
    <ol className="login-steps import-steps">{steps.map((step, index) => <li key={step} aria-current={state.step === index ? 'step' : undefined}><span>{index + 1}</span>{step}</li>)}</ol>
    <div className="login-body"><h2 id="import-title">{titles[state.step]}</h2>
      {closePrompt && <section className="import-close-confirm" role="alertdialog" aria-label="关闭导入确认"><p>关闭会取消压缩，并停止余下的导入。已导入成功的会话会保留。</p><small>关闭 App 窗口前，请先在这里取消并退出导入。</small><div><Button disabled={closeAfterCancel} onClick={() => setClosePrompt(false)}>继续导入</Button><Button disabled={closeAfterCancel} onClick={cancelAndClose}>{closeAfterCancel ? '正在取消…' : '取消并关闭'}</Button></div></section>}
      {closeNotice && <p role="status" className="import-row-note">{closeNotice}</p>}
      {state.error && state.step !== 3 && <ErrorState>{state.error.text}</ErrorState>}
      {state.step === 0 && <div className="login-options login-scroll-options">{state.workspaces.map(workspace => <section key={workspace.id}><h3 className="login-description">{workspace.displayName || workspace.id}</h3>{flow.windowIds(workspace).map(id => <Button variant="card" key={id} className="login-option" disabled={!flow.canChoose(id)} aria-pressed={state.windowId === id} onClick={() => flow.chooseWindow(id)}><span>{state.windows[id].displayName || id}<small>{state.windows[id].model || state.windows[id].runner}</small></span></Button>)}{!flow.windowIds(workspace).length && <Button variant="card" className="login-option" disabled>先登录开一个窗口</Button>}</section>)}{!state.workspaces.length && <LoadingState>正在读取工作区…</LoadingState>}</div>}
      {state.step === 1 && <div className="login-options">{sources.map(([id, title, description]) => <Button variant="card" key={id} className="login-option" aria-pressed={state.source === id} onClick={() => flow.chooseSource(id)}><span>{title}<small>{description}</small></span></Button>)}<p className="login-description">暂不支持其他来源。导入格式由选中的窗口决定。</p></div>}
      {state.step === 2 && <>{state.source === 'web' ? <div className="import-file-box"><Icon name="import" size={19} /><span className="import-filename">{state.filename || 'conversations.json'}</span><small>Claude 网页版导出 · JSON</small><Button disabled={!!state.busy} onClick={() => flow.pickFile()}>选择文件</Button></div> : <p className="login-description">查找{sources.find(([id]) => id === state.source)[1]} 会话，原来的会话不会被改动。</p>}{state.busy === 'listing' && <div className="import-working"><span className="import-spinner" /><LoadingState as="span">{state.source === 'web' ? '正在读取会话…' : '正在查找会话…'}</LoadingState></div>}</>}
      {state.step === 3 && <>
        <p className="import-list-caption">{state.total == null ? `已显示 ${state.items.length} 条会话` : `已显示 ${state.items.length} / ${state.total} 条会话`} · 已选 {state.selected.length} 条</p>
        <div className="import-conversations">{state.items.map(item => {
          const id = keyOf(item), plan = state.plans[id], selected = state.selected.includes(id);
          return <div className="import-conversation-row" key={id}><label className="import-conversation"><input type="checkbox" name="import-conversation" checked={selected} disabled={!!state.busy} onChange={() => flow.toggle(item)} /><span><strong>{item.title || '未命名会话'}</strong><small>{date(item.updatedAt)} · {state.source === 'web' ? `${item.messageCount} 条消息` : size(item.sizeBytes)}</small></span></label>{selected && plan?.pending && <p className="import-row-note">正在检查会话长度…</p>}{selected && plan?.fits === false && <p className="import-row-note">{compressionText(plan, compressionAccount)}</p>}{selected && (plan?.code || plan?.error) && <ErrorState>{plan.error || '这条会话无法导入，请选择其他会话。'}</ErrorState>}</div>;
        })}{!state.items.length && <EmptyState>没有找到会话，请返回选择其他来源或文件。</EmptyState>}
          <PageEnd className="import-end" enabled={!state.busy} loading={state.busy === 'listing'} error={state.error}
            errorText="这一页没读到。" nextCursor={state.nextCursor} onMore={() => flow.loadPage(true)}
            loadingText="正在读取…" moreText="显示更多" endText="" />
        </div>
        {state.skippedFiles > 0 && <p className="import-skipped">已跳过 {state.skippedFiles} 个无法读取的文件。</p>}
      </>}
      {state.step === 4 && <><div className="import-results" aria-live="polite">{state.results.map(result => <section className={`import-result ${result.kind}`} key={result.id}><strong>{result.title}</strong><p>{result.text}</p>{state.compression?.id === result.id && <section className="import-compression" aria-label="压缩导入">
          {state.compression.phase === 'consent' ? <><p>{compressionText(state.compression, compressionAccount)}</p><label className="import-consent"><input type="checkbox" checked={state.compression.consent} onChange={event => flow.setCompressionConsent(event.target.checked)} />我同意使用{compressionAccount}的额度压缩这条会话</label><div className="import-compression-actions"><Button variant="primary" disabled={!state.compression.consent} onClick={() => flow.agreeCompression()}>压缩并导入</Button><Button onClick={() => flow.skipCompression()}>跳过这条</Button></div></> : <><p role="status">{state.compression.phase === 'cancelling' ? '正在取消，等待主进程确认…' : state.compression.chunk ? `第 ${state.compression.chunk} / 共 ${state.compression.totalChunks} 块` : '正在准备压缩…'}</p><progress aria-label="压缩进度" max={state.compression.totalChunks || 1} value={state.compression.chunk ? state.compression.completed : undefined} /><small>{state.compression.chunk && state.compression.completed === state.compression.totalChunks ? '压缩完成，正在写入会话…' : '取消会停止余下的导入，已成功的会话保留。'}</small><div className="import-compression-actions"><Button disabled={state.compression.phase === 'cancelling' && !state.compression.error} onClick={() => flow.cancelCompression()}>取消压缩</Button></div></>}
          {state.compression.error && <ErrorState>{state.compression.error}</ErrorState>}
        </section>}{result.kind === 'error' && <small>尚未确认导入成功，请先查看窗口的会话记录，再决定是否重试。</small>}</section>)}</div>{state.sessions && <section className="import-session-summary"><strong>窗口会话记录</strong><p>当前：{state.sessions.currentTitle || (state.sessions.current ? '未命名会话' : '暂无当前会话')}</p><p>已保存 {state.sessions.total} 段会话</p></section>}{!state.busy && state.results.some(result => result.kind === 'success') && onOpenWindow && <Button onClick={() => onOpenWindow(state.windowId)}>打开窗口</Button>}{state.sessionError && <ErrorState>{state.sessionError}</ErrorState>}</>}
    </div>
  </Dialog>;
}
