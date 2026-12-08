// 没结主线详情页的话事块：选一个工作区，「开副窗聊」或「和主窗聊」。
// 讨论中的线原来的「和主 Agent 聊」并进这里——设了主 Agent 就默认选中它的工作区，
// 没设不预选，不选时两个钮都不能点。分支线、已完成、已归档的线不由这里进（BoardPage 不挂这块）。
import React, { useEffect, useRef, useState } from 'react';
import Button from '../Button.jsx';
import { ErrorState } from '../StatusMessage.jsx';
import { useSubmit } from '../useSubmit.js';
import { isOfflineError } from './board-data.js';
import { boardApiErrorMessage } from './board-api-error.js';
import { useBoardRead } from './board-read-store.js';
import { mainAgentHint, workspaceName } from './board-main-agent.js';
import { awakeSidesFor, matchingSideWindow, windowKnown, workspaceSideState } from './board-side-window.js';

const WAIT_FOR_ROSTER_MS = 10000;
const QUEUE_REFRESH_MS = 5000;

function forwardErrorMessage(error) {
  const notice = boardApiErrorMessage(error, '请求失败');
  if (error?.status === 409 && error.code === 'main_agent_unavailable') {
    const advice = ['missing', 'invalid', 'unknown_workspace'].includes(error.problem) ? '请去设置页选主 Agent。'
      : error.problem === 'no_window' ? '主 Agent 的工作区还没有窗口，请先在那里开一个。'
        : error.problem === 'ambiguous' ? '主 Agent 的工作区主窗不止一个，分不清该交给谁。' : '';
    return advice ? `${notice} ${advice}` : notice;
  }
  return error?.status >= 500 && error.status < 600 && !error.code ? `没递过去。${notice}` : notice;
}

function forwardedNotice(forwarded, threadName, workspaces, agents) {
  const workspace = workspaceName(workspaces, forwarded.workspace);
  const name = agents?.[forwarded.window]?.displayName || '那个窗口';
  if (forwarded.queued) return forwarded.target === 'main_agent'
    ? `「${threadName}」已交给主 Agent，它那边副窗已满，正在排队；有空位就递过去。`
    : `${workspace} 这条线的副窗已满，「${threadName}」已排队；有空位就递过去。`;
  if (forwarded.target === 'main') return `已把「${threadName}」交给 ${workspace} 的主窗「${name}」。`;
  if (forwarded.target === 'side') return `已把「${threadName}」交给 ${workspace} 在这条线上的副窗「${name}」。`;
  if (forwarded.target === 'main_agent') return `${workspace} 这边没有能接的主窗，也没有这条线的副窗，已把「${threadName}」交给主 Agent「${name}」。`;
  return `已把「${threadName}」转给 ${workspace} 的主窗，它的回话在那个窗口里看得到。`;
}

const deskSteps = {
  ambiguous: '收掉主 Agent 工作区里多出来的主窗，或在设置页换一个主 Agent。',
  no_window: '在主 Agent 的工作区开一个窗口。',
};

function ReadFailure({ loadError, sideWindows, onReread }) {
  const missing = [loadError && `主 Agent 读不到（${loadError}）`, sideWindows === null && '副窗清单读不到'].filter(Boolean);
  if (!missing.length) return null;
  return <div className="thread-actions-failure"><ErrorState as="p">{missing.join('；')}。</ErrorState><Button size="compact" onClick={onReread}>重新读取</Button></div>;
}

function ActionFailure({ reason, operation, deskHint, retryable, onRetry }) {
  const deskStep = deskHint && operation === 'forward' && reason?.code === 'main_agent_unavailable' ? deskSteps[reason.problem] : null;
  const transient = retryable && (isOfflineError(reason) || (reason?.status >= 500 && reason.status < 600));
  return <>
    {deskStep && <p className="idea-action-message">请到电脑上处理：{deskStep}</p>}
    {transient && <Button size="compact" onClick={onRetry}>重新试</Button>}
  </>;
}

