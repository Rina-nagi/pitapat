'use strict';

// session-ledger-entry.js — one stored session row's shape: the title clip,
// the read-only projection handed out of the ledger, and the load-time
// normalization that repairs or drops stored fields.

const path = require('path');
const { supportsSession } = require('./runners');
const { storedWashFailure, storedCompactions } = require('./session-ledger-file');

function sessionTitle(value, { clip = true } = {}) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?|\n/g, ' ').trim();
  return text ? (clip ? Array.from(text).slice(0, 40).join('') : text) : null;
}

function readOnlyProjection(value, label) {
  if (!value || typeof value !== 'object') return value;
  const target = Array.isArray(value) ? [] : {};
  for (const [key, child] of Object.entries(value)) target[key] = readOnlyProjection(child, `${label}.${key}`);
  const reject = () => { throw new TypeError(`${label} is owned by SessionLedger`); };
  return new Proxy(target, {
    set: reject, deleteProperty: reject, defineProperty: reject,
    setPrototypeOf: reject, preventExtensions: reject,
  });
}

function storedOrderIds(value) {
  if (!Array.isArray(value)) return null;
  const ids = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || ids.includes(item.trim())) continue;
    ids.push(item.trim());
  }
  return ids.length ? ids : null;
}

function storedTitleParts(value) {
  if (!Array.isArray(value)) return null;
  const parts = [];
  for (const item of value) {
    const name = sessionTitle(item, { clip: false });
    if (name && !parts.includes(name)) parts.push(name);
  }
  return parts.length ? parts : null;
}

// One row in the persisted sessions list. Returns { entry, changed } — changed
// when a stored field was dropped or repaired. `runner` is the window's own
// runner, used to demote entries stored under an unsupported runner.
function storedEntry(entry, runner, fallback) {
  let changed = false;
  const sessionId = typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : null;
  const localSessionId = typeof entry.localSessionId === 'string' && entry.localSessionId ? entry.localSessionId : null;
  const startedAt = typeof entry.startedAt === 'string' && Number.isFinite(Date.parse(entry.startedAt))
    ? new Date(entry.startedAt).toISOString()
    : fallback;
  const lastActiveAt = typeof entry.lastActiveAt === 'string' && Number.isFinite(Date.parse(entry.lastActiveAt))
    ? new Date(entry.lastActiveAt).toISOString()
    : startedAt;
  const entryRunner = supportsSession(entry.runner, 'resume') ? entry.runner : runner;
  if (entryRunner !== entry.runner) changed = true;
  const storedSessionMessages = Number.isInteger(entry.sessionMessages)
    && entry.sessionMessages >= 0 ? entry.sessionMessages : null;
  const sessionMessages = storedSessionMessages !== null
    ? storedSessionMessages : (sessionId ? null : 0);
  const openingHandoffFile = typeof entry.openingHandoffFile === 'string'
    && path.isAbsolute(entry.openingHandoffFile) ? entry.openingHandoffFile : null;
  if (entry.openingHandoffFile !== undefined && !openingHandoffFile) changed = true;
  const handoffFile = typeof entry.handoffFile === 'string'
    && path.isAbsolute(entry.handoffFile) ? entry.handoffFile : null;
  if (entry.handoffFile !== undefined && !handoffFile) changed = true;
  const handoffTitleFromParts = entry.handoffTitleFromParts === true;
  if (entry.handoffTitleFromParts !== undefined && !handoffTitleFromParts) changed = true;
  const washFailure = storedWashFailure(entry.washFailure);
  if (entry.washFailure !== undefined && !washFailure) changed = true;
  const titleParts = storedTitleParts(entry.titleParts);
  if (entry.titleParts !== undefined && !titleParts) changed = true;
  const orderIds = storedOrderIds(entry.orderIds);
  const titleMessageId = Number.isSafeInteger(entry.titleMessageId) && entry.titleMessageId > 0
    && sessionTitle(entry.title, { clip: false }) ? entry.titleMessageId : null;
  if (entry.titleMessageId !== undefined && !titleMessageId) changed = true;
  return {
    entry: {
      ...(localSessionId ? { localSessionId } : {}),
      sessionId,
      title: sessionTitle(entry.title, { clip: false }),
      ...(titleMessageId ? { titleMessageId } : {}),
      ...(entry.titleAwaitingMessage === true && !sessionTitle(entry.title, { clip: false }) ? { titleAwaitingMessage: true } : {}),
      startedAt,
      lastActiveAt,
      runner: entryRunner,
      sessionMessages,
      compactions: storedCompactions(entry.compactions),
      autoWashAttempted: entry.autoWashAttempted === true,
      ...(washFailure ? { washFailure } : {}),
      ...(openingHandoffFile ? { openingHandoffFile } : {}),
      ...(handoffFile ? { handoffFile } : {}),
      ...(handoffTitleFromParts ? { handoffTitleFromParts } : {}),
      ...(titleParts ? { titleParts } : {}),
      ...(orderIds ? { orderIds } : {}),
    },
    changed,
  };
}

