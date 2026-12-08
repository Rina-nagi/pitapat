import { activityWordsFor, syncActivityWord } from './activityWords.js';
import { turnRunning } from './windowStatus.js';
import { backgroundTaskKey, deliveryKinds, readAttachments, readBackgroundTask, readTurn, sessionBoundary, shellFields } from './messageFields.js';
import { activateLiveTurn, appendBackgroundTaskMessage, finishActiveTurn, liveTurn, prepareTurnEvent } from './liveTurn.js';
export { fromHistory, historyMessages, reconcileHistory } from './historyRows.js';

function replaceRecordedTurn(message, value) {
  const turn = readTurn(value);
  return turn ? { ...message, turn, turnId: turn.id } : message;
}
export function replaceTurnSnapshot(room, value) {
  if (value === null) return { ...room, active: null, activity: room.active ? null : room.activity, messages: room.messages.filter(message => message.id !== room.active) };
  const snapshot = readTurn(value);
  if (!snapshot) throw new Error('Invalid turn snapshot');
  room = activateLiveTurn(room, snapshot.id, snapshot.startedAt);
  const turn = { ...snapshot, items: snapshot.items.map(item => item.type === 'text' && Number.isFinite(item.durationMs) && !item.endedAt
    ? { ...item, endedAt: new Date(Date.parse(item.startedAt) + item.durationMs).toISOString() } : item) };
  const old = room.messages.find(message => message.id === room.active);
  const id = old?.id || crypto.randomUUID();
  const message = replaceRecordedTurn({ id, role: 'assistant', name: room.id, date: turn.startedAt,
    text: turn.items.filter(item => item.type === 'text').map(item => item.text || '').join(''), phase: 'streaming',
    traces: turn.items.filter(item => item.type !== 'text').map(item => item.type === 'tool' ? { ...item, label: item.name } : { ...item }),
  }, turn);
  const startedAt = Date.parse(turn.startedAt) || Date.now();
  const previous = old?.turnId === turn.id ? room.activity : null;
  const activity = previous || activityForEvent({ ...room, activity: null }, { type: 'activity', phase: 'waiting_model' }, startedAt);
  const running = turn.items.findLast(item => item.status === 'running' || (item.type === 'text' && !item.endedAt));
  const phase = running?.type === 'tool' ? 'running_tool' : running?.type === 'thought' ? 'thinking'
    : running?.type === 'text' ? 'streaming' : turn.items.at(-1)?.kind === 'retry' ? 'retrying' : 'waiting_model';
  const tools = turn.items.filter(item => item.type === 'tool').map(item => ({
    id: item.id, name: item.name || 'tool', status: item.status,
    startedAt: Date.parse(item.startedAt) || startedAt,
    endedAt: item.status === 'running' ? null : (Date.parse(item.endedAt) || (Date.parse(item.startedAt) || startedAt) + (item.durationMs || 0)),
  }));
  return { ...room, active: id, activity: { ...activity, phase, startedAt, endedAt: null,
    stageStartedAt: Date.parse(running?.startedAt) || startedAt, tools, effort: room.effort || activity.effort },
    messages: [...room.messages.filter(item => item.id !== room.active && item.turnId !== turn.id), message] };
}
function shellEvent(room, event) {
  const previous = room.messages.find(message => message.shell?.id === event.id);
  const done = event.type === 'shell:done';
  if (!done && previous?.shell && !previous.shell.running) return room;
  const command = `!${event.command.replace(/^!/, '')}`;
  const message = { ...previous, id: previous?.id || `shell:${event.id}`, role: 'system', phase: 'done',
    commandOutput: { command }, date: done ? event.ts : previous?.date || event.startedAt || new Date().toISOString(),
    text: done ? event.output : event.type === 'shell:output' ? Array.from((previous?.text || '') + event.text).slice(-16 * 1024).join('') : previous?.text || '',
    shell: { ...previous?.shell, ...shellFields(event, !done), inferred: false } };
  return { ...room, messages: previous ? room.messages.map(item => item === previous ? message : item) : [...room.messages, message] };
}
export function roundMessageMatches(message, originals) {
  return originals.some(original => original.savedKey ? original.savedKey === message.savedKey
    : original.turnId ? original.turnId === message.turnId
    : original.clientMessageId ? original.clientMessageId === message.clientMessageId
    : original.id === message.id);
}
export function removeRoundMessages(room, messageIds, preserveActive, removal) {
  const removed = new Set(messageIds);
  if (!removed.size) return room;
  const owners = { clients: new Set((removal?.rounds || room.rounds || []).filter(round => removed.has(round.messageId)).map(round => round.clientMessageId).filter(Boolean)),
    turns: new Set((removal?.rounds || room.rounds || []).filter(round => removed.has(round.messageId)).map(round => round.turnId).filter(Boolean)) };
  const independent = new Set(room.messages.filter(message => message.backgroundPlacement === 'standalone').map(message => message.id));
  const candidates = new Set([...(removal?.unrecorded || room.messages.filter(message => !message.savedKey && !message.localOnly).map(message => message.id))].filter(id => !independent.has(id)));
  const selected = message => (removed.has(message.rowId) || owners.clients.has(message.clientMessageId)
    || owners.turns.has(message.turnId || message.executionTurnId))
    && (!removal || roundMessageMatches(message, removal.messages));
  const first = room.messages.findIndex(selected);
  const messages = room.messages.filter((message, index) => {
    if (independent.has(message.id) || (preserveActive && message.id === room.active)) return true;
    return !selected(message) && !(first >= 0 && index >= first && candidates.has(message.id));
  });
  const active = messages.some(message => message.id === room.active) ? room.active : null;
  const roundUnrecorded = new Set([...(room.roundUnrecorded || []), ...[...candidates].filter(id => !(preserveActive && id === room.active))]);
  return { ...room, messages, active, ...(active ? {} : { activity: null, pendingSend: null }), rounds: [], roundUnrecorded };
}
// Activity is a per-room view of live events, independent of chat message rendering.
const activeActivity = activity => activity && activity.endedAt == null;
function activityWord(compactKind) {
  const words = activityWordsFor(compactKind);
  return words.length ? words[Math.floor(Math.random() * words.length)] : '';
}
function endActivity(activity, phase, now) {
  if (!activeActivity(activity)) return activity;
  return { ...activity, phase, endedAt: now,
    tools: activity.tools.map(tool => tool.status === 'running' ? { ...tool, status: 'incomplete' } : tool) };
}
export function activityForEvent(room, event, now = Date.now()) {
  let activity = syncActivityWord(room.activity, room.compactKind);
  const start = phase => ({
    id: crypto.randomUUID(), word: activityWord(room.compactKind), effort: room.effort || '',
    phase, startedAt: now, stageStartedAt: now, endedAt: null,
    tools: [], textStreaming: false, liveOutput: '',
  });
  if (event.type === 'session') {
    return event.reason === 'new' && activity?.phase === 'waking_up' && activeActivity(activity)
      ? activity : null;
  }
  if (event.type === 'seat') return null;
  if (event.type === 'state') {
    if (event.state === 'idle' && activity?.phase === 'waking_up' && activeActivity(activity)) return activity;
    if (event.state === 'idle') return endActivity(activity, 'done', now);
    if (!turnRunning(event.state)) return endActivity(activity, 'interrupted', now);
  }
  if (event.type === 'activity') {
    if (!activeActivity(activity)) activity = start(event.phase);
    return { ...activity, phase: event.phase, stageStartedAt: now,
      textStreaming: false, liveOutput: '' };
  }
  if (event.type === 'error') return endActivity(activity, 'error', now);
  if (event.type === 'flow' && event.turn
      && ['error', 'process-error'].includes(event.kind)) return endActivity(activity, 'error', now);
  if (event.type === 'flow' && event.turn && event.kind === 'retry') {
    if (!activeActivity(activity)) activity = start('retrying');
    return { ...activity, phase: 'retrying', stageStartedAt: now, textStreaming: false, liveOutput: '' };
  }
  if (event.type === 'flow' && event.turn && event.kind === 'recovered' && activeActivity(activity)) {
    return { ...activity, phase: 'waiting_model', stageStartedAt: now, textStreaming: false, liveOutput: '' };
  }
  if (['reply', 'done'].includes(event.type)) return endActivity(activity, 'done', now);
  if (event.type === 'chunk') {
    if (!event.text) return activity;
    if (!activeActivity(activity)) activity = start('streaming');
    return { ...activity, phase: 'streaming', stageStartedAt: activity.phase === 'streaming' ? activity.stageStartedAt : now,
      textStreaming: true, liveOutput: '' };
  }
  if (event.type === 'thinking') {
    if (!activeActivity(activity)) activity = start('thinking');
    if (event.phase === 'start') return { ...activity, phase: 'thinking', stageStartedAt: event.startedAt || now,
      textStreaming: false, liveOutput: '' };
    if (event.phase === 'delta') return { ...activity, phase: 'thinking', textStreaming: false,
      liveOutput: activity.liveOutput + (event.text || '') };
    if (event.phase === 'end') return { ...activity, phase: 'waiting_model', stageStartedAt: now,
      textStreaming: false, liveOutput: '' };
    return activity;
  }
  if (event.type !== 'tool' || !['start', 'update', 'end'].includes(event.phase)) return activity;
  if (!activeActivity(activity)) {
    // A late result cannot reopen a finished turn.
    if (event.phase === 'end') return activity;
    activity = start('running_tool');
  }
  const tools = [...activity.tools];
  const at = tools.findIndex(tool => tool.id === event.id);
  const old = tools[at];
  if (event.phase === 'start' && old && old.status !== 'running') return activity;
  const tool = { ...old, id: event.id, name: event.name || old?.name || 'Tool',
    status: event.phase === 'end' ? (event.isError ? 'error' : 'done') : 'running',
    ...(event.input !== undefined ? { input: event.input } : {}),
    ...(event.output !== undefined ? { output: event.output } : {}) };
  if (at < 0) tools.push(tool); else tools[at] = tool;
  const stillRunning = tools.some(item => item.status === 'running');
  return { ...activity, phase: event.phase === 'end' && !stillRunning ? 'waiting_model' : 'running_tool', tools,
    stageStartedAt: event.phase === 'update' || (event.phase === 'end' && stillRunning) ? activity.stageStartedAt : now,
    textStreaming: false, liveOutput: event.phase === 'update' ? event.output || '' : '' };
}
export function finishTurn(room, phase = 'incomplete', interruptCompaction = false) {
  if (interruptCompaction) room = { ...room, messages: room.messages.map(message => message.compaction?.phase === 'start'
    ? { ...message, compaction: { ...message.compaction, phase: 'unknown' } } : message) };
  if (activeActivity(room.activity)) room = { ...room, activity: endActivity(room.activity, phase === 'done' ? 'done' : 'interrupted', Date.now()) };
  return finishActiveTurn(room, phase);
}

