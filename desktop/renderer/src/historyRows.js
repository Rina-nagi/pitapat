// Turning one history row into one message, and merging a reply with what the feed already
// stored. Identity is the row id; the saved key only names an occurrence within a reply.

import { attachmentKey, attachmentIdentity, deliveryKinds, readAttachments, readBackgroundTask, backgroundTaskKey, readTurn, sessionBoundary, shellFields } from './messageFields.js';

export function fromHistory(row, roomName, occurrence = 0) {
  let metadata = {};
  try { metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || {}; } catch { /* historic text is still usable */ }
  metadata = metadata && typeof metadata === 'object' ? metadata : {};
  const attachments = readAttachments(metadata.attachments);
  const boundary = row.role === 'system' && metadata.type === 'session-start' ? sessionBoundary(metadata) : null;
  const delivery = row.role === 'system' && metadata.type === 'delivery'
    && deliveryKinds.has(metadata.delivery) ? metadata.delivery : null;
  const flow = row.role === 'system' && metadata.type === 'conversation-flow'
    && metadata.flow && typeof metadata.flow === 'object' ? metadata.flow : null;
  const compaction = row.role === 'system' && metadata.type === 'compaction' && typeof metadata.id === 'string'
    ? { id: metadata.id, phase: metadata.ok === true ? 'done' : 'failed', reason: metadata.reason,
      count: metadata.count, tokensBefore: metadata.tokensBefore, tokensAfter: metadata.tokensAfter,
      startedAt: metadata.startedAt || row.ts, endedAt: metadata.endedAt || row.ts } : null;
  const command = row.role === 'user' && metadata.type === 'command' && typeof metadata.command === 'string'
    ? metadata.command : null;
  const commandOutput = row.role === 'system' && metadata.type === 'command-output'
    ? { command: typeof metadata.command === 'string' ? metadata.command : null } : null;
  const shell = commandOutput?.command?.startsWith('!') ? shellFields(metadata, false) : null;
  const turn = row.role === 'assistant' ? readTurn(metadata.turn) : null,
    backgroundTask = row.role === 'system' ? readBackgroundTask(metadata) : null;
  const savedKey = JSON.stringify([row.ts, row.role, row.content, metadata.sender, occurrence,
    attachmentKey(attachments), ...(boundary ? [boundary.sessionBoundaryKey] : []),
    ...(delivery ? [`delivery:${delivery}`] : []), ...(flow ? [`flow:${flow.id || ''}`] : []),
    ...(compaction ? [`compaction:${compaction.id}`] : []),
    ...(backgroundTask ? [`background-task:${backgroundTaskKey(backgroundTask)}`] : []),
    ...(turn ? [`turn:${turn.id}`] : []), ...(shell?.id ? [`shell:${shell.id}`] : []),
    ...(typeof metadata.clientMessageId === 'string' ? [metadata.clientMessageId] : [])]);
  return { id: savedKey, savedKey, role: row.role, text: row.content || '', date: row.ts,
    attachments, name: row.role === 'user' ? 'You' : metadata.displayName || metadata.sender || roomName,
    phase: turn?.incomplete ? 'incomplete' : 'done',
    ...(typeof metadata.clientMessageId === 'string' ? { clientMessageId: metadata.clientMessageId } : {}),
    ...(metadata.interjection ? { interjection: metadata.interjection === 'undelivered' ? 'undelivered' : undefined } : {}),
    ...(turn ? { turn, turnId: turn.id } : {}),
    ...(row.role === 'assistant' && metadata.caller === 'main-window-message' && !turn?.mainWindowReplyTo
      ? { legacyMainWindowReply: true } : {}),
    ...(flow ? { flow, text: '' } : {}),
    ...(compaction ? { compaction, text: '' } : {}),
    ...(backgroundTask ? { backgroundTask, ...(metadata.backgroundPlacement ? { backgroundPlacement: metadata.backgroundPlacement } : {}) } : {}),
    ...(command ? { command } : {}), ...(commandOutput ? { commandOutput } : {}), ...(shell ? { shell } : {}),
    ...(delivery ? { delivery, ...(delivery === 'background' && typeof metadata.content === 'string' ? { deliveryContent: metadata.content } : {}) } : {}),
    ...(typeof metadata.executionTurnId === 'string' && metadata.executionTurnId ? { executionTurnId: metadata.executionTurnId } : {}), ...boundary,
    ...(row.id != null ? { rowId: row.id } : {}) };
}

