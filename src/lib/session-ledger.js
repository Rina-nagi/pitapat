const crypto = require('crypto');
const { configuredContextWindow } = require('./runners');
const { OrderSessionNames } = require('./order-session-name');
const path = require('path');
const { SessionLedgerFile, currentSessionCompactions, storedCompactions,
  storedWashFailure } = require('./session-ledger-file');
const { sessionTitle, readOnlyProjection, storedEntry, snapshotTitle, restoreTitle, clearRetractedTitle,
  prepareRunnerChange, prepareEmptyClaude, restoreEmptyClaude } = require('./session-ledger-entry');
const AutoWashAttempt = require('./auto-wash-attempt');
class SessionLedger {
  constructor({ dataDir, name, runner, contextLimit, say }) {
    this.file = new SessionLedgerFile(path.join(dataDir, `session_${name}.json`), say);
    this.sessionFile = this.file.filePath;
    this.autoWashAttempt = new AutoWashAttempt(this.sessionFile, this.file.say);
    this.runner = runner;
    this.contextLimit = contextLimit;
    this.sessionId = null;
    this.localSessionId = null;
    this.sessionNumber = 0;
    this.numberedLocalSessionId = null;
    this.sessions = [];
    this._orderNames = new OrderSessionNames();
    this._pendingSessionTitle = undefined;
    this._pendingTitleMessageId = null;
    this._untitledNewSessionId = null;
    this._nextClaudeSessionId = null;
    this.contextTokens = null;
    this.contextWindow = configuredContextWindow(runner, contextLimit);
    this.sessionBytes = null;
    this.sessionMessages = 0;
    this._sessionMessagesKnown = true;
    this.compactions = 0;
  }
  load() {
    try {
      const stored = this.file.readForLoad();
      let changed = false;
      this.compactions = currentSessionCompactions(stored, this.runner);
      this.sessionId = stored.sessionId || null;
      this._nextClaudeSessionId = this.runner === 'claude' && !this.sessionId && typeof stored.nextClaudeSessionId === 'string'
        && stored.nextClaudeSessionId ? stored.nextClaudeSessionId : null;
      this.localSessionId = typeof stored.localSessionId === 'string' && stored.localSessionId ? stored.localSessionId : null;
      this.sessionNumber = Number.isInteger(stored.sessionNumber) && stored.sessionNumber >= 0 ? stored.sessionNumber : 0;
      this.numberedLocalSessionId = typeof stored.numberedLocalSessionId === 'string'
        && stored.numberedLocalSessionId ? stored.numberedLocalSessionId : null;
      this.contextTokens = stored.contextTokens ?? null;
      this.contextWindow = stored.contextWindow ?? this.contextWindow;
      this.sessionBytes = stored.sessionBytes ?? null;
      const storedMessages = Number.isInteger(stored.sessionMessages) && stored.sessionMessages >= 0 ? stored.sessionMessages : null;
      this.sessionMessages = storedMessages ?? 0;
      const storedCurrentCompactions = storedCompactions(stored.compactions);
      const now = new Date().toISOString();
      const fallback = typeof stored.updatedAt === 'string' && Number.isFinite(Date.parse(stored.updatedAt))
        ? new Date(stored.updatedAt).toISOString()
        : now;
      const seen = new Set();
      const seenCli = new Set();
      for (const item of (Array.isArray(stored.sessions) ? stored.sessions : [])) {
        if (!item || typeof item !== 'object') continue;
        const { entry, changed: entryChanged } = storedEntry(item, this.runner, fallback);
        const key = entry.localSessionId || entry.sessionId;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (entry.sessionId) seenCli.add(entry.sessionId);
        if (entryChanged) changed = true;
        this.sessions.push(entry);
      }
      if (this.sessionId && !seenCli.has(this.sessionId)) {
        this.sessions.push({
          sessionId: this.sessionId, title: null, startedAt: fallback, lastActiveAt: fallback,
          runner: this.runner, sessionMessages: storedMessages, compactions: storedCurrentCompactions,
        });
        changed = true;
      }
      const current = this.currentEntry();
      if (current && current.runner !== this.runner) {
        this.sessionId = null;
        this.localSessionId = null;
        this.contextTokens = null;
        this.contextWindow = configuredContextWindow(this.runner, this.contextLimit);
        this.sessionBytes = null;
        this.sessionMessages = 0;
        this._sessionMessagesKnown = true;
        changed = true;
      } else if (current) {
        if (current.titleAwaitingMessage) this._untitledNewSessionId = this.sessionId;
        this._sessionMessagesKnown = Number.isInteger(current.sessionMessages);
        this.sessionMessages = this._sessionMessagesKnown ? current.sessionMessages : 0;
        changed = this.autoWashAttempt.recover(current) || changed;
      }
      return {
        changed,
        todoSessions: stored.todoSessions,
        commands: stored.commands && stored.commands.runner === this.runner
          ? stored.commands.items
          : null,
      };
    } catch {
      return null;
    }
  }
  currentEntry() {
    return this.sessions.find((entry) => (
      this.localSessionId
        ? entry.localSessionId === this.localSessionId
        : this.sessionId && entry.sessionId === this.sessionId
    ));
  }
  readSessions() { return readOnlyProjection(this.sessions, 'sessions'); }
  save({ todoSessions, commands }, method) {
    const current = this.currentEntry();
    if (current) Object.assign(current, {
      sessionMessages: this._sessionMessagesKnown ? this.sessionMessages : null, compactions: this.compactions,
    });
    return this.autoWashAttempt.saved(method, this.file[method]({
      sessionId: this.sessionId,
      ...(!this.sessionId && this._nextClaudeSessionId ? { nextClaudeSessionId: this._nextClaudeSessionId } : {}),
      localSessionId: this.localSessionId,
      sessionNumber: this.sessionNumber,
      numberedLocalSessionId: this.numberedLocalSessionId,
      contextTokens: this.contextTokens,
      contextWindow: this.contextWindow,
      sessionBytes: this.sessionBytes,
      sessionMessages: this.sessionMessages,
      compactions: this.compactions,
      sessions: this.sessions,
      todoSessions,
      ...(commands === null ? {} : { commands: { runner: this.runner, items: commands } }),
      updatedAt: new Date().toISOString(),
    }));
  }
  flush() { return this.file.flush(); }
  removeRecovery() { return this.autoWashAttempt.remove(); }
  _beginLocalSession(sessionId = null, title = null, runner = this.runner, openingHandoffFile) {
    const now = new Date().toISOString();
    this.localSessionId = crypto.randomUUID();
    this._sessionMessagesKnown = true;
    this.compactions = 0;
    this.sessions.push({
      localSessionId: this.localSessionId,
      sessionId,
      title: sessionTitle(title),
      startedAt: now,
      lastActiveAt: now,
      runner,
      sessionMessages: 0,
      compactions: 0,
      ...(openingHandoffFile ? { openingHandoffFile } : {}),
    });
    return this.localSessionId;
  }
  _startNewSession({ contextWindow, title = null, runner = this.runner, openingHandoffFile }) {
    const previous = this.sessionId;
    this.sessionId = null;
    this.localSessionId = null;
    this.contextTokens = null;
    this.contextWindow = contextWindow;
    this.sessionBytes = null;
    this.sessionMessages = 0;
    this.compactions = 0;
    this._pendingSessionTitle = undefined;
    this._pendingTitleMessageId = null;
    this._untitledNewSessionId = null;
    this._nextClaudeSessionId = null;
    this._orderNames.takePending();
    this._beginLocalSession(null, title, runner, openingHandoffFile);
    return previous;
  }
  startNewSession(contextWindow, openingHandoffFile) { return this._startNewSession({ contextWindow, openingHandoffFile }); }
  addAdoptedSession(sessionId, title, runner, openingHandoffFile) {
    if (this.sessions.some(entry => entry.sessionId === sessionId)) return false;
    const now = new Date().toISOString();
    this.sessions.push({
      localSessionId: crypto.randomUUID(), sessionId, title: sessionTitle(title),
      startedAt: now, lastActiveAt: now, runner, sessionMessages: 1, compactions: 0,
      ...(openingHandoffFile ? { openingHandoffFile } : {}),
    });
    return true;
  }
  switchTo(localSessionId) {
    const session = this.sessions.find(entry => entry.localSessionId === localSessionId);
    const previous = this.localSessionId;
    this._pendingSessionTitle = undefined;
    this._pendingTitleMessageId = null;
    this._untitledNewSessionId = null;
    this._orderNames.takePending();
    this.localSessionId = localSessionId;
    this.sessionId = session.sessionId;
    this._sessionMessagesKnown = Number.isInteger(session.sessionMessages);
    this.sessionMessages = this._sessionMessagesKnown ? session.sessionMessages : 0;
    this.compactions = session.compactions;
    this.contextTokens = null;
    this.contextWindow = null;
    this.sessionBytes = null;
    return { localSessionId, sessionId: this.sessionId, previous };
  }
  prepareRunnerChange(save) {
    const snapshot = prepareRunnerChange(this);
    if (!save()) {
      Object.assign(this, snapshot);
      return false;
    }
    this._orderNames.takePending();
    return true;
  }
  dropAfterRepeatedCrash(contextWindow) { return this._startNewSession({ contextWindow }); }
  ensureLocalSession() {
    if (!this.localSessionId && !this.sessionId) this._beginLocalSession();
    return this.localSessionId;
  }
  ensureSessionOwner() {
    if (this.localSessionId || !this.sessionId) return false;
    const current = [...this.sessions].reverse().find(entry => (
      entry.sessionId === this.sessionId && entry.runner === this.runner
    ));
    if (!current) return false;
    current.localSessionId = crypto.randomUUID();
    this.localSessionId = current.localSessionId;
    return true;
  }
  registerCliSession(sessionId, { firstMessage, hasFirstMessage }) {
    this._nextClaudeSessionId = null;
    const known = this.sessions.some(entry => entry.sessionId === sessionId);
    let current = this.currentEntry();
    const previousTitle = current?.title;
    const sessionChanged = this.sessionId !== sessionId;
    const started = !!(current && !current.sessionId) || !known;
    if (current && !current.sessionId) {
      const now = new Date().toISOString();
      current.sessionId = sessionId;
      current.title = current.title !== null ? current.title
        : (this._pendingSessionTitle === undefined
          ? sessionTitle(firstMessage) : this._pendingSessionTitle);
      current.lastActiveAt = now;
      this._untitledNewSessionId = hasFirstMessage ? null : sessionId;
    } else if (!known) {
      this._beginLocalSession(sessionId, this._pendingSessionTitle);
      current = this.currentEntry();
    }
    if (started && previousTitle == null && this._pendingSessionTitle !== undefined
        && current?.title && this._pendingTitleMessageId) current.titleMessageId = this._pendingTitleMessageId;
    const clearedTitleAwaiting = !!(current?.title && Object.hasOwn(current, 'titleAwaitingMessage'));
    if (current?.title) delete current.titleAwaitingMessage;
    this.sessionId = sessionId;
    this._pendingSessionTitle = undefined;
    this._pendingTitleMessageId = null;
    const recorded = Array.from(this._orderNames.takePending(), orderId => this.recordOrder(orderId)).some(Boolean);
    return {
      started,
      changed: started || sessionChanged || clearedTitleAwaiting || recorded,
      numbered: started && this.numberedLocalSessionId === this.localSessionId,
    };
  }
  advanceSegment() {
    this.sessionNumber += 1;
    this.numberedLocalSessionId = this.localSessionId;
    return {
      sessionId: this.sessionId,
      localSessionId: this.localSessionId,
      sessionNumber: this.sessionNumber,
    };
  }
  markAutoWashAttempted() {
    const entry = this.currentEntry();
    if (!entry) return false;
    entry.autoWashAttempted = true;
    return true;
  }
  readWashFailure() { const value = this.currentEntry()?.washFailure || null;
    return value ? readOnlyProjection(value, 'washFailure') : null; }
  markWashFailure(value) { const entry = this.currentEntry();
    if (!entry || (entry.washFailure && entry.washFailure.stage !== 'retrying')) return false;
    entry.washFailure = storedWashFailure({ ...value, stage: 'prewrite_failed' });
    return !!entry.washFailure; }
  setWashFailureStage(stage, fallbackReason) { const entry = this.currentEntry();
    if (!entry?.washFailure) return false;
    entry.washFailure = { ...entry.washFailure, stage, ...(fallbackReason ? { fallbackReason } : {}) };
    return true; }
  prepareWashRetry() { const entry = this.currentEntry();
    if (!entry || (entry.washFailure && entry.washFailure.stage !== 'fallback_failed')) return false;
    entry.washFailure = entry.washFailure ? { ...entry.washFailure, stage: 'retrying' } : entry.washFailure;
    entry.autoWashAttempted = false;
    return true; }
  setCurrentTitle(title, options = {}) {
    const entry = this.currentEntry();
    if (!entry || entry.title !== null) {
      this._untitledNewSessionId = null;
      return false;
    }
    entry.title = sessionTitle(title, options);
    if (entry.title) delete entry.titleAwaitingMessage;
    if (entry.title && Number.isSafeInteger(options.messageId) && options.messageId > 0) entry.titleMessageId = options.messageId;
    this._untitledNewSessionId = null;
    return true;
  }
  setPendingTitle(title, messageId) {
    this._pendingSessionTitle = sessionTitle(title);
    this._pendingTitleMessageId = Number.isSafeInteger(messageId) && messageId > 0 ? messageId : null;
  }
  snapshotTitle() { return snapshotTitle(this); }
  restoreTitle(snapshot) { restoreTitle(this, snapshot); }
  clearRetractedTitle(messageIds) { return clearRetractedTitle(this, messageIds); }
  // Order ids live in order-session-name.js; orderIds persist in the
  // sessions file so a reload keeps them.
  prepareOrderResume() { this._orderNames.deferUntilRegistration(); }
  // 记单：这扇窗是这张单的负责人/审理人，单递进来就记进 orderIds。
  // 单号不写成会话标题（合同：单号不进标题，旧已存的照旧显示）。
  recordOrder(orderId) {
    const entry = this.currentEntry();
    return !!this._orderNames.recordForOrder(entry, orderId);
  }
  // 交接：换窗/换模型用上交接后，把开头文件和标题产物的「## 标题」段记到
  // 写它的那段会话上。调用点在新会话已经换定以后（保证记上的都是真被用上的交接），
  // 所以按结束那段的 localSessionId 找条目。
  recordSessionHandoff(localSessionId, filePath, titleParts, handoffTitleFromParts) {
    const entry = this.sessions.find(item => item.localSessionId === localSessionId);
    if (!entry || typeof filePath !== 'string' || !filePath) return false;
    entry.handoffFile = filePath;
    if (handoffTitleFromParts) {
      entry.handoffTitleFromParts = true;
      delete entry.titleParts;
    } else delete entry.handoffTitleFromParts;
    const parts = Array.isArray(titleParts) ? titleParts : [];
    for (const name of parts) {
      const title = sessionTitle(name, { clip: false });
      if (title && !(entry.titleParts || []).includes(title)) (entry.titleParts || (entry.titleParts = [])).push(title);
    }
    if (entry.titleParts && !entry.titleParts.length) delete entry.titleParts;
    return true;
  }
  prepareEmptyClaude() { return prepareEmptyClaude(this); }
  restoreEmptyClaude(snapshot) { restoreEmptyClaude(this, snapshot); }
  ensureNextClaudeSessionId() { if (!this._nextClaudeSessionId) this._nextClaudeSessionId = crypto.randomUUID();
    return this._nextClaudeSessionId; }
  completeMessage(localSessionId, lastActiveAt) {
    this._sessionMessagesKnown = true;
    this.sessionMessages++;
    const entry = this.sessions.find(item => item.localSessionId === localSessionId);
    if (entry) entry.lastActiveAt = lastActiveAt;
  }
  setContext(signal) {
    if (signal.tokens > 0) this.contextTokens = signal.tokens;
    if (!signal.final) return signal.tokens > 0;
    this.contextTokens = Number.isFinite(signal.tokens) ? signal.tokens : null;
    this.contextWindow = Number.isFinite(signal.window) ? signal.window : null;
    this.sessionBytes = Number.isFinite(signal.sessionBytes) ? signal.sessionBytes : null;
    return true;
  }
  finishCompaction(ok) {
    this.contextTokens = null;
    this.sessionBytes = null;
    if (ok) this.compactions++;
  }
}
module.exports = { SessionLedger };
