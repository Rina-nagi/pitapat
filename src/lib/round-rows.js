'use strict';

function createParser() {
  const values = new Map();
  return row => {
    let result = values.get(row.id);
    if (!result || result.raw !== row.metadata) {
      try { result = { raw: row.metadata, value: row.metadata ? JSON.parse(row.metadata) : {} }; }
      catch (error) { result = { raw: row.metadata, error }; }
      values.set(row.id, result);
    }
    if (result.error) throw result.error;
    return result.value;
  };
}

function metadata(row, parse) {
  const value = parse(row);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid message metadata');
  return value;
}

function select(rows, target, parse) {
  const targetData = metadata(target, parse);
  const boundary = targetData.retractBoundary;
  if (!boundary || !Number.isSafeInteger(boundary.startedAfterMessageId)
      || !Array.isArray(boundary.queuedMessageIds) || !Array.isArray(boundary.preceding)
      || boundary.queuedMessageIds.some(id => !Number.isSafeInteger(id))
      || boundary.preceding.some(item => !Number.isSafeInteger(item.messageId) || typeof item.turnId !== 'string')) {
    throw new Error('invalid message boundary');
  }
  const queued = new Set(boundary.queuedMessageIds);
  const protectedMessages = new Set(boundary.preceding.map(item => item.messageId));
  const protectedTurns = new Set(boundary.preceding.map(item => item.turnId));
  if (boundary.turnId && !(target.role === 'user' && targetData.dm)) {
    for (const row of rows) {
      if (row.id > boundary.startedAfterMessageId || queued.has(row.id)) continue;
      const data = metadata(row, parse);
      const owner = data.executionTurnId || data.turn?.id;
      if (!owner || owner === boundary.turnId || data.localSessionId !== targetData.localSessionId
          || data.interjection === 'requeued') continue;
      protectedMessages.add(row.id);
      protectedTurns.add(owner);
    }
  }
  return rows.filter(row => {
    if (row.id === target.id) return true;
    if (protectedMessages.has(row.id)) return false;
    if (queued.has(row.id)) return true;
    if (row.id < target.id && row.id <= boundary.startedAfterMessageId) {
      const data = metadata(row, parse);
      return !!boundary.turnId && (data.turn?.id || data.executionTurnId) === boundary.turnId;
    }
    if (row.id <= boundary.startedAfterMessageId) return row.role === 'user';
    const data = metadata(row, parse);
    if (data.type === 'background-task' && data.action === 'finished' && data.backgroundPlacement === 'standalone') return false;
    if (data.type === 'command-output' && Number.isFinite(Date.parse(data.startedAt))
        && Number.isFinite(Date.parse(boundary.startedAt)) && Date.parse(data.startedAt) < Date.parse(boundary.startedAt)) return false;
    return !protectedTurns.has(data.turn?.id || data.executionTurnId);
  });
}

function count(rows, parse) {
  const turns = new Set();
  for (const row of rows) {
    const data = metadata(row, parse);
    const turnId = data.turn?.id || data.executionTurnId;
    if (turnId) turns.add(`turn:${turnId}`);
    else if (row.role === 'user' && !data.interjection) turns.add(`queued:${row.id}`);
  }
  return turns.size;
}

module.exports = { createParser, metadata, select, count };