export function historyMessages(rows, name) {
  const seen = new Map();
  return rows.map(row => {
    const first = fromHistory(row, name), occurrence = seen.get(first.savedKey) || 0;
    seen.set(first.savedKey, occurrence + 1);
    return occurrence ? fromHistory(row, name, occurrence) : first;
  });
}
// Older backends send rows without an id; newer ones do, and the id is what tells two rows of the
// same millisecond apart. A row the feed stored after this reply was sampled keeps its place: the
// reply cannot speak for it. A row stored before the reply was sampled and missing from it is gone.
function mergeLiveRows(current, saved, unmatched, savedTurnIds, savedShellIds, replyRowIds, replyStartedAt) {
  const rest = [];
  for (const message of current) {
    if (message.savedKey) {
      if (message.rowId != null && !replyRowIds.has(message.rowId)
        && (replyStartedAt == null || (message.arrivedAt != null && message.arrivedAt > replyStartedAt))) {
        rest.push(saved.some(item => item.id === message.id) ? { ...message, id: `row:${message.rowId}` } : message);
      }
      continue;
    }
    if (message.localOnly) { rest.push(message); continue; }
    if (message.compaction) {
      const at = typeof message.compaction.id === 'string'
        ? [...unmatched].find(i => saved[i].compaction?.id === message.compaction.id) : undefined;
      if (at !== undefined) { unmatched.delete(at); saved[at] = { ...message, ...saved[at], id: message.id, compaction: { ...message.compaction, ...saved[at].compaction } }; }
      else rest.push(message);
      continue;
    }
    if (message.backgroundTask) {
      const at = [...unmatched].find(i => saved[i].backgroundTask
        && backgroundTaskKey(saved[i].backgroundTask) === backgroundTaskKey(message.backgroundTask));
      if (at !== undefined) { unmatched.delete(at); saved[at] = { ...message, ...saved[at], id: message.id }; }
      else rest.push(message);
      continue;
    }
    if (message.washHint || message.washResult) { rest.push(message); continue; }
    const messageTurnId = message.turnId;
    const at = [...unmatched].find(i => message.shell?.id
      ? saved[i].shell?.id === message.shell.id
      : messageTurnId ? saved[i].turnId === messageTurnId
      : message.flow ? ['ts', 'kind', 'text'].every(key => saved[i].flow?.[key] === message.flow[key])
      : message.clientMessageId && saved[i].clientMessageId ? saved[i].clientMessageId === message.clientMessageId
      : message.sessionBoundaryKey
      ? saved[i].sessionBoundaryKey === message.sessionBoundaryKey
      : !saved[i].sessionBoundaryKey && saved[i].delivery === message.delivery
        && (!message.delivery || saved[i].date === message.date)
        && saved[i].role === message.role && saved[i].text === message.text
        && (message.optimistic
          ? attachmentIdentity(saved[i].attachments) === attachmentIdentity(message.attachments)
          : attachmentKey(saved[i].attachments) === attachmentKey(message.attachments))
        && message.phase !== 'streaming');
    if (at !== undefined) { unmatched.delete(at); saved[at] = { ...message, ...saved[at], id: message.id, optimistic: false, traces: message.traces }; }
    else if ((!messageTurnId || !savedTurnIds.has(messageTurnId)) && (!message.shell?.id || !savedShellIds.has(message.shell.id))) rest.push(message);
  }
  return rest;
}
export function reconcileHistory(rows, current, roomName, replyStartedAt = null) {
  const saved = historyMessages(rows, roomName);
  const replyRowIds = new Set(rows.map(row => row.id).filter(id => id != null));
  const byRow = new Map(current.filter(item => item.rowId != null).map(item => [item.rowId, item]));
  const byKey = new Map(current.filter(item => item.savedKey && item.rowId == null).map(item => [item.savedKey, item]));
  const savedTurnIds = new Set(saved.map(item => item.turnId).filter(Boolean));
  const savedShellIds = new Set(saved.map(item => item.shell?.id).filter(Boolean));
  const claimed = saved.map(item => (item.rowId != null ? byRow.get(item.rowId) : undefined) || byKey.get(item.savedKey) || null);
  const unmatched = new Set(claimed.map((item, i) => item ? -1 : i).filter(i => i >= 0));
  for (let i = 0; i < saved.length; i++) if (claimed[i]) {
    const current = claimed[i], history = saved[i];
    saved[i] = { ...current, ...history, id: current.id, ...(history.compaction ? { compaction: { ...current.compaction, ...history.compaction } } : {}) };
    if (!history.clientMessageId) delete saved[i].clientMessageId;
  }
  const shownIds = new Set(saved.filter((_, i) => claimed[i]).map(item => item.id));
  for (let i = 0; i < saved.length; i++) if (!claimed[i]) {
    if (shownIds.has(saved[i].id) && saved[i].rowId != null) saved[i] = { ...saved[i], id: `row:${saved[i].rowId}` };
    shownIds.add(saved[i].id);
  }
  const positions = new Map(current.map((message, index) => [message.id, index]));
  const rest = mergeLiveRows(current, saved, unmatched, savedTurnIds, savedShellIds, replyRowIds, replyStartedAt);
  const result = [...saved, ...rest].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  for (const message of current.filter(item => item.washResult)) {
    const at = result.indexOf(message);
    const next = result.findIndex(item => Date.parse(item.date) === Date.parse(message.date)
      && positions.get(item.id) > positions.get(message.id));
    if (next >= 0 && at > next) { result.splice(at, 1); result.splice(next, 0, message); }
  }
  return result;
}