function withTurnEvent(turn, event, effort = '') {
  const next = { ...(turn || liveTurn(event.ts, event.turnId)), items: [...(turn?.items || [])] };
  const now = event.ts || new Date().toISOString();
  const closeText = () => {
    const item = next.items.at(-1);
    if (item?.type !== 'text' || item.endedAt) return;
    const startedAt = Date.parse(item.startedAt);
    next.items[next.items.length - 1] = { ...item, endedAt: now,
      durationMs: Number.isFinite(startedAt) ? Math.max(0, Date.parse(now) - startedAt) : 0 };
  };
  if (event.type === 'chunk') {
    let item = next.items.at(-1);
    if (item?.type !== 'text' || item.endedAt) {
      item = { type: 'text', id: crypto.randomUUID(), text: '', startedAt: now };
      next.items.push(item);
    }
    next.items[next.items.length - 1] = { ...item, text: item.text + (event.text || '') };
    return next;
  }
  if (event.type === 'text:end') {
    let item = next.items.at(-1);
    if ((item?.type !== 'text' || item.endedAt) && event.content) {
      item = { type: 'text', id: crypto.randomUUID(), text: '', startedAt: now };
      next.items.push(item);
    }
    if (item?.type === 'text' && !item.endedAt) {
      next.items[next.items.length - 1] = { ...item, text: event.content ?? item.text };
      closeText();
    }
    return next;
  }
  if (event.type !== 'thinking' || event.phase === 'start') closeText();
  if (event.type === 'flow') {
    const at = next.items.findIndex(item => item.type === 'flow' && item.id === event.id);
    const item = { type: 'flow', id: event.id || crypto.randomUUID(), kind: event.kind || 'process',
      text: event.text || '', ts: now,
      ...(Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}) };
    if (at < 0) next.items.push(item); else next.items[at] = item;
    return next;
  }
  const type = event.type === 'thinking' ? 'thought' : 'tool';
  const at = next.items.findIndex(item => item.type === type && item.id === event.id);
  const old = at < 0 ? null : next.items[at];
  if (!old && event.phase !== 'start') return next;
  const item = type === 'thought'
    ? { ...(old || {}), type, id: event.id, status: event.phase === 'end' ? 'done' : 'running',
      text: event.phase === 'delta' ? (old?.text || '') + (event.text || '') : old?.text || '',
      startedAt: event.startedAt ? new Date(event.startedAt).toISOString() : old?.startedAt || now,
      ...(Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}), effort: effort || old?.effort || '' }
    : { ...(old || {}), type, id: event.id, name: event.name || old?.name || 'Tool',
      status: event.phase === 'end' ? (event.isError ? 'error' : 'done') : 'running',
      startedAt: old?.startedAt || now,
      ...(event.display !== undefined ? { display: event.display } : {}),
      ...(event.input !== undefined ? { input: event.input } : {}),
      ...(event.output !== undefined ? { output: event.output } : {}) };
  if (at < 0) next.items.push(item); else next.items[at] = item;
  return next;
}
function applyFlow(room, event) {
  const flow = {
    type: 'flow', id: event.id || crypto.randomUUID(), kind: event.kind || 'process',
    text: event.text || '', ts: event.ts || new Date().toISOString(),
    ...(event.mainWindowMessage && !event.turn ? { mainWindowMessage: event.mainWindowMessage } : {}),
    ...(typeof event.settingsSection === 'string' && !event.turn ? { settingsSection: event.settingsSection } : {}),
    ...(Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}),
  };
  if (!event.turn) {
    const existing = room.messages.findIndex(message => message.flow?.id === flow.id);
    if (existing < 0) {
      return { ...room, messages: [...room.messages, {
        id: crypto.randomUUID(), role: 'system', text: '', date: flow.ts, phase: 'done', flow, ...(typeof event.turnId === 'string' && event.turnId ? { executionTurnId: event.turnId } : {}),
      }] };
    }
    const messages = [...room.messages];
    messages[existing] = { ...messages[existing], date: flow.ts, flow, ...(typeof event.turnId === 'string' && event.turnId ? { executionTurnId: event.turnId } : {}) };
    return { ...room, messages };
  }
  let next = activateLiveTurn({ ...room, messages: [...room.messages] }, event.turnId, flow.ts);
  next.messages = next.messages.map(message => {
    if (message.id !== next.active) return message;
    const traces = [...(message.traces || [])];
    const at = traces.findIndex(item => item.type === 'flow' && item.id === flow.id);
    if (at < 0) traces.push(flow); else traces[at] = flow;
    return { ...message, traces, turn: withTurnEvent(message.turn, event, room.effort) };
  });
  return next;
}
// Hints belong to local sessions; a provider session announcement must not reset them.
function washHint(room) {
  const rule = room.washRule, tokens = room.context?.tokens, key = room.localSessionId;
  if (!key || !Number.isFinite(tokens) || !Number.isFinite(rule?.hintTokens) || rule.hintTokens <= 0
      || tokens < rule.hintTokens || (rule.hintOnlyWhenOff && room.autoWashActive !== false && room.autoWash?.enabled !== false)
      || room.messages.some(message => message.washHint?.sessionKey === key)) return room;
  const text = rule.hintOnlyWhenOff ? `上下文已达 ${rule.hintTokens / 1000}k，该洗脸啦` : '该洗脸了';
  return { ...room, messages: [...room.messages, { id: crypto.randomUUID(), role: 'system', text,
    phase: 'done', date: new Date().toISOString(), washHint: { sessionKey: key } }] };
}
const washSettings = (value, room) => ({
  ...Object.fromEntries(['washRule', 'autoWash', 'autoWashActive', 'autoCompact', 'autoCompactAvailable', 'workspace', 'effort', 'compactKind']
    .filter(key => value[key] !== undefined).map(key => [key, value[key]])),
  ...(room?.activity ? { activity: syncActivityWord(room.activity, value.compactKind) } : {}),
});