function snapshotTitle(ledger) {
  const entry = ledger.currentEntry();
  return { title: entry?.title, titleMessageId: entry?.titleMessageId, titleAwaitingMessage: entry?.titleAwaitingMessage,
    pendingTitle: ledger._pendingSessionTitle, pendingMessageId: ledger._pendingTitleMessageId, untitledSessionId: ledger._untitledNewSessionId };
}

function restoreTitle(ledger, snapshot) {
  const entry = ledger.currentEntry();
  if (entry) {
    entry.title = snapshot.title;
    for (const name of ['titleMessageId', 'titleAwaitingMessage']) {
      if (snapshot[name] === undefined) delete entry[name];
      else entry[name] = snapshot[name];
    }
  }
  ledger._pendingSessionTitle = snapshot.pendingTitle;
  ledger._pendingTitleMessageId = snapshot.pendingMessageId;
  ledger._untitledNewSessionId = snapshot.untitledSessionId;
}

function clearRetractedTitle(ledger, messageIds) {
  const entry = ledger.currentEntry();
  const pending = ledger._pendingTitleMessageId && messageIds.includes(ledger._pendingTitleMessageId);
  const stored = entry?.titleMessageId && messageIds.includes(entry.titleMessageId);
  if (!pending && !stored) return false;
  if (stored) { entry.title = null; entry.titleAwaitingMessage = true; delete entry.titleMessageId; }
  ledger._pendingSessionTitle = undefined;
  ledger._pendingTitleMessageId = null;
  ledger._untitledNewSessionId = ledger.sessionId;
  return true;
}

function prepareRunnerChange(ledger) {
  const cleared = { sessionId: null, localSessionId: null, contextTokens: null, contextWindow: null,
    sessionBytes: null, sessionMessages: 0, _sessionMessagesKnown: true, compactions: 0,
    _pendingSessionTitle: undefined, _pendingTitleMessageId: null, _untitledNewSessionId: null,
    _nextClaudeSessionId: null };
  const snapshot = Object.fromEntries(Object.keys(cleared).map(name => [name, ledger[name]]));
  Object.assign(ledger, cleared);
  return snapshot;
}

function prepareEmptyClaude(ledger) {
  const entry = ledger.currentEntry();
  if (!entry || !ledger.sessionId) throw new Error('session ledger unavailable');
  const fields = ['sessionId', '_nextClaudeSessionId', 'contextTokens', 'sessionBytes', 'sessionMessages', '_sessionMessagesKnown', 'compactions'];
  const snapshot = { fields: Object.fromEntries(fields.map(name => [name, ledger[name]])), entrySessionId: entry.sessionId };
  ledger._nextClaudeSessionId = ledger.sessionId;
  ledger.sessionId = null;
  entry.sessionId = null;
  ledger.contextTokens = null;
  ledger.sessionBytes = null;
  ledger.sessionMessages = 0;
  ledger._sessionMessagesKnown = true;
  ledger.compactions = 0;
  return snapshot;
}

function restoreEmptyClaude(ledger, snapshot) {
  Object.assign(ledger, snapshot.fields);
  ledger.currentEntry().sessionId = snapshot.entrySessionId;
}

module.exports = { sessionTitle, readOnlyProjection, storedEntry, storedTitleParts, storedOrderIds,
  snapshotTitle, restoreTitle, clearRetractedTitle, prepareRunnerChange, prepareEmptyClaude, restoreEmptyClaude };
