'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');

const HEADER_PATTERN = /^> 会话 [^\r\n]+ · [^\r\n]+ ～ [^\r\n]+(?: · 完整记录 [^\r\n]+)?\r?\n/;

function localMinute(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '未知';
  const part = number => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())} ${part(date.getHours())}:${part(date.getMinutes())}`;
}

function metadata(runtime, recordPath, endedAt, fallbackStartedAt) {
  let current = null;
  try {
    const listed = runtime.listSessions?.();
    current = listed?.sessions?.find(entry => runtime.localSessionId
      ? entry.localSessionId === runtime.localSessionId
      : runtime.sessionId && entry.sessionId === runtime.sessionId) || null;
  } catch {}
  return {
    sessionNumber: Number.isInteger(runtime.sessionNumber) && runtime.sessionNumber > 0
      ? runtime.sessionNumber : '未知',
    startedAt: current?.startedAt || fallbackStartedAt,
    endedAt,
    recordPath,
  };
}

function stripHeader(handoff) {
  return String(handoff).replace(HEADER_PATTERN, '');
}

function withHeader(handoff, values) {
  const header = `> 会话 ${values.sessionNumber} · ${localMinute(values.startedAt)} ～ ${localMinute(values.endedAt)}`
    + (values.recordPath ? ` · 完整记录 ${values.recordPath}` : '');
  return `${header}\n${stripHeader(handoff)}`;
}

function replaceWithHeader(fsImpl, handoffPath, handoff, values) {
  const next = withHeader(handoff, values);
  const temporary = `${handoffPath}.header`;
  try {
    fsImpl.writeFileSync(temporary, next);
    const fd = fsImpl.openSync(temporary, 'r+');
    try { fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
    fsImpl.renameSync(temporary, handoffPath);
    return { handoff: next, error: null };
  } catch (error) {
    try { fsImpl.unlinkSync(temporary); } catch {}
    return { handoff, error };
  }
}

function writeWithHeader(fsImpl, handoffPath, handoff, values) {
  fsImpl.mkdirSync(path.dirname(handoffPath), { recursive: true });
  const temporary = `${handoffPath}.body-${randomUUID()}`;
  let fd;
  try {
    fd = fsImpl.openSync(temporary, 'wx', 0o600);
    fsImpl.writeFileSync(fd, handoff);
    fsImpl.fsyncSync(fd);
    const closing = fd;
    fd = undefined;
    fsImpl.closeSync(closing);
    fsImpl.renameSync(temporary, handoffPath);
  } catch (error) {
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); } catch {}
    }
    throw error;
  } finally {
    try { fsImpl.unlinkSync(temporary); } catch {}
  }
  return replaceWithHeader(fsImpl, handoffPath, handoff, values);
}

function summaryBeforeDetails(handoff) {
  const content = stripHeader(handoff);
  const lines = content.split('\n');
  const details = lines.findIndex(line => line.replace(/\r$/, '') === '## 手上的事·详情');
  return (details === -1 ? content : lines.slice(0, details).join('\n')).trimEnd();
}

module.exports = {
  localMinute,
  metadata,
  replaceWithHeader,
  stripHeader,
  summaryBeforeDetails,
  writeWithHeader,
};