export function applyAgentEvent(room, event) {
  if (['shell:start', 'shell:output', 'shell:done'].includes(event.type)) return shellEvent(room, event);
  if (event.type === 'status' && event.shell !== undefined) {
    room = { ...room, messages: room.messages.map(message => message.shell?.running && message.shell.id !== event.shell?.id
      ? { ...message, shell: { ...message.shell, running: false, cancelled: true, stopped: true, inferred: true } } : message) };
    if (event.shell) room = shellEvent(room, { ...event.shell, type: 'shell:start' });
  }
  // Internal snapshot from GET status, using the same state owner as SSE updates.
  if (event.type === 'status') return washHint({ ...room, ...washSettings(event, room),
    ...(event.localSessionId !== undefined ? { localSessionId: event.localSessionId } : {}),
    ...(event.compactions !== undefined ? { compactions: event.compactions } : {}), speed: event.speed ?? null, context: event.context || null });
  if (event.type === 'settings') return washHint({ ...room, ...washSettings(event, room) });
  // 那一轮开头那句没被收下：界面上这条当场换「没递到」。重开窗口读历史时同一个状态
  // 从库里的 metadata 认（fromHistory）。
  if (event.type === 'interjection' && event.status === 'undelivered') {
    if (typeof event.clientMessageId !== 'string') return room;
    return { ...room, messages: room.messages.map(message => message.clientMessageId === event.clientMessageId
      ? { ...message, interjection: 'undelivered' } : message) };
  }
  if (event.type === 'self-compaction' && ['rewrite', 'remind', 'fallback'].includes(event.phase)) {
    const reason = ({
      overflow: '这一轮装不下了',
      request_too_large: '上下文太满，写不下',
      aborted: '被打断了',
      empty_response: '模型没有返回文字',
      request_failed: '请求没发出去',
      truncated: '写到一半被截断',
      non_text_response: '模型返回了工具调用或其它非文本内容',
      missing_details: '缺少「## 手上的事·详情」',
      empty_summary: '「## 手上的事·详情」前面是空的',
      session_unavailable: '找不到这一窗的记录',
      self_compaction_unavailable: '模板或文件不可用',
      extension_unavailable: '扩展出了点问题',
      request_shrunk: '这一块是缩短以后写的',
    })[event.reason] || '出了点问题';
    const text = event.phase === 'rewrite' ? `压缩块没写好（${reason}），正在让它重写`
      : event.phase === 'remind' ? '压缩块还没写，又提醒了一次'
        : event.reason === 'request_shrunk' ? reason
          : `这次没用上小机写的压缩块，是 pi 自己压的（${reason}）`;
    return { ...room, messages: [...room.messages, {
      id: crypto.randomUUID(), role: 'system', text: '', date: event.ts || new Date().toISOString(),
      phase: 'done', compaction: { phase: 'notice', text },
    }] };
  }
  if (event.type === 'compaction' && ['start', 'end'].includes(event.phase)) {
    const active = room.messages.find(message => message.id === room.compactionId);
    const previous = active && (!event.id || active.compaction?.id === event.id) ? active : null;
    if (event.phase === 'start' && previous?.compaction?.phase === 'start') return room;
    const reuse = event.phase === 'end' && previous?.compaction;
    const id = reuse ? previous.id : crypto.randomUUID();
    const compactionId = event.id || previous?.compaction?.id || id;
    const startedAt = event.phase === 'start' ? event.ts || new Date().toISOString()
      : event.startedAt || previous?.compaction?.startedAt || previous?.date || event.ts || new Date().toISOString();
    const compaction = { id: compactionId, phase: event.phase === 'start' ? 'start' : event.ok === true ? 'done' : 'failed',
      reason: event.reason, count: event.count, tokensBefore: event.tokensBefore, tokensAfter: event.tokensAfter,
      startedAt, ...(event.phase === 'end' ? { endedAt: event.ts || new Date().toISOString() } : {}) };
    return { ...room, ...(event.phase === 'end' && Number.isSafeInteger(event.count) ? { compactions: event.count } : {}), compactionId: id, messages: reuse
      ? room.messages.map(message => message.id === id ? { ...message, date: startedAt, compaction } : message)
      : [...room.messages, { id, role: 'system', text: '', date: startedAt, phase: 'done', compaction, ...(typeof event.turnId === 'string' && event.turnId ? { executionTurnId: event.turnId } : {}) }] };
  }
  if (event.type === 'wash' && ['prewrite_failed', 'start', 'rewrite', 'done', 'fallback', 'skipped', 'unknown'].includes(event.phase)) {
    const reason = ({
      timeout: '写太久了',
      no_file: '小机没写出来',
      invalid_file: '写出来的不是普通文件',
      empty_file: '写出来是空的',
      stale_file: '文件不是这次写的',
      prewrite_prepare_failed: '分叉起不来',
      prewrite_failed: '分叉中途失败',
      prewrite_exited: '分叉中途退出',
      prewrite_stalled: '分叉十分钟没动静',
      prewrite_timeout: '分叉写了三十分钟还没完',
      forge_failed: '新会话没建成',
    })[event.reason] || '出了点问题';
    const label = event.auto ? '自动洗脸' : '洗脸';
    const date = event.ts || new Date().toISOString();
    const wash = { phase: event.phase === 'rewrite' ? 'start' : event.phase, sourcePhase: event.phase, auto: event.auto === true, at: Date.parse(date),
      text: event.phase === 'prewrite_failed' ? `后台写交接没成（${reason}）。`
        : event.phase === 'skipped' ? `这次自动洗脸没成（${reason}）。`
        : event.phase === 'unknown' ? event.text
        : event.phase === 'rewrite' ? `交接没写好（${reason}），正在让它重写`
        : event.phase === 'start' ? `${label}中…` : event.phase === 'done' ? `${label}完成` : `${label}没成功，开了个普通新会话：${reason}。` };
    if (wash.phase === 'start') return { ...room, sessionPending: false, wash };
    return { ...room, ...(event.phase === 'unknown' ? {} : { sessionPending: false }), wash: null, messages: [...room.messages, {
      id: crypto.randomUUID(), role: 'system', text: '', phase: 'done', date, washResult: wash,
    }] };
  }
  room = prepareTurnEvent(room, event);
  const activity = activityForEvent(room, event);
  if (activity !== room.activity) room = { ...room, activity };
  if (event.type === 'background-task') {
    if (event.action === 'snapshot') {
      if (!Array.isArray(event.tasks)) return room;
      return { ...room, backgroundTasks: { sessionId: event.sessionId, tasks: event.tasks, updatedAt: event.updatedAt } };
    }
    const backgroundTask = readBackgroundTask(event);
    if (!backgroundTask) return room;
    const previous = room.messages.find(message => message.backgroundTask
      && backgroundTaskKey(message.backgroundTask) === backgroundTaskKey(backgroundTask));
    if (previous) return { ...room, messages: room.messages.map(message => message === previous
      ? { ...message, backgroundTask: { ...message.backgroundTask, ...backgroundTask }, ...(event.backgroundPlacement ? { backgroundPlacement: event.backgroundPlacement } : {}) } : message) };
    return appendBackgroundTaskMessage(room, event, backgroundTask);
  }
  if (event.type === 'todo') return { ...room, todo: { sessionId: event.sessionId, items: event.items || [], updatedAt: event.updatedAt, turnsSinceUpdate: event.turnsSinceUpdate, reminded: Boolean(event.reminded), lastReminderAt: event.lastReminderAt || null } };
  if (event.type === 'state') {
    // Pi can exit without dropping the App's SSE connection or changing sessions.
    // Idle is not an exit: a manual compaction can run in an otherwise idle window.
    const exited = event.state === 'error' || event.state === 'stopped';
    const wakingHandshake = event.state === 'idle' && room.activity?.phase === 'waking_up'
      && activeActivity(room.activity);
    const next = !turnRunning(event.state) && !wakingHandshake
      ? finishTurn(room, 'incomplete', exited) : room;
    return { ...next, state: event.state };
  }
  if (event.type === 'session' || event.type === 'seat') {
    const wakingHandshake = event.type === 'session' && event.reason === 'new'
      && room.activity?.phase === 'waking_up' && activeActivity(room.activity);
    const next = { ...(wakingHandshake ? room : finishTurn(room, 'incomplete', true)), compactionId: null, localSessionId: event.localSessionId ?? room.localSessionId, compactions: null, context: null, todo: null, backgroundTasks: null, backgroundEpoch: (room.backgroundEpoch || 0) + 1, provider: event.type === 'seat' ? null : room.provider };
    // Only numbered new/switch events represent a persisted segment. Supplier ID
    // announcements and runner resets clear state but must not invent another divider.
    const boundary = event.type === 'session' && ['new', 'switch', 'wash'].includes(event.reason) ? sessionBoundary(event) : null;
    if (boundary && !next.messages.some(message => message.sessionBoundaryKey === boundary.sessionBoundaryKey)) {
      next.messages = [...next.messages, { id: crypto.randomUUID(), role: 'system', name: 'Session', date: event.ts || new Date().toISOString(), phase: 'done', ...boundary }];
    }
    return next;
  }
  if (event.type === 'context') return washHint({ ...room, context: { tokens: event.tokens, window: event.window, sessionBytes: event.sessionBytes } });
  if (event.type === 'quota') return { ...room, provider: event.provider };
  if (event.type === 'speed') return { ...room, speed: { tokensPerSecond: event.tokensPerSecond, steps: event.steps } };
  if (event.type === 'delivery' && deliveryKinds.has(event.delivery)) {
    return { ...room, messages: [...room.messages, {
      id: crypto.randomUUID(), role: 'system', text: event.text || '', delivery: event.delivery,
      ...(typeof event.turnId === 'string' && event.turnId ? { executionTurnId: event.turnId } : {}),
      ...(event.delivery === 'background' && typeof event.content === 'string' ? { deliveryContent: event.content } : {}),
      date: event.ts || new Date().toISOString(), phase: 'done',
    }] };
  }
  if (event.type === 'command-output') {
    if (event.command?.startsWith('!') && room.messages.some(message => message.shell && message.commandOutput?.command === event.command && message.date === event.ts)) return room;
    return { ...room, messages: [...room.messages, {
      id: crypto.randomUUID(), role: 'system', text: event.text || '',
      commandOutput: { command: typeof event.command === 'string' ? event.command : null },
      date: event.ts || new Date().toISOString(), phase: 'done',
    }] };
  }
  if (event.type === 'queue:update') {
    const queued = new Map((Array.isArray(event.messages) ? event.messages : [])
      .filter(item => item && typeof item.id === 'string' && (item.interjection === true || (Number.isSafeInteger(item.ahead) && item.ahead > 0)))
      .map(item => [item.id, item]));
    const messages = room.messages.map(message => {
      const item = queued.get(message.clientMessageId);
      if (item) return { ...message, queueAhead: item.interjection ? undefined : item.ahead,
        interjection: item.interjection ? 'pending' : undefined };
      return message.queueAhead === undefined && message.interjection !== 'pending' ? message
        : { ...message, queueAhead: undefined, interjection: message.interjection === 'pending' ? undefined : message.interjection };
    });
    return { ...room, messages };
  }
  if (event.type === 'flow') return applyFlow(room, event);
  if (event.type === 'error') {
    const next = event.text ? applyFlow(room, {
      type: 'flow', id: crypto.randomUUID(), kind: 'error', text: event.text,
      ts: new Date().toISOString(), turn: true,
    }) : room;
    return finishTurn(next);
  }
  if (!['chunk', 'text:end', 'reply', 'tool', 'thinking'].includes(event.type)) return room;
  let next = { ...room, messages: [...room.messages] };
  next.messages = next.messages.map(message => {
    if (message.id !== next.active) return message;
    if (event.type === 'chunk') return { ...message, text: message.text + event.text,
      turn: withTurnEvent(message.turn, event, room.effort) };
    if (event.type === 'text:end') return { ...message,
      turn: withTurnEvent(message.turn, event, room.effort) };
    if (event.type === 'reply') {
      const attachments = event.attachments === undefined ? undefined : readAttachments(event.attachments);
      const persistedTurn = readTurn(event.turn);
      const turn = persistedTurn || message.turn;
      // An image-only final reply may deliberately replace streamed draft text.
      // Older text-only events retain their existing empty-text fallback.
      return { ...replaceRecordedTurn(message, persistedTurn), text: attachments?.length && typeof event.text === 'string' ? event.text : event.text || message.text,
        ...(attachments !== undefined ? { attachments } : {}), ...(turn ? { turn } : {}),
        phase: event.incomplete || turn?.incomplete ? 'incomplete' : 'done' };
    }
    const traces = [...message.traces];
    const type = event.type === 'thinking' ? 'thought' : 'tool';
    const at = traces.findIndex(trace => trace.type === type && trace.id === event.id);
    const old = traces[at] || {};
    const trace = event.type === 'thinking'
      ? { ...old, type, id: event.id, status: event.phase === 'end' ? 'done' : 'running',
        text: event.phase === 'delta' ? (old.text || '') + (event.text || '') : old.text || '',
        startedAt: event.startedAt ?? old.startedAt,
        ...(Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}),
        effort: room.effort || old.effort || '' }
      : { ...old, type, id: event.id, label: event.name || old.label || 'Tool',
        status: event.phase === 'end' ? (event.isError ? 'error' : 'done') : 'running',
        ...(event.display !== undefined ? { display: event.display } : {}),
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.output !== undefined ? { output: event.output } : {}) };
    if (at < 0) traces.push(trace); else traces[at] = trace;
    return { ...message, traces, turn: withTurnEvent(message.turn, event, room.effort) };
  });
  if (event.type === 'reply') next = finishTurn(next, event.incomplete || readTurn(event.turn)?.incomplete ? 'incomplete' : 'done');
  return next;
}
