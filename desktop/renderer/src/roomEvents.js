import { activityForEvent, applyAgentEvent } from './messages.js';
import { clockSample } from './deviceClock.js';

export function sameRoundIds(first, second) {
  return first.length === second.length && first.every(id => second.includes(id));
}

export const emptyRoom = id => ({ id, state: 'unknown', messages: [], active: null, context: null, provider: null });

export const quotaKey = quota => (quota?.provider ? `${quota.provider}${quota.account ? `/${quota.account}` : ''}` : null);

export function mergeQuota(current, quota) {
  if (!quota?.provider) return current;
  const key = quotaKey(quota);
  const previous = current[key];
  const staleWindow = previous?.observedAt && (quota.observedAt
    ? Date.parse(quota.observedAt) < Date.parse(previous.observedAt) : quota.billing);
  const resetCredits = previous?.resetCredits && (!quota.resetCredits || (previous.resetCredits.observedAt && (!quota.resetCredits.observedAt
    || Date.parse(quota.resetCredits.observedAt) < Date.parse(previous.resetCredits.observedAt)))) ? previous.resetCredits : quota.resetCredits;
  if (staleWindow && resetCredits === previous.resetCredits) return current;
  const next = staleWindow ? previous : { ...quota, clock: quota.now ? clockSample({ now: quota.now }, Date.now()) : null };
  return { ...current, [key]: { ...next, ...(resetCredits ? { resetCredits } : {}) } };
}

// 别的窗要不要跟着重画，只看这几样粗状态；出字、thinking、tool 不在这里，所以它们不重画。
export const coarseRoom = room => JSON.stringify(room ? [room.state, room.disconnected === true, room.approvalsReady === true,
  room.wash?.phase || null, room.sessionPending === true,
  Object.values(room.approvals || {}).filter(request => !request.decision).map(request => request.requestId).sort()] : null);

// Keep resolved IDs as tombstones so delayed events cannot revive an old prompt.
export function approvalEvent(room, event) {
  const approvals = { ...room.approvals };
  const current = approvals[event.requestId];
  if (event.type === 'approval') {
    if (!current?.decision) approvals[event.requestId] = { ...event, receivedAt: current?.receivedAt || new Date().toISOString() };
  } else approvals[event.requestId] = { ...current, requestId: event.requestId, decision: event.decision };
  return { ...room, approvals };
}
export function approvalSnapshot(room, pending) {
  let next = room;
  const ids = new Set(pending.map(request => request.requestId));
  for (const request of Object.values(room.approvals || {})) {
    if (!request.decision && !ids.has(request.requestId)) next = approvalEvent(next, { type: 'approval:resolved', requestId: request.requestId, decision: 'resolved' });
  }
  for (const request of pending) next = approvalEvent(next, { ...request, type: 'approval' });
  return { ...next, approvalsReady: true };
}
// The device's room feed went down: a wash or compaction still under way can no longer be
// confirmed, and pending approvals wait for the next connection's snapshot.
export function feedDownRoom(room) {
  const washed = room.wash?.phase === 'start'
    ? applyAgentEvent(room, { type: 'wash', phase: 'unknown', text: '连接断开，暂时无法确认洗脸结果。请稍后查看会话记录。' })
    : room;
  return { ...washed, approvalsReady: false,
    messages: washed.messages.map(message => message.compaction?.phase === 'start'
      ? { ...message, compaction: { ...message.compaction, phase: 'unknown' } } : message) };
}
export function beginPendingSend(room, id, now) {
  if (room.activity && room.activity.endedAt == null) return room;
  const activity = activityForEvent(room, { type: 'activity', phase: 'waiting_model' }, now);
  return { ...room, pendingSend: { id, activity }, activity };
}
export function clearPendingSend(room, id) {
  if (room.pendingSend?.id !== id) return room;
  const ownsActivity = room.activity?.id === room.pendingSend.activity.id;
  return { ...room, pendingSend: null, ...(ownsActivity ? { activity: null } : {}) };
}
export function clearLoginHeld(room) {
  if (!room.messages.some(message => message.loginHeld)) return room;
  return { ...room, messages: room.messages.map(message => message.loginHeld ? { ...message, loginHeld: undefined } : message) };
}
export function releaseLoginHeld(room, login, now) {
  if (login?.needed) return room;
  const held = room.messages.filter(message => message.loginHeld);
  if (!held.length) return room;
  return beginPendingSend(clearLoginHeld(room), held.at(-1).clientMessageId, now);
}
function isProgressEvent(event) {
  if (['activity', 'thinking', 'tool', 'chunk', 'text:end', 'reply', 'done', 'failure', 'error'].includes(event.type)) return true;
  if (event.type === 'flow' && event.turn) return true;
  return event.type === 'state' && event.state !== 'idle';
}
function isHeldDeliveryEvent(event) {
  return ['activity', 'thinking', 'tool', 'chunk', 'text:end', 'reply'].includes(event.type);
}
export function roomEvent(room, event) {
  if (isHeldDeliveryEvent(event)) room = clearLoginHeld(room);
  const pending = room.pendingSend;
  const progress = Boolean(pending && isProgressEvent(event));
  if (progress) room = { ...room, pendingSend: null,
    activity: room.activity && room.activity.endedAt == null ? room.activity : pending.activity };
  // Waiting for a decision is still the same turn, including any running tool trace.
  if (event.type === 'state' && event.state === 'waiting_approval') return { ...room, state: event.state };
  const next = applyAgentEvent(room, event);
  if (!pending || progress) return next;
  const activity = next.activity && next.activity.endedAt == null ? next.activity : pending.activity;
  return { ...next, pendingSend: activity === pending.activity ? pending : { ...pending, activity }, activity };
}
