import { readTurn } from './messageFields.js';

export function liveTurn(date = new Date().toISOString(), id = crypto.randomUUID()) {
  return { version: 1, id, startedAt: date, durationMs: 0, incomplete: false, items: [] };
}

export function finishActiveTurn(room, phase) {
  if (!room.active) return room;
  return { ...room, active: null, messages: room.messages.map(message => message.id !== room.active ? message : {
    ...message, phase: message.phase === 'streaming' ? phase : message.phase,
    traces: message.traces?.map(tool => tool.status === 'running' ? { ...tool, status: 'incomplete' } : tool),
    ...(message.turn ? { turn: { ...message.turn, incomplete: phase !== 'done',
      durationMs: Number.isFinite(message.turn.durationMs) ? message.turn.durationMs
        : Math.max(0, Date.now() - Date.parse(message.turn.startedAt)),
      items: message.turn.items.map(item => item.status === 'running'
        ? { ...item, status: 'incomplete' } : item) } } : {}),
  }) };
}

function separateLiveTurn(room, turnId) {
  const active = room.messages.find(message => message.id === room.active);
  if (!active || !turnId || (active.turnId || active.turn?.id) === turnId) return room;
  return { ...finishActiveTurn(room, room.activity?.phase === 'done' ? 'done' : 'incomplete'), activity: null };
}

export function activateLiveTurn(room, turnId, date = new Date().toISOString()) {
  room = separateLiveTurn(room, turnId);
  if (room.active) return room;
  const existing = turnId && [...room.messages].reverse().find(message => (
    !message.savedKey && message.turnId === turnId
  ));
  if (existing) {
    return { ...room, active: existing.id, messages: room.messages.map(message => message.id !== existing.id
      ? message : { ...message, phase: 'streaming',
        ...(turnId ? { turnId } : {}),
        ...(message.turn ? { turn: { ...message.turn, incomplete: false } } : {}) }) };
  }
  const id = crypto.randomUUID();
  return { ...room, active: id, messages: [...room.messages, {
    id, role: 'assistant', name: room.id, text: '', date,
    phase: 'streaming', traces: [], turn: liveTurn(date, turnId),
    ...(turnId ? { turnId } : {}),
  }] };
}

export function prepareTurnEvent(room, event) {
  if (event.type === 'activity') return separateLiveTurn(room, event.turnId);
  if (!['chunk', 'text:end', 'reply', 'tool', 'thinking'].includes(event.type)
    && !(event.type === 'flow' && event.turn)) return room;
  const persistedTurn = event.type === 'reply' ? readTurn(event.turn) : null;
  return activateLiveTurn(room, event.turnId || persistedTurn?.id, persistedTurn?.startedAt || event.ts);
}

export function appendBackgroundTaskMessage(room, event, backgroundTask) {
  const needsTurn = backgroundTask.action === 'finished' && ['turn', 'opener'].includes(event.backgroundPlacement)
    && !room.messages.some(message => message.turnId === event.turnId);
  const next = needsTurn ? activateLiveTurn(room, event.turnId, event.ts) : room;
  return { ...next, messages: [...next.messages, { id: crypto.randomUUID(), role: 'system', text: '',
    date: event.ts || new Date().toISOString(), phase: 'done', backgroundTask, ...(event.backgroundPlacement ? { backgroundPlacement: event.backgroundPlacement } : {}),
    ...(typeof event.turnId === 'string' && event.turnId ? { executionTurnId: event.turnId } : {}) }] };
}
