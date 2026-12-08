import React, { useState } from 'react';
import { ArrowClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { ArrowUUpLeftIcon } from '@phosphor-icons/react/dist/csr/ArrowUUpLeft';
import IconButton from './IconButton.jsx';
import { copyTextOf } from './MessageCopyButton.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import { useSubmit } from './useSubmit.js';
import { conversationHidesFlow } from './FlowEvent.jsx';
import { turnRunning } from './windowStatus.js';
import Tooltip from './Tooltip.jsx';
import ActivityArc from './ActivityArc.jsx';
import './activity-indicator.css';
import './round-actions.css';

export const roundsBusy = (room, status) => turnRunning(status)
  || (!room?.disconnected && room?.activity != null && room.activity.endedAt == null);

export const replyDone = message => message.phase !== 'streaming';

export const holdsRoundEnd = message => !message.backgroundTask && !message.washResult && !message.washHint && !message.compaction
  && !message.separator && !message.command && !message.commandOutput && !(message.flow && conversationHidesFlow(message.flow));

export const roundEnd = message => ({ turn: message.turn ?? null, phase: message.phase, relay: Boolean(message.mainWindowReply), copyText: message.mainWindowReply ? null : copyTextOf(message) });

const finishedReply = message => message.role === 'assistant' && replyDone(message) && message.timelineSegment?.final !== false;

export function roundActionMessages(messages, rounds = [], active, busy) {
  const asked = new Set(messages.filter(message => message.role === 'user').map(message => message.clientMessageId));
  const answered = new Set(messages.filter(message => message.role === 'assistant'
    && (message.savedKey || message.text?.trim() || message.attachments?.length)).map(message => message.turnId));
  const byTurn = new Map(rounds
    .filter(round => round.turnId != null && (round.directMessage === false
      || (round.clientMessageId != null && asked.has(round.clientMessageId))))
    .map(round => [round.turnId, round]));
  const last = new Map(), unfinished = new Set(), replied = new Set(), replies = new Map();
  for (const [turnId, round] of byTurn) {
    const opener = messages.find(message => message.role !== 'assistant' && (message.rowId === round.messageId
      || (round.clientMessageId != null && message.clientMessageId === round.clientMessageId)
      || (round.directMessage === false && message.executionTurnId === turnId)));
    if (opener?.executionTurnId === turnId && holdsRoundEnd(opener)) last.set(turnId, opener);
  }
  for (const message of messages) {
    if (message.role !== 'assistant') {
      const turnId = message.executionTurnId;
      if (message.role === 'system' && (byTurn.has(turnId) || replies.has(turnId)) && holdsRoundEnd(message)) last.set(turnId, message);
      continue;
    }
    const turnId = message.turnId ?? message.id;
    const round = byTurn.get(turnId);
    if (!replyDone(message) || (message.timelineSegment?.sourceId || message.id) === active) unfinished.add(turnId);
    if (round) {
      if (round.directMessage === false && !answered.has(turnId)
        && (!message.turn || message.timelineSegment?.final === false
          || (message.mainWindowReply && !Number.isFinite(message.turn.durationMs)))) continue;
      replied.add(turnId);
    }
    if (finishedReply(message)) replies.set(turnId, message);
    last.set(turnId, message);
  }
  const newest = [...byTurn.values()].sort((a, b) => b.messageId - a.messageId)[0];
  if (busy && newest && !replied.has(newest.turnId)) unfinished.add(newest.turnId);
  const result = new Map();
  for (const [turnId, landing] of last) {
    const reply = replies.get(turnId) || null, done = !unfinished.has(turnId);
    const round = done ? byTurn.get(turnId) || null : null;
    if (reply && reply !== landing) result.set(reply.id, { round: null, end: null });
    if (round || reply) result.set(landing.id, { round, end: done && reply ? roundEnd(reply) : null });
  }
  return result;
}

export default function RoundActions({ round, disabled, onAction }) {
  const [confirm, setConfirm] = useState(null), check = useSubmit(), change = useSubmit();
  const direct = round.directMessage !== false;
  const execute = action => change.run(() => onAction(action, round.messageId), { onSuccess: () => setConfirm(null) });
  const choose = action => check.run(() => onAction('check', round.messageId), { onSuccess: checked => {
    if (!checked) return;
    if (action === 'retract' || checked.after > 1) setConfirm({ action, after: checked.after }); else execute(action);
  } });
  const retracting = confirm?.action === 'retract';
  const confirmLabel = change.pending ? <><ActivityArc animated arc={false} />{retracting ? '正在撤回…' : '正在重新生成…'}</> : retracting ? '撤回' : '重新生成';
  return <div className="round-actions">
    {direct && <Tooltip side="above"><IconButton aria-label="重新生成" aria-description="删除这一轮和后面的对话，再用你这句原话重新回答。" disabled={disabled || check.pending || change.pending} onClick={() => choose('regenerate')}><ArrowClockwiseIcon size={16} weight="light" aria-hidden="true" /></IconButton></Tooltip>}
    <Tooltip side="above"><IconButton aria-label="撤回" aria-description={direct ? '删除这一轮和后面的对话，你这句原话和附件回到输入框。' : '删除这一轮和后面的对话。'} disabled={disabled || check.pending || change.pending} onClick={() => choose('retract')}><ArrowUUpLeftIcon size={16} weight="light" aria-hidden="true" /></IconButton></Tooltip>
    {confirm && <ConfirmDialog className="round-confirm" title={retracting ? '撤回对话？' : '重新生成这一轮？'} titleId={`round-confirm-${round.messageId}`} aria-busy={change.pending || undefined} confirmLabel={confirmLabel} confirmDisabled={disabled || change.pending} cancelDisabled={change.pending} onCloseRequest={() => { if (!change.pending) setConfirm(null); }} onConfirm={() => execute(confirm.action)}>
      {retracting ? <p>撤回后会删除这一轮和后面共 {confirm.after} 轮的所有消息，不留任何备份。确定要撤回吗？{direct && '这句原话和附件会回到输入框。'}</p> : <p>会删除这一轮和后面的对话，共 {confirm.after} 轮。然后用这句原话重新回答。</p>}
    </ConfirmDialog>}
  </div>;
}