export default function BoardThreadActions({
  api, thread, workspaces, agents, sideWindows, sideWindowWorkspaces, refreshSideWindows,
  onOpenWindow, onNotice, onShowWorkspace, rereadable, retryable, deskHint,
}) {
  const [selected, setSelected] = useState(''), [readRound, setReadRound] = useState(0);
  const { mainAgent, loadError } = useBoardRead({ mainAgent: null, loadError: '' }, [api, readRound], async ({ signal, readStep, commit }) => {
    try {
      const agent = await readStep(() => api('/api/main-agent', { signal }));
      commit({ mainAgent: agent || null, loadError: '' });
    } catch (error) { commit({ mainAgent: null, loadError: boardApiErrorMessage(error, '请求失败') }); }
  });
  const { pending, error, setError, run } = useSubmit({ errorText: reason => ({ reason }) });
  const [operation, setOperation] = useState(null);
  const [screen, setScreen] = useState('actions');
  const [queue, setQueue] = useState(null);
  const [waiting, setWaiting] = useState(null);
  const [forwarded, setForwarded] = useState(null);
  const [message, setMessage] = useState('');
  const userPicked = useRef(false);
  const waitTimer = useRef(null);

  useEffect(() => {
    if (!userPicked.current && mainAgent?.workspace && mainAgent?.window && !mainAgent?.problem) setSelected(mainAgent.workspace);
  }, [mainAgent]);
  useEffect(() => () => { if (waitTimer.current) clearTimeout(waitTimer.current); }, [api]);

  const openKnownWindow = id => {
    const name = (Array.isArray(sideWindows) ? sideWindows : []).find(item => item?.id === id)?.displayName || agents?.[id]?.displayName || id;
    if (waitTimer.current) clearTimeout(waitTimer.current);
    waitTimer.current = null;
    setWaiting(null);
    setScreen('actions');
    onNotice?.(`已打开「${name}」并跳到聊天`);
    onOpenWindow?.(id);
  };

  useEffect(() => {
    if (!waiting || waiting.timedOut || !windowKnown(waiting.id, agents, workspaces, sideWindows)) return;
    openKnownWindow(waiting.id);
  }, [waiting, agents, workspaces, sideWindows]);

  useEffect(() => {
    if (screen !== 'queue') return undefined;
    const timer = setInterval(() => refreshSideWindows?.(), QUEUE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [screen, refreshSideWindows]);

  useEffect(() => {
    if (screen !== 'queue' || !queue) return;
    const side = matchingSideWindow(sideWindows, queue.workspace, thread.name);
    if (side && windowKnown(side.id, agents, workspaces, sideWindows)) openKnownWindow(side.id);
  }, [screen, queue, sideWindows, agents, workspaces, thread.name]);

  const choose = value => {
    userPicked.current = true;
    setSelected(value);
    setForwarded(null);
    setMessage('');
    setError(null);
  };

  function openSideWindow() {
    if (!selected) return;
    return run(() => {
      setOperation('open');
      setMessage('');
      return api('/api/board/thread/side-window', { method: 'POST', body: { workspace: selected, thread: thread.name } });
    }, { onSuccess: result => {
      if (result?.queued) {
        setQueue({ ...result, workspace: selected });
        setScreen('queue');
      } else if (result?.id && result?.existing) {
        onOpenWindow?.(result.id);
      } else if (result?.id) {
        setWaiting({ id: result.id, timedOut: false });
        waitTimer.current = setTimeout(() => {
          setWaiting(current => (current?.id === result.id ? { ...current, timedOut: true } : current));
          setMessage('开好了，在窗口列表里');
        }, WAIT_FOR_ROSTER_MS);
      } else {
        setMessage('后台没有返回新窗口。');
      }
    } });
  }

  function forwardThread() {
    if (!selected) return;
    return run(async () => {
      setOperation('forward');
      setMessage('');
      setForwarded(null);
      const { window, workspace, target, queued } = await api('/api/board/thread/forward', { method: 'POST', body: { workspace: selected, thread: thread.name } });
      return { window, workspace: workspace || selected, target, queued };
    }, { onSuccess: setForwarded });
  }

  const back = () => {
    setScreen('actions');
    setQueue(null);
    setMessage('');
  };

  if (screen === 'queue') {
    const workspace = workspaceName(workspaces, queue?.workspace);
    const state = workspaceSideState(sideWindowWorkspaces, queue?.workspace);
    const awake = awakeSidesFor(sideWindows, queue?.workspace);
    return <section className="idea-state-panel">
      <span className="badge queue">排队中</span>
      <h2>{workspace} 的副窗已经满了</h2>
      <p>当前 {state?.awake ?? '读不到'} / {state?.limit ?? '读不到'} 个副窗醒着。「{thread.name}」已排队；有一个副窗收掉后，系统会自动开窗并跳到对应聊天。</p>
      <div className="queue-window-list">
        <h3>{workspace} 当前副窗</h3>
        {awake.length ? awake.map(side => <p key={side.id}>{side.displayName || agents?.[side.id]?.displayName || side.id}</p>) : <p className="muted">当前醒着的副窗读不到。</p>}
      </div>
      <div className="idea-state-actions">
        <Button variant="primary" size="compact" className="queue-workspace" onClick={() => onShowWorkspace?.(queue?.workspace)}>查看工作区窗口</Button>
        <Button variant="secondary" size="compact" className="queue-back" onClick={back}>返回这条线</Button>
      </div>
    </section>;
  }

  const existing = selected ? matchingSideWindow(sideWindows, selected, thread.name) : null;
  const requesting = pending && operation === 'open', forwarding = pending && operation === 'forward';
  const busy = pending || waiting?.timedOut === false;
  const notice = error ? (operation === 'forward' ? forwardErrorMessage(error.reason) : boardApiErrorMessage(error.reason, '请求失败')) : message;
  const openLabel = requesting ? '正在开副窗…' : waiting?.timedOut === false ? '正在等窗口列表…' : existing ? '去那个窗口' : '开副窗聊';
  return <div className="idea-actions thread-actions">
    <div className="thread-actions-row">
      <select className="thread-actions-select" value={selected} onChange={event => choose(event.target.value)} aria-label="选一个工作区">
        <option value="">选一个工作区</option>
        {(Array.isArray(workspaces) ? workspaces : []).map(workspace => (
          <option key={workspace.id} value={workspace.id}>{workspace.displayName || workspace.id}</option>
        ))}
      </select>
      <Button variant="primary" size="compact" disabled={!selected || busy} onClick={existing ? () => onOpenWindow?.(existing.id) : openSideWindow}>
        {openLabel}
      </Button>
      <Button variant="primary" size="compact" disabled={!selected || busy} onClick={forwardThread}>
        {forwarding ? '正在转…' : '和主窗聊'}
      </Button>
    </div>
    {rereadable && <ReadFailure loadError={loadError} sideWindows={sideWindows} onReread={() => { setReadRound(round => round + 1); refreshSideWindows?.(); }} />}
    <small>{(!rereadable && loadError) || (mainAgent?.problem
      ? mainAgentHint({ mainAgent, workspaces, agents, threadName: thread.name }).text
      : (selected ? '' : '先选一个工作区，再开副窗或和主窗聊。'))}</small>
    {notice && <p className="idea-action-message">{notice}</p>}
    {error && <ActionFailure reason={error.reason} operation={operation} deskHint={deskHint} retryable={retryable} onRetry={operation === 'forward' ? forwardThread : openSideWindow} />}
    {forwarded && <p className="idea-action-message">
      {forwardedNotice(forwarded, thread.name, workspaces, agents)}
      {!forwarded.queued && <Button variant="link" size="compact" className="thread-goto-button" onClick={() => onOpenWindow?.(forwarded.window)}>去那个窗口</Button>}
    </p>}
  </div>;
}
