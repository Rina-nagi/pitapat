import React, { useEffect, useState } from 'react';
import { useSubmit } from './useSubmit.js';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { avatarFor } from './avatars.js';
import Button from './Button.jsx';
import Dialog from './Dialog.jsx';
import Field from './Field.jsx';
import Tooltip from './Tooltip.jsx';

export function MeetingPendingBadge({ count }) {
  return count > 0 ? <span className="window-approval-badge meeting-pending-badge" aria-label={`${count}个会议申请等你确认`}>待审 · {count}</span> : null;
}

export function MeetingRequestEditor({ request, agents, mode, disabled, saving, error, onSubmit, onClose }) {
  const [topic, setTopic] = useState(request.topic), [members, setMembers] = useState(() => [...new Set([request.requester, ...request.members])]);
  const [reason, setReason] = useState(''), [topicError, setTopicError] = useState('');
  const reject = mode === 'reject';
  const close = () => { if (!saving) onClose(); };
  const submit = event => {
    event.preventDefault();
    if (saving || disabled) return;
    if (!reject && !topic.trim()) { setTopicError('请先写一个会议主题。'); return; }
    setTopicError('');
    return onSubmit(reject ? { decision: 'reject', reason: reason.trim() } : { decision: 'approve', topic: topic.trim(), members });
  };
  const options = [...new Set([...members, ...Object.keys(agents).filter(id => agents[id].transport !== 'terminal')])];
  return <Dialog className="meeting-request-dialog" aria-label={reject ? '拒绝会议申请' : '修改会议申请'} title={reject ? '拒绝会议申请' : '改一下再同意'} onCloseRequest={close} closeOnBackdrop onSubmit={submit} actions={<><Button disabled={saving} onClick={close}>取消</Button><Button variant={reject ? 'danger' : 'primary'} type="submit" disabled={saving || disabled}>{saving ? '正在处理…' : reject ? '确认拒绝' : '同意并开会'}</Button></>}>
      <p className="meeting-editor-description">{request.topic}</p>
      {reject ? <label>理由（可不填）<Field as="textarea" value={reason} disabled={saving || disabled} onChange={event => setReason(event.target.value)} placeholder="给申请的鼠留句话…" /></label> : <>
        <label>会议主题<Field value={topic} disabled={saving || disabled} onChange={event => setTopic(event.target.value)} autoFocus /></label>
        <fieldset disabled={saving || disabled}><legend>参会成员</legend><div className="meeting-member-options">{options.map(id => <label key={id}><input type="checkbox" checked={members.includes(id)} disabled={id === request.requester} onChange={event => setMembers(current => event.target.checked ? [...current, id] : current.filter(member => member !== id))} /><span>{agents[id]?.displayName || id}{id === request.requester ? ' · 申请人' : !agents[id] ? ' · 窗口不可用' : ''}</span></label>)}</div></fieldset>
      </>}
      {(topicError || error) && <ErrorState>{topicError || error}</ErrorState>}
      {disabled && <LoadingState>正在确认连接和申请状态…</LoadingState>}
  </Dialog>;
}

export default function MeetingApprovalCard({ request, agents = {}, avatars = {}, onAnswer, disabled = false }) {
  const [editor, setEditor] = useState(null), [acknowledged, setAcknowledged] = useState(false);
  const { pending: saving, error, setError, run } = useSubmit({ errorText: failure => failure?.message || '处理未成功，请重试。' });
  const resolved = request.status !== 'pending';
  useEffect(() => { if (resolved) { setEditor(null); setError(null); } }, [resolved]);
  const name = id => agents[id]?.displayName || id;
  const locked = disabled || !onAnswer || saving || acknowledged;
  const openEditor = mode => { setError(null); setEditor(mode); };
  const answer = payload => {
    if (locked || resolved) return;
    return run(() => onAnswer(request.id, payload), { onSuccess: () => { setAcknowledged(true); setEditor(null); } });
  };
  const approved = request.status === 'approved';
  return <article className={`meeting-request-card approval-card-frame ${resolved ? 'resolved' : ''}`} aria-label={`${name(request.requester)}的会议申请`}>
    <header className="approval-eyebrow"><span>会议申请</span><span className="approval-state">{resolved ? approved ? '已同意' : request.status === 'rejected' ? '已拒绝' : '已处理' : '等你确认'}</span></header>
    <h3>{request.topic}</h3><p className="meeting-requester approval-card-meta">{name(request.requester)} 申请</p>
    <div className="meeting-request-members" aria-label="参会成员">{[...new Set([request.requester, ...request.members])].map(id => <Tooltip key={id} text={name(id)}><span><img src={avatars[id] || avatarFor(id, undefined, name(id))} alt="" /><span>{name(id)}</span></span></Tooltip>)}</div>
    {request.reason && <p className="meeting-request-reason">{request.reason}</p>}
    {resolved ? <p className="meeting-request-outcome approval-result" role="status">{approved ? `已同意 · 会议室 ${request.topic || request.meetingId}` : request.status === 'rejected' ? `已拒绝${request.decisionReason ? ` · ${request.decisionReason}` : ''}` : '申请已不在待审列表中，处理结果暂未同步。'}</p> : <>
      <div className="meeting-request-actions approval-actions"><Button variant="primary" type="button" disabled={locked} onClick={() => answer({ decision: 'approve' })}>同意</Button><Button type="button" disabled={locked} onClick={() => openEditor('edit')}>改一下再同意</Button><Button variant="ghost" type="button" disabled={locked} onClick={() => openEditor('reject')}>拒绝</Button></div>
      {(saving || acknowledged) && <LoadingState>{saving ? '正在处理…' : '正在同步处理结果…'}</LoadingState>}
      {!onAnswer && <p className="approval-result">审批还没接上</p>}{disabled && onAnswer && !saving && <LoadingState>正在确认连接和申请状态…</LoadingState>}
      {error && <ErrorState>{error}</ErrorState>}
    </>}
    {editor && !resolved && <MeetingRequestEditor key={editor} request={request} agents={agents} mode={editor} disabled={disabled || !onAnswer || acknowledged} saving={saving} error={error} onSubmit={answer} onClose={() => setEditor(null)} />}
  </article>;
}
