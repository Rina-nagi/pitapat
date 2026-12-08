import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import { isComposing } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';

const outcomes = { allow: '已允许这一次', deny: '已拒绝', allow_session: '当前会话已允许这个工具', cancelled: '请求已取消，无需确认', resolved: '请求已处理或失效' };

const choices = [['allow', '允许'], ['deny', '拒绝'], ['allow_session', '这次会话都允许这个工具']];

export default function ApprovalCard({ request, name, onAnswer, disabled = false, keyboardRef }) {
  const { pending: saving, error, setError, run } = useSubmit({ errorText: error => error.message || '回答未成功，请重试。' });
  const selection = useRef(0);
  const [highlight, setHighlight] = useState(null);
  useEffect(() => { if (request.decision) setError(''); }, [request.decision]);
  const answer = decision => {
    if (disabled || request.decision) return;
    return run(() => onAnswer(decision));
  };
  useImperativeHandle(keyboardRef, () => ({ handleKey(event) {
    if (!['ArrowUp', 'ArrowDown', 'Enter', '1', '2', '3'].includes(event.key) || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || isComposing(event)) return false;
    event.preventDefault();
    if (saving || disabled || request.decision || event.repeat) return true;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      selection.current = (selection.current + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
      setHighlight(selection.current);
    } else {
      const index = event.key === 'Enter' ? selection.current : Number(event.key) - 1;
      if (choices[index]) { selection.current = index; setHighlight(index); void answer(choices[index][0]); }
    }
    return true;
  } }));
  return <section className={`approval-card approval-card-frame ${request.decision ? 'resolved' : ''}`} data-approval={request.requestId} data-approval-pending={!request.decision || undefined} aria-label={`${name}的工具确认`}>
    <div className="approval-eyebrow"><span>{name} · 工具确认</span><span className="approval-state">{request.decision ? '已处理' : '等你确认'}</span></div>
    <h3>{request.title || request.tool || '请求使用工具'}</h3>
    {request.source === 'mcp' && <p className="approval-server approval-card-meta">MCP · {request.server || '服务器名称未提供'}</p>}
    <details><summary>查看参数</summary><pre>{JSON.stringify({ tool: request.tool, input: request.input }, null, 2)}</pre></details>
    {request.decision ? <p className="approval-result" role="status">{outcomes[request.decision] || '请求已处理'}</p> : <>
      <div className="approval-actions">{choices.map(([decision, label], index) => <Button variant={index === 0 ? 'primary' : index === 2 ? 'ghost' : 'secondary'} key={decision} data-keyboard-selected={!!keyboardRef && highlight === index || undefined} disabled={disabled || saving} onClick={() => answer(decision)}>{label}</Button>)}</div>
      {saving && <LoadingState>正在回答…</LoadingState>}{disabled && !saving && <LoadingState>正在确认连接和请求状态…</LoadingState>}
    </>}
    {!request.decision && error && <ErrorState>{error}</ErrorState>}
  </section>;
}
