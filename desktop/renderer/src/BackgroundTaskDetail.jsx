import React, { useEffect, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import BackgroundTaskLabel from './BackgroundTaskLabel.jsx';
import useScrollFollow, { useOutputPosition } from './scrollFollow.js';
import { createConversationSelectionReader } from './conversationSelectionReader.js';
import Tooltip from './Tooltip.jsx';
import './background-tasks.css';
import { useSubmit } from './useSubmit.js';

async function readTaskOutput(api, windowId, { sessionId, taskId, runId }, signal) {
  const data = await api(`/api/agent/${encodeURIComponent(windowId)}/background-tasks/${encodeURIComponent(taskId)}/output`, { signal, cache: 'no-store' });
  if (data.sessionId !== sessionId || data.taskId !== taskId || data.runId !== runId) throw new Error('stale output');
  if (data.kind === 'agent' ? !Array.isArray(data.steps) || data.steps.some(step => !['prompt', 'text', 'tool'].includes(step.type) || typeof step.text !== 'string') : !['bash', 'pi'].includes(data.kind) || typeof data.text !== 'string') throw new Error('invalid output');
  return data;
}

export default function BackgroundTaskDetail({ api, windowId, task, activeTask, disconnected, disabled, onSend, readingPosition }) {
  const { taskId, sessionId, runId } = task;
  const scope = JSON.stringify([windowId, sessionId, taskId, runId]);
  const [output, setOutput] = useState(null), [error, setError] = useState(''), [reading, setReading] = useState(false), [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState(''), [sent, setSent] = useState(false);
  const { pending: sending, error: sendError, run } = useSubmit({ errorText: () => '没有发进主对话，原话已保留，请重试。' });
  useEffect(() => {
    if (disconnected) return;
    const reader = createConversationSelectionReader(scope, signal => readTaskOutput(api, windowId, { sessionId, taskId, runId }, signal), { failure: () => '取不到这只任务的全过程。' });
    void reader.start(({ data, selection, reading, error }) => {
      if (data) setOutput({ scope: selection, data });
      setReading(reading); setError(error);
    });
    return reader.dispose;
  }, [api, windowId, taskId, sessionId, runId, scope, activeTask?.lastActivity, activeTask?.status, !!activeTask, disconnected, retry]);
  const data = output?.scope === scope ? output.data : null;
  const follow = useScrollFollow({ stickDeps: [data] });
  useOutputPosition(follow, readingPosition, !!data);
  const agent = task.kind === 'agent';
  const transferHint = agent ? activeTask ? '先发进主对话，由这个窗口的鼠转交，会多花它一轮。' : '先请主对话把它叫回来，再转交原话；能否继续，以主对话的结果为准。' : '话交给当前窗口判断，不发给命令，也不会自动重跑。';
  const transferLabel = agent ? activeTask ? '请主对话转交' : '请主对话叫回来' : '请当前窗口判断';
  const submit = event => {
    event.preventDefault();
    if (disabled || disconnected || !draft.trim()) return;
    return run(async () => {
      setSent(false);
      const request = agent ? activeTask ? '请将下面这段话转交给任务' : '请先尝试把已交回的任务叫回来，再转交下面这段话。任务' : '请判断下面这段关于后台命令的补充要求。任务';
      const boundary = agent ? '这是请求主对话处理，尚未确认该任务收到。' : '这不是发给正在运行的命令，不要自动重跑；请由当前窗口判断下一步。';
      const message = `${request} ${taskId}（${task.description || taskId}）。${boundary}\n\n${draft}`;
      if (!await onSend(message)) throw new Error('Message was not accepted');
    }, { onSuccess: () => { setDraft(current => current === draft ? '' : current); setSent(true); } });
  };
  return <section className="background-task-detail" aria-label="任务全过程">
    <header><Tooltip text={task.description || taskId}><h2>{task.description || taskId}</h2></Tooltip><span>{activeTask ? '正在运行' : '已结束'}</span></header>
    <p className="background-task-note"><BackgroundTaskLabel task={task} /> · {taskId}</p>
    {disconnected && <p className="background-task-note" role="status">暂时拿不到最新状态 · 保留上次收到的全过程</p>}
    {reading && !disconnected && <LoadingState>正在读取全过程…</LoadingState>}
    {error && !disconnected && <ErrorState>{error}<Button size="compact" disabled={reading || disabled} onClick={() => setRetry(value => value + 1)}>重试</Button></ErrorState>}
    <div ref={follow.scrollRef} className="background-task-output" onScroll={follow.onScroll} onWheel={follow.onWheel} onTouchStart={follow.onTouchStart} onTouchEnd={follow.onTouchEnd} onTouchCancel={follow.onTouchCancel} onPointerDown={follow.onPointerDown} onKeyDown={follow.onKeyDown}>{data && <>{data.truncated && <p className="background-task-note">只显示最后一段，更早内容未包含在这次返回中。</p>}{data.kind === 'agent'
      ? data.steps.length ? <ol>{data.steps.map((step, index) => <li key={index}><header><time>{step.at || '时间未知'}</time><strong>{step.type === 'prompt' ? '领到任务' : step.type === 'tool' ? step.tool : '说的话'}</strong></header><p className={step.type === 'tool' ? 'background-task-tool' : undefined}>{step.text}</p></li>)}</ol> : <EmptyState>还没有可显示的过程。</EmptyState>
      : data.text ? <pre>{data.text}</pre> : <EmptyState>还没有输出。</EmptyState>}</>}</div>
    <form className="background-task-compose" onSubmit={submit}><Field as="textarea" aria-label="给这只任务补一句要求" value={draft} disabled={disabled || disconnected || sending} onChange={event => { setDraft(event.target.value); setSent(false); }} rows={3} /><p className="background-task-note">{transferHint}</p><Button type="submit" busy={sending} disabled={disabled || disconnected || !draft.trim()}>{transferLabel}</Button>{sent && <p role="status">{agent ? '已发进主对话，尚未确认这只任务收到。' : '已发进主对话，尚未执行新命令。'}</p>}{sendError && <ErrorState>{sendError}</ErrorState>}</form>
  </section>;
}
