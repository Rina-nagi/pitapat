// agent-runtime.js — the lifecycle of one crew member.
//
//   stopped ──first message──▶ starting ──▶ idle ──▶ busy ──▶ idle ──idle timeout──▶ stopped
//                                            ▲        │
//                          queued messages ──┘        └── crash ──▶ error ──backoff──▶ starting
//
// The five things that make this survivable, each of which exists because its absence
// produced a specific bad day:
//
// 1. Lazy start. A registered agent is not a running process. Twenty configured agents
//    cost nothing until someone talks to them.
// 2. Queue, don't interrupt. A message arriving mid-turn waits its turn.
// 3. Exit is not amnesia. The session id is persisted, so the next wake resumes the same
//    conversation. Session rotation is owned by the wash path, which writes the handoff first.
// 4. Two turn timers. The idle timer resets on every sign of life and catches true
//    silence. The hard timer resets only when a step finishes and catches the half-dead
//    process that dribbles output forever without completing work. Without it, an agent
//    that neither finishes nor dies stays 'busy' while every new @mention drags it back
//    from idle. (Observed: wedged 38 minutes.)
// 5. Two crashes in a row means the session itself is suspect: drop it and start clean.
//    Losing the thread once beats crash-looping against a poisoned session.
const { spawn } = require('child_process');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const attachProcessEvents = require('./agent-process-events');
const SessionRotate = require('./session-rotate');
const { createSay } = require('./logbook');
const createRunner = require('./runners');
const washRoundAllow = require('./runners/wash-round-allow');
const createWatchdogInterrupt = require('./watchdog-interrupt');
const TurnWatchdogs = require('./turn-watchdogs');
const { kimiQuota } = require('./kimi-quota');
const { codexQuota } = require('./codex-quota'), { acpQuotaSources } = require('./acp-providers');
const TodoState = require('./todo-state');
const interruptedTurn = require('./agent-interrupted-turn');
const { FabricatedOpenerNote } = require('./fabricated-opener');
const turnRecord = require('./turn-record');
const BackgroundLedger = require('./background-ledger');
const BackgroundRecovery = require('./background-recovery');
const PiBackgroundWake = require('./pi-background-wake');
const claudeTurn = require('./claudeTurn');
const { SessionLedger } = require('./session-ledger');
const { saveSession, initializeSession, prepareSessionForRunnerChange } = require('./session-save');
const { registerSession } = require('./session-registration');
const OutputSpeed = require('./output-speed');
const DmAttachments = require('./dm-attachments');
const { ShellCommand } = require('./shell-command');
const { SessionChangeLock } = require('./session-change-lock'); const compactThreadLog = require('./compact-thread-log');
const RetractRuntime = require('./retract-runtime');
const interjectionPolicy = require('./interjection-policy');
const { runtimeStatus, unspawnedStatus } = require('./agent-status');
const ReadyHandshake = require('./ready-handshake');
const { PI_APPROVAL_POLICY } = require('./pi-approval-policy');
const ensureMousecrewIgnore = require('./mousecrew-dir-ignore');
const AgentStartFailure = require('./agent-start-failure');
const { childEnvironment, shellEnvironment, recallEnvironment } = require('./agent-environment');
const APPROVAL_DECISIONS = new Set(['allow', 'deny', 'allow_session']);
const CLAUDE_FOLLOWUP_WAIT_MS = 30_000;
const COMMANDS_TIMEOUT_MS = 2_000;
const SESSION_LEDGER_FIELDS = Object.freeze([
  'sessionFile', 'sessionId', 'localSessionId', 'sessionNumber', 'numberedLocalSessionId',
  'sessions', '_pendingSessionTitle', '_untitledNewSessionId',
  '_nextClaudeSessionId', 'contextTokens', 'contextWindow', 'sessionBytes',
  'sessionMessages', '_sessionMessagesKnown', 'compactions',
]);
function processExitLabel(code, signal) {
  return signal ? `signal ${signal}` : `code ${code}`;
}
function durationSince(startedAt, endedAt = Date.now()) { return Math.max(0, endedAt - Date.parse(startedAt)) || 0; }
function storedCommands(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  return value.filter(command => (
    command && typeof command.name === 'string' && command.name
    && ['model', 'local', 'unknown'].includes(command.execution)
    && !seen.has(command.name) && seen.add(command.name)
  )).map(command => ({
    name: command.name,
    ...(typeof command.description === 'string' && command.description
      ? { description: command.description }
      : {}),
    execution: command.execution,
  }));
}
class AgentRuntime extends EventEmitter {
  /**
   * @param {object} cfg normalized agent config (see src/config.js)
   * @param {object} deps { dataDir, spawn }  — spawn is injectable so the lifecycle is
   *   testable without launching real CLIs. The production path uses the same call, so a
   *   test that stubs it is testing the real code path, not a parallel one.
   */
  constructor(cfg, deps = {}) {
    super();
    this.cfg = cfg;
    this.homeKind = deps.homeKind;
    this.runner = createRunner(cfg, {
      spawn: deps.spawn,
      onSignal: (proc, signal) => proc === this.proc && !this._destroyed && this._handleSignal(signal),
      childEnvironment: env => this._childEnvironment(env),
      ...(deps.createMcpConfig ? { createMcpConfig: deps.createMcpConfig } : {}),
    });
    this.name = cfg.id;
    this._say = createSay({ logbook: deps.logbook || null, agent: this.name, kind: 'runtime' });
    this._logbook = deps.logbook || null;
    Object.assign(this, { _spawn: deps.spawn || spawn, _windowProcesses: deps.windowProcesses || null });
    this._shellSpawn = deps.shellSpawn || spawn;
    this._quotaSources = { kimi: deps.kimiQuota || kimiQuota, codex: deps.codexQuota || codexQuota, ...acpQuotaSources(deps) };
    this._onSessionChange = deps.onSessionChange;
    // Every message this window takes in is reported here, whichever route sent it.
    this._onMessageTaken = deps.onMessageTaken;
    this.quotaStore = deps.quotaStore;
    // The window's output speed: memory only — a restart starts it over, a
    // session change does not (the window is the unit, not the session).
    this._speed = new OutputSpeed();
    this.dataDir = deps.dataDir || path.join(process.cwd(), 'data');
    this.scopedTokens = deps.scopedTokens || null;
    this._processAccess = null;
    this.proc = null;
    this.state = 'stopped';
    this.queue = [];
    this.currentJob = null;
    this._login = deps.loginExpiry?.register(cfg, needed => this._loginChanged(needed)) || null;

    this._restartTimer = null;
    this._restartCount = 0;
    this._startFailure = new AgentStartFailure(deps.startFailureLimit);
    this._homeFiles = deps.homeFilesSync?.register(this,
      () => this.runner.persistent ? this.start() : this._drainOneShot(),
      this._startFailure.failBeforeSpawn.bind(this._startFailure, this)) || null;
    this._readyHandshake = new ReadyHandshake(this, deps.readyHandshake);
    this._generation = 0;
    this._flowSerial = 0;
    Object.assign(this, {
      _stopping: false, _pendingConfigRestart: false, _loginRecoveryPending: false, _backgroundTurn: null,
      _claudeFollowupsPending: [], _claudeFollowupWaitTimer: null, _interjections: [],
      commands: null, _pendingCommands: null, _compacting: false,
    });
    this._backgroundWake = new PiBackgroundWake(this, { deliver: deps.backgroundDeliver });
    // A noted fabrication opener belongs to the session it was written in: memory
    // only, dropped on session change, lost with the process without harm.
    this._fabricatedOpener = new FabricatedOpenerNote();
    // Status detail: the step the active turn is on, when it started and when the
    // runner layer last made a sound, and why the process is away. Names, numbers
    // and timestamps only — never message text, tool input, or error bodies.
    Object.assign(this, { _activity: null, _restartPending: false, _idleTimer: null });
    this._activeTools = new Map();
    this._watchdog = createWatchdogInterrupt(this);
    this.turnWatchdogs = new TurnWatchdogs(this);
    // The old process of a requested restart, still on its way out. start() must
    // not spawn over it — cancelling the owed start (stop) is not the process
    // being gone. Cleared by the close, and only by the close.
    this._dyingProc = null;
    // Set by destroy() and never unset: a torn-down runtime starts nothing, ever
    // — not the old close, not a queued message, not a late wake/restart.
    Object.assign(this, {
      _destroyed: false, _humanReviewHold: false, _lastActivityAt: null,
      _processEverStarted: false, _processGone: null, _activeShell: null,
      _pendingShellResults: [],
    });
    this.pendingApprovals = new Map();
    this.resolvedApprovals = new Set();
    this.sessionApprovals = new Set();
    this._sessionRotate = new SessionRotate(this, {
      washSession: deps.washSession, now: deps.now,
    });
    this.contextLimit = cfg.contextLimit || 200_000;
    this.stats = { messages: 0, errors: 0, lastActiveAt: null };
    this.todoState = new TodoState({ now: deps.now });
    this.backgroundLedger = new BackgroundLedger({ now: deps.now,
      recovery: new BackgroundRecovery({ dataDir: this.dataDir, name: this.name, say: this._say }) });
    this._sessionLedger = new SessionLedger({
      dataDir: this.dataDir, name: this.name, runner: cfg.runner, contextLimit: this.contextLimit, say: this._say,
    });
    this._installSessionLedgerAccessors();
    initializeSession(this);
    this._sessionChangeLock = new SessionChangeLock({
      runner: cfg.runner, workDir: cfg.workDir, id: cfg.id, fsImpl: deps.fs || fs,
      ledger: this._sessionLedger,
      ensureSessionState: () => this._ensureSessionState(),
      saveSession: () => this._saveSession(),
      currentSessionHasContent: () => this.currentSessionHasContent(), say: this._say,
    });
    this._retractRuntime = new RetractRuntime(this);
    this._compactThreads = deps.compactThreads || null; // turn:end 刷名单；块用上了写线。
    this._compactThreadsSignal = (signal) => compactThreadLog.handleRuntimeSignal(this._compactThreads, signal); }
  _installSessionLedgerAccessors() {
    for (const field of SESSION_LEDGER_FIELDS) {
      Object.defineProperty(this, field, {
        enumerable: true, configurable: false,
        get: () => field === 'sessions' ? this._sessionLedger.readSessions() : this._sessionLedger[field],
        set: () => { throw new TypeError(`session field "${field}" is owned by SessionLedger`); },
      });
    }
  }
  // ---------- session persistence ----------
  _loadSession() {
    const loaded = this._sessionLedger.load();
    if (!loaded) return false;
    this.todoState.load(loaded.todoSessions);
    if (loaded.commands !== null) { const commands = storedCommands(loaded.commands); if (commands !== null) this.commands = commands; }
    if (loaded.changed) this._saveSession();
    return true;
  }
  ensureLocalSession() {
    if (this.runner.persistent && !this.localSessionId && !this.sessionId) {
      this._sessionLedger.ensureLocalSession();
      this._saveSession();
    }
    return this.localSessionId;
  }
  _saveSession() { return saveSession(this, 'write'); }
  _saveSessionLater() { return saveSession(this, 'writeLater'); }
  _emitSessionSegment(reason) {
    const segment = this._sessionLedger.advanceSegment();
    this._saveSession();
    this.emit('session', {
      agent: this.name,
      ...segment,
      reason,
    });
  }
  readTodo() {
    this._ensureSessionState();
    return this.todoState.read(this.localSessionId);
  }
  replaceTodo(items) {
    this._ensureSessionState();
    const snapshot = this.todoState.replace(this.localSessionId, items);
    this._saveSessionLater();
    this._emitTodo(snapshot, false);
    return snapshot;
  }
  _ensureSessionState() {
    if (this._sessionLedger.ensureSessionOwner()) this._saveSession();
  }
  _emitTodo(snapshot = this.readTodo(), reminded = false) {
    this.emit('todo', {
      agent: this.name,
      sessionId: snapshot.sessionId,
      items: snapshot.items,
      updatedAt: snapshot.updatedAt,
      turnsSinceUpdate: snapshot.turnsSinceUpdate,
      reminded,
    });
  }

  get _backgroundWakePending() { return this._backgroundWake.queued(); }
  readBackgroundTasks() { return this.backgroundLedger.get(this.localSessionId); }
  backgroundTaskCount() { return this.backgroundLedger.activeCount(this.localSessionId); }
  readCommands() {
    const capabilities = createRunner.capabilitiesFor(this.cfg.runner);
    if (!capabilities.slashCommands) return Promise.resolve({ known: false, commands: [] });
    if (!capabilities.liveCommandList) {
      return Promise.resolve({
        known: this.commands !== null,
        commands: this.commands === null ? [] : this.commands.map(command => ({ ...command })),
      });
    }
    if (!this.proc || this.state === 'starting'
        || typeof this.runner.requestCommands !== 'function') {
      return Promise.resolve({ known: false, commands: [] });
    }
    if (this._pendingCommands) return this._pendingCommands.promise;
    const requestId = crypto.randomUUID();
    let resolveRequest;
    const promise = new Promise(resolve => { resolveRequest = resolve; });
    const timer = setTimeout(() => this._settleCommands(), COMMANDS_TIMEOUT_MS);
    this._pendingCommands = { requestId, promise, resolve: resolveRequest, timer };
    try {
      this.runner.requestCommands(this.proc, requestId);
    } catch {
      this._settleCommands();
    }
    return promise;
  }

  _settleCommands(result = { known: false, commands: [] }) {
    const pending = this._pendingCommands;
    if (!pending) return;
    clearTimeout(pending.timer);
    this._pendingCommands = null;
    pending.resolve(result);
  }

  _emitBackgroundSnapshot() {
    this._ensureSessionState();
    this.backgroundLedger.emitSnapshot(this);
  }

  /** Drop the conversation and start a new one on next wake. This is "rotate window". */
  newSession(sessionChangeToken, openingHandoffFile, reason = 'new', carryTodoFrom) {
    if (!this._sessionChangeLock.accepts(sessionChangeToken)) {
      return { ok: false, reason: 'busy' };
    }
    const rotationFrom = this.sessionId || this.localSessionId;
    const replaced = this._replaceSession(openingHandoffFile, reason, carryTodoFrom);
    this._sessionRotate.sessionChanged(!!sessionChangeToken, rotationFrom);
    return replaced;
  }

  _replaceSession(openingHandoffFile, reason, carryTodoFrom = this.localSessionId) {
    this.turnWatchdogs.clear();
    this._cancelApprovals();
    this._clearApprovalMemory();
    if (this.proc) this.backgroundLedger.stop(this);
    const old = this._sessionLedger.startNewSession(
      createRunner.configuredContextWindow(this.cfg.runner, this.contextLimit), openingHandoffFile,
    );
    this.todoState.carryOver(carryTodoFrom, this.localSessionId);
    this._fabricatedOpener.drop();
    this._saveSession();
    this._onSessionChange?.();
    this.emit('session:new', { previous: old });
    this._emitSessionSegment(reason);
    this._emitTodo();
    this._emitBackgroundSnapshot();
    if (this.proc) this._killAndRestart('rotate to a fresh session', { requested: true });
    return { previous: old };
  }
  listSessions() {
    return {
      current: this.sessionId,
      currentLocalSessionId: this.localSessionId,
      sessions: this.sessions
        .map((entry) => ({
          ...(entry.localSessionId ? { localSessionId: entry.localSessionId } : {}),
          sessionId: entry.sessionId,
          title: entry.title,
          startedAt: entry.startedAt,
          lastActiveAt: entry.lastActiveAt,
          runner: entry.runner,
        }))
        .sort((left, right) => Date.parse(right.lastActiveAt) - Date.parse(left.lastActiveAt)),
    };
  }

  adoptSession(sessionId, title, runner, openingHandoffFile) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId must be a non-empty string');
    if (!createRunner.supportsSession(runner, 'resume')) throw new TypeError('runner must be "pi" or "claude"');
    if (openingHandoffFile !== undefined && openingHandoffFile !== null
        && (typeof openingHandoffFile !== 'string' || !path.isAbsolute(openingHandoffFile))) {
      throw new TypeError('openingHandoffFile must be an absolute path');
    }
    if (runner !== this.cfg.runner) throw new Error(`session runner "${runner}" does not match "${this.cfg.runner}"`);
    if (this.sessions.some((entry) => entry.sessionId === sessionId)) return false;
    this._sessionLedger.addAdoptedSession(sessionId, title, runner, openingHandoffFile);
    this._saveSession();
    return true;
  }

  adoptImportedSession(sessionId, title, runner) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new TypeError('sessionId must be a non-empty string');
    }
    if (!createRunner.supportsSession(runner, 'resume')) {
      throw new TypeError('runner must be "pi" or "claude"');
    }
    if (runner !== this.cfg.runner) return { ok: false, reason: 'runner_mismatch' };
    if (this._sessionChangeBlocked()) return { ok: false, reason: 'busy' };
    const existing = [...this.sessions].reverse().find((entry) => entry.sessionId === sessionId);
    if (existing && !existing.localSessionId) return { ok: false, reason: 'not_found' };
    if (!existing) this.adoptSession(sessionId, title, runner);
    const adopted = existing || [...this.sessions].reverse()
      .find((entry) => entry.sessionId === sessionId);
    return this.switchSession(adopted.localSessionId);
  }
  _sessionChangeBlocked(sessionChangeToken, { interjections = true, backgroundTasks = true } = {}) {
    return !!(this._sessionChangeLock.blocks(sessionChangeToken)
      || this.currentJob || this._compacting
      || (backgroundTasks && this.backgroundTaskCount()) || this._backgroundTurn
      || this._claudeFollowupsPending.length || (interjections && this._interjections.length)
      || (this.state === 'busy' && (interjections || !this._interjections.some(ticket => ticket.awaitingClaudeTurn)))
      || this.state === 'starting');
  }

  canArchive({ backgroundTasks = true } = {}) {
    if (this._sessionChangeBlocked(undefined, { backgroundTasks })) return false;
    return this._sessionChangeLock.canArchive(this.queue);
  }
  armWashStop(mode) {
    return this._sessionChangeLock.armWashStop({
      mode, state: this.state, activeTurn: !!this._activeTurn(), sessionId: this.sessionId,
    });
  }
  armWashLine = (tokens, reminderDue) => this._sessionChangeLock.armWashLine({ tokens, sessionId: this.sessionId, reminderDue: !!this.proc && reminderDue });
  washStopPending = () => this._sessionChangeLock.washStopPending();
  canBeginSessionChange({ force = false } = {}) {
    if (this._sessionChangeLock.active() || (!force && this._humanReviewHold)) return false;
    if (this._sessionChangeBlocked()) return false;
    // force 只放过「队列非空」这一条：拿锁就是为了在队列非空时守第一句。
    if (!force && !this._sessionChangeLock.canArchive(this.queue)) return false;
    return true;
  }
  beginSessionChange(options) {
    return this.canBeginSessionChange(options)
      ? this._sessionChangeLock.begin(this.localSessionId, this.sessionId, options) : null;
  }
  get sessionChangeActive() { return this._sessionChangeLock.active(); }
  get sessionChangeIsGreeting() { return this._sessionChangeLock.isGreeting(); }
  retractionActive() { return this._retractRuntime.active(); }
  retractionBlocked() { return this._retractRuntime.blocked(); }
  beginRetraction() { return this._retractRuntime.begin(); }
  stopForRetraction(token) { return this._retractRuntime.stop(token); }
  endRetraction(token) { return this._retractRuntime.end(token); }
  retractingTurn(id) { return this._retractRuntime.suppresses(id); }
  queuedDirectMessageIds() { return this._retractRuntime.queuedMessageIds(); }
  removeRetractedQueue(messageIds, shellIds) { this._retractRuntime.removeQueued(messageIds, shellIds); }
  clearRetractedTitle(messageIds) { return this._retractRuntime.clearTitle(messageIds); }
  restoreRetractedTitle(snapshot) { this._retractRuntime.restoreTitle(snapshot); }
  prepareEmptyClaude() { return this._retractRuntime.prepareEmptyClaude(); }
  restoreEmptyClaude(snapshot) { this._retractRuntime.restoreEmptyClaude(snapshot); }
  ownsSessionChange(token) { return this._sessionChangeLock.isCurrent(token); }
  takeSessionJobs(token) {
    if (!this.ownsSessionChange(token)) throw new Error('session change ended');
    this.cancelSessionChangeWork(token, 'brain switch');
    const jobs = this.queue.splice(0);
    if (jobs.length) this._emitQueueUpdate();
    return jobs;
  }
  acceptSessionJobs(token, jobs) {
    if (!this.ownsSessionChange(token)) throw new Error('session change ended');
    this.queue.push(...jobs);
    if (jobs.length) this._emitQueueUpdate();
  }
  claimAutoWash(token) { return this._sessionChangeLock.claimAutoWash(token); }
  washFailure() { return this._sessionChangeLock.washFailure(); }
  washLocked() { return this._sessionChangeLock.washLocked(); }
  markWashFailure(value) { return this._sessionChangeLock.markWashFailure(value); }
  beginWashFallback(token) { return this._sessionChangeLock.beginWashFallback(token); }
  failWashFallback(reason) { return this._sessionChangeLock.failWashFallback(reason); }
  prepareWashRetry() { return this._sessionChangeLock.prepareWashRetry(); }
  endSessionChange(token, { opening = false } = {}) {
    if (!this._sessionChangeLock.isCurrent(token)) return false;
    this.cancelSessionChangeWork(token, 'session change ended');
    this._sessionChangeLock.end(token, this.localSessionId, this.sessionId, { opening });
    this.emit('session-change:end');
    this._restartForConfig();
    if (this.runner.persistent && !this.proc && this.queue.length
        && (this.state === 'stopped' || this.state === 'error' && !this._startFailure.waitForScheduledRetry(this))) {
      this.start();
    } else {
      this._drainQueue();
    }
    return true;
  }

  cancelSessionChangeWork(token, reason) {
    if (!this._sessionChangeLock.isCurrent(token)) return 0;
    const error = new Error(reason);
    let cancelled = 0;
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const job = this.queue[index];
      if (job.opts.sessionChangeToken !== token) continue;
      this.queue.splice(index, 1);
      job.reject(error);
      cancelled++;
    }
    if (cancelled) this._emitQueueUpdate();
    if (this.currentJob && this.currentJob.opts.sessionChangeToken === token) {
      this._killAndRestart(reason, { requested: true });
      cancelled++;
    }
    return cancelled;
  }

  startupBlocked() { return this._startupBlocked === true; }
  currentSessionHasContent() {
    const current = this._sessionLedger.currentEntry();
    if (!current) return this._sessionMessagesKnown && this.sessionMessages > 0;
    if (Number.isInteger(current.sessionMessages)) return current.sessionMessages > 0 || (current.sessionMessages === 0 && !!current.openingHandoffFile);
    return !!current.sessionId;
  }

  currentSessionFile() {
    if (!this.sessionId || typeof this.runner.sessionFile !== 'function') return null;
    return this.runner.sessionFile(this.sessionId);
  }
  currentOpeningHandoffFile() {
    const current = this.sessions.find(entry => this.localSessionId
      ? entry.localSessionId === this.localSessionId
      : this.sessionId && entry.sessionId === this.sessionId);
    return current?.openingHandoffFile || null;
  }

  switchSession(localSessionId, reason = 'switch', sessionChangeToken,
    carryTodoFrom = reason === 'wash' ? this.localSessionId : null) {
    if (typeof localSessionId !== 'string' || !localSessionId) {
      return { ok: false, reason: 'not_found' };
    }
    if (reason !== 'switch' && reason !== 'wash') {
      throw new TypeError('session switch reason must be "switch" or "wash"');
    }
    const session = this.sessions.find((entry) => entry.localSessionId === localSessionId);
    if (!session) {
      return { ok: false, reason: 'not_found' };
    }
    if (session.runner !== this.cfg.runner || !createRunner.supportsSession(session.runner, 'resume')) return { ok: false, reason: 'runner_mismatch' };
    if (this._sessionChangeBlocked(sessionChangeToken)) {
      return { ok: false, reason: 'busy' };
    }
    if (localSessionId === this.localSessionId) {
      return { ok: true, localSessionId, sessionId: session.sessionId, previous: localSessionId };
    }

    this.turnWatchdogs.clear();
    this._cancelApprovals();
    this._clearApprovalMemory();
    const rotationFrom = this.sessionId || this.localSessionId;
    if (this.proc) this.backgroundLedger.stop(this);
    const switched = this._sessionLedger.switchTo(localSessionId);
    this._fabricatedOpener.drop();
    this.todoState.carryOver(carryTodoFrom, localSessionId);
    this._sessionRotate.sessionChanged(!!sessionChangeToken, rotationFrom);
    this._onSessionChange?.();
    this._emitSessionSegment(reason);
    this._emitTodo();
    this.backgroundLedger.clear(localSessionId);
    this._emitBackgroundSnapshot();
    if (this.proc) this._killAndRestart('switch session', { requested: true });
    return { ok: true, localSessionId, sessionId: this.sessionId, previous: switched.previous };
  }
  prepareRunnerChange(nextRunner) {
    return prepareSessionForRunnerChange(this, nextRunner);
  }

  rotate(opts) { return this._sessionRotate.request(opts); }
  rotateCheckpoint(manager) { return this._sessionRotate.checkpoint(manager); }
  rotationPerforming() { return !!this._sessionRotate.performing; }
  get lastRotate() { return this._sessionRotate.last; }

  // ---------- process lifecycle ----------

  buildSpawnArgs() {
    const { nextSessionId, argument } = this.runner.sessionSpawnInput(
      this._sessionLedger, this.currentOpeningHandoffFile());
    return this.runner.buildSpawnArgs(
      this.sessionId,
      null,
      PI_APPROVAL_POLICY,
      this._recallEnvironment(nextSessionId),
      argument,
      this._processAccess,
    );
  }

  _prepareProcessAccess() {
    if (!this.scopedTokens) return null;
    const token = this.scopedTokens.create(this.name, { active: false });
    const root = path.join(this.dataDir, 'mcp');
    const configDirectory = path.join(root, `${this.name}-${crypto.randomUUID()}`);
    try {
      fs.mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
      fs.chmodSync(root, 0o700);
      fs.chmodSync(configDirectory, 0o700);
    } catch (error) {
      this.scopedTokens.revoke(token);
      throw error;
    }
    this._processAccess = { token, configDirectory };
    return this._processAccess;
  }

  _revokeProcessAccess() {
    const access = this._processAccess;
    if (!access) return;
    this._processAccess = null;
    this.scopedTokens.revoke(access.token);
    fs.rmSync(access.configDirectory, { recursive: true, force: true });
  }

  _childEnvironment(env) { return childEnvironment.call(this, env); }

  _shellEnvironment() { return shellEnvironment.call(this); }

  startShell(command) {
    if (this._destroyed) {
      const error = new Error('agent runtime has been destroyed');
      error.code = 'shell_unavailable';
      throw error;
    }
    if (this.cfg.transport !== 'local' || !createRunner.capabilitiesFor(this.cfg.runner).persistent) {
      const error = new Error('shell commands require a local Claude or Pi window');
      error.code = 'shell_unavailable';
      throw error;
    }
    if (this._activeShell) {
      const error = new Error('a shell command is already running');
      error.code = 'shell_active';
      throw error;
    }
    if (typeof command !== 'string' || !command.trim()) {
      const error = new Error('command must be non-empty');
      error.code = 'shell_invalid';
      throw error;
    }
    this._ensureSessionState();
    this.ensureLocalSession();
    const shell = new ShellCommand({
      command,
      cwd: this.cfg.workDir,
      env: this._shellEnvironment(),
      spawn: this._shellSpawn,
    });
    this._activeShell = shell;
    shell.once('start', event => {
      if (!this._destroyed && this._activeShell === shell) {
        this.emit('shell:start', { agent: this.name, ...event });
      }
    });
    shell.on('output', event => {
      if (this._destroyed || this._activeShell !== shell) return;
      this.emit('shell:output', { agent: this.name, ...event });
    });
    shell.once('done', result => {
      if (this._activeShell === shell) this._activeShell = null;
      if (this._destroyed) return;
      const completed = { ...result, localSessionId: this.localSessionId };
      this._pendingShellResults.push(completed);
      this.emit('shell:done', { agent: this.name, ...completed });
      this._emitQueueUpdate();
    });
    shell.start();
    return { id: shell.id, command: shell.command, startedAt: shell.startedAt };
  }

  abortShell() {
    if (!this._activeShell) return false;
    return this._activeShell.abort();
  }

  // One note per window at a time: a bracket-headed first segment is the model
  // writing a message it never received; the note is prefixed once into the next
  // new turn, then dropped.
  _noteFabricatedReply(job, text) {
    if (!createRunner.capabilitiesFor(this.cfg.runner).textSegments && text) {
      this._fabricatedOpener.note(job, text);
    }
  }

  _noteFabricatedOpener(job, content) {
    this._fabricatedOpener.note(job, content);
  }

  _fabricatedOpenerNote(job) {
    return this._fabricatedOpener.reminderFor(job);
  }

  _shellBriefing(job) { return this._retractRuntime.shellBriefing(job); }

  _consumeTurnPrefixes(job, snapshot) {
    return interruptedTurn.consumePrefixes(this, job, snapshot);
  }

  _recallEnvironment(nextClaudeSessionId) { return recallEnvironment.call(this, nextClaudeSessionId); }

  _waitForPreviousProcess() {
    const previous = this._windowProcesses?.beforeStart(this.name);
    if (!previous) return false;
    const generation = this._generation;
    this._restartPending = true;
    const reason = '上一任窗口进程还没认清，正在收尾；这次先不启动，避免同一会话跑两份';
    this._processGone = { reason, at: new Date().toISOString(), restartAttempt: 0 };
    this._emitFlow({ kind: 'process', text: reason });
    this._setState('starting');
    previous.then(ready => {
      if (this._generation !== generation) return;
      this._restartPending = false;
      if (ready) { this.start(); return; }
      const reason = '上一任窗口进程的身份认不准，没收它；这次没有启动，确认旧进程退出后可再试';
      this._startFailure.failBeforeSpawn(this, new Error(reason));
      this._processGone = { reason, at: new Date().toISOString(), restartAttempt: 0 };
    });
    return true;
  }

  start() {
    if (this.proc || !this.runner.persistent || this._login?.locked() || this._retractRuntime.active()) return;
    if (this._destroyed || this._humanReviewHold || this._startupBlocked) return;
    if (this._restartPending || this._homeFiles?.blocked()) return;
    // Blocked by the old process still on its way out: this very attempt is the
    // fact that someone wants a process (a queued message, a session change, a
    // config restart, wake — they all come through here). Record the owed start
    // now; the old close will read it, never infer it from anywhere else.
    if (this._dyingProc) {
      this._restartPending = true;
      return;
    }
    if (this._waitForPreviousProcess()) return;
    this._cleanupBackground();
    this._clearApprovalMemory();
    if (!this.localSessionId && !this.sessionId) {
      this._sessionLedger.ensureLocalSession();
      this._saveSession();
    }
    this._stopping = false;
    const ignore = ensureMousecrewIgnore(this.cfg.workDir);
    if (ignore.warning) this._say('warn', ignore.warning);
    this._prepareProcessAccess();
    let spawnArgs;
    try {
      spawnArgs = this.buildSpawnArgs();
      this._pendingConfigRestart = false;
    } catch (error) {
      return this._startFailure.failBeforeSpawn(this, error);
    }
    const { command, args, env } = spawnArgs;
    this._say('info', `starting ${command}${this.sessionId ? ` (resume ${this.sessionId.slice(0, 8)})` : ' (new session)'}`);
    const generation = ++this._generation; this._startFailure.started();
    let proc; const spawnedAt = Date.now();
    try {
      proc = this._spawn(command, args, {
        cwd: this.cfg.workDir,
        env: this._childEnvironment(env),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      if (this._processAccess) this.scopedTokens.activate(this._processAccess.token);
    } catch (error) {
      spawnArgs.cleanup?.();
      this._revokeProcessAccess();
      if (!this._startFailure.limited()) {
        this._startFailure.cancelStart();
        throw error;
      }
      this._setState('error');
      this._onExit(-1, generation, null, null, error);
      return;
    }
    proc.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE' && error.code !== 'EOF') this._say('warn', `stdin write error: ${error.message}`);
    });
    attachProcessEvents.call(this, proc, generation, spawnArgs, spawnedAt);
  }

  stop() {
    this._startupBlocked = false;
    this._stopping = true;
    this._startFailure.resetAttempts();
    this._readyHandshake.stop();
    try { this._sessionChangeLock.releaseWashStop({ destructive: this._destroyed }); } catch (error) { this._say('warn', `wash-stop cleanup failed: ${error.message}`); }
    this._compacting = false;
    // A restart waiting for the old process's close dies here: when the close comes
    // there is no start owed to anyone (destroy() rides this same line).
    this._restartPending = false;
    this.turnWatchdogs.clear();
    this._cancelApprovals();
    this._clearApprovalMemory();
    for (const t of ['_restartTimer', '_idleTimer', '_claudeFollowupWaitTimer']) {
      clearTimeout(this[t]);
      this[t] = null;
    }
    const proc = this.proc;
    this._settleCommands();
    this.proc = null;
    this._revokeProcessAccess();
    this._generation++;
    this._settlePendingUsage();
    this._requeueInterjections('process stopped');
    // A turn in flight when the process is stood down gets its ending here: the old
    // process's close event is generation-gated and can never record it later.
    if (this._destroyed) {
      if (this.currentJob) this._logTurnEnd(this.currentJob, 'process-lost', 'process stopped mid-turn');
      if (this.runner.persistent) this.currentJob = null;
    } else interruptedTurn.stop(this);
    this._cleanupBackground();
    if (proc && this._humanReviewHold) {
      this._dyingProc = proc;
      proc.once('close', () => {
        if (this._dyingProc !== proc) return;
        this._dyingProc = null;
        if (this._restartPending && !this._destroyed) { this._restartPending = false; this.start(); }
      });
    }
    if (proc && !this._retractRuntime.stopWindowsProcess(proc, message => !this._destroyed && (this._say('warn', message), true))) {
      try { proc.stdin.end(); } catch { /* already gone */ }
      // Both fallbacks are unref'd: in a server they change nothing, but in a test or a
      // short-lived CLI they would be the only live handles and the process would hang
      // for their full duration. Cleanup code can be the thing that leaks.
      const hard = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 5000);
      hard.unref?.();
      const term = setTimeout(() => { try { proc.kill('SIGTERM'); } catch {} }, 200);
      term.unref?.();
    }
    this._setState('stopped');
    return saveSession(this, 'writeIfChanged');
  }

  /**
   * Restart this agent's process on request (the wedged ones included — nothing here
   * waits on a timer). The old process must be truly gone before the new one starts:
   * two processes writing the same session record is the thing this ordering prevents.
   * Never lands on 'error', never touches _restartCount, and the session is always
   * resumed. Returns immediately; the new process comes up whenever the old is gone.
   */
  restart() {
    this._readyHandshake.stop();
    if (this._destroyed) {
      this._say('info', 'restart requested — this agent has been destroyed');
      return { ok: false, reason: 'destroyed' };
    }
    if (!this.runner.persistent) {
      this._say('info', 'restart requested — no persistent process to restart');
      return { ok: false, reason: 'no-persistent-process' };
    }
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }

    if (this._dyingProc) {
      // A previous restart's old process is still on its way out. This request
      // re-hangs the owed start if a stop cleared it; either way the old close
      // does the rest, and nothing spawns over the dying process.
      this._restartPending = true;
      this._say('info', 'restart requested — a restart is already in flight');
      return { ok: true, interrupted: false };
    }

    const proc = this.proc;
    if (!proc) {
      this._startFailure.resetAttempts();
      this._say('info', 'restarting on request (process was away — starting now)');
      return this.start() || { ok: true, interrupted: false };
    }

    this._say('info', 'restarting on request');
    this._emitFlow({ kind: 'process', text: 'process restarted on request' });
    this._noteProcessGone('requested-restart');
    this._compacting = false;
    this.turnWatchdogs.clear();
    this._cancelApprovals();
    this._clearApprovalMemory();
    for (const t of ['_restartTimer', '_idleTimer']) {
      if (this[t]) { clearTimeout(this[t]); this[t] = null; }
    }
    const interrupted = !!this.currentJob || !!this._backgroundTurn;
    this._settlePendingUsage();
    interruptedTurn.recover(this,
      'restarted', 'process restarted on request mid-turn', 'restarted on request mid-turn',
    );
    // A background follow-up in flight is a live turn too: the restart is why it
    // ends, so it gets the same plain restarted ending as a foreground turn.
    this._retireProcess(proc, { outcome: 'restarted', detail: 'process restarted on request mid-turn' });
    return { ok: true, interrupted };
  }

  /**
   * Let the old process go and start its replacement on the old one's close
   * (SIGKILL guarantees it arrives); never before. The gates on start() keep every
   * other starter out of this window. Lands on 'stopped', never 'error'.
   * graceful: end stdin and give it 200ms before SIGTERM; otherwise SIGTERM now.
   */
  _retireProcess(proc, { outcome, detail, graceful = true } = {}) {
    this._settleCommands();
    this.proc = null;
    this._revokeProcessAccess();
    this._dyingProc = proc;
    this._generation++;
    this._requeueInterjections(detail || outcome || 'process restarted');
    this._cleanupBackground(outcome, detail);
    this._restartPending = true;
    proc.once('close', () => {
      // The close only reads facts, never infers: clear the dying process; a
      // destroyed runtime ends here; an owed start (recorded at the moment
      // someone asked) is spent on one start().
      if (this._dyingProc === proc) this._dyingProc = null;
      if (this._destroyed) return;
      if (!this._restartPending) return;
      this._restartPending = false;
      this.start();
    });
    if (this._retractRuntime.stopWindowsProcess(proc, message => !this._destroyed && (this._say('warn', message), true))) { this._setState('stopped'); return; }
    const hard = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 5000);
    if (hard.unref) hard.unref();
    if (graceful) {
      try { proc.stdin.end(); } catch { /* already gone */ }
      const term = setTimeout(() => { try { proc.kill('SIGTERM'); } catch {} }, 200);
      if (term.unref) term.unref();
      this._setState('stopped');
      return;
    }
    // 'stopped' first: the close can arrive inside kill() and start the replacement.
    this._setState('stopped');
    try { proc.kill('SIGTERM'); } catch { /* already gone */ }
  }

  /**
   * Bring the process up on request, without sending a message or opening a turn.
   * Never kills anything: a process already up (or coming up) is left alone. A
   * pending error-restart timer is cancelled — the start happens now instead.
   */
  wake() {
    if (this._destroyed) {
      this._say('info', 'wake requested — this agent has been destroyed');
      return { ok: false, reason: 'destroyed' };
    }
    if (!this.runner.persistent) {
      this._say('info', 'wake requested — no persistent process to start');
      return { ok: false, reason: 'no-persistent-process' };
    }
    if (this.proc) {
      const reason = this.state === 'starting' ? 'already-starting' : 'already-running';
      this._say('info', `wake requested — ${reason.replace('-', ' ')}`);
      return { ok: false, reason };
    }
    if (this._restartPending) {
      this._say('info', 'wake requested — a restart is in flight');
      return { ok: false, reason: 'restarting' };
    }
    if (this._dyingProc) {
      // A stop cancelled the owed start, but this wake IS a new request for the
      // process: hang one on the old close and say so. 'restarting' is only said
      // while a start is actually owed — never for a window that ends in nothing.
      this._restartPending = true;
      this._say('info', 'wake requested — the old process is still exiting; starting when it is gone');
      return { ok: true };
    }
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    this._startFailure.resetAttempts();
    this._say('info', 'woken on request — starting process');
    return this.start() || { ok: true };
  }

  _emitUsage(signal, turn) {
    // One row per model call, forwarded to the ledger. Numbers and names only —
    // the runner already stripped everything else.
    this.emit('usage', {
      agent: this.name,
      ts: new Date().toISOString(),
      provider: signal.provider ?? null,
      model: signal.model ?? null,
      input: signal.input ?? null,
      cacheRead: signal.cacheRead ?? null,
      cacheWrite: signal.cacheWrite ?? null,
      output: signal.output ?? null,
      reasoning: signal.reasoning ?? null,
      listPriceUsd: signal.listPriceUsd ?? null,
      billing: signal.billing ?? null,
      turnId: turn && turn._turn ? turn._turn.id : null,
      source: turn && turn.opts ? (turn.opts.source || null) : null,
      caller: signal.caller || (turn && turn.opts ? (turn.opts.caller || null) : null),
    });
  }

  _recordUsage(signal, turn) {
    // Every usage signal takes this one funnel — live ones and the teardown
    // settle alike — so a settled call lands on the ledger and on the speed
    // window exactly like one reported in flight.
    this._emitUsage(signal, turn);
    // A usage row is one model call — the runner timed its streaming on the
    // same signal. Steps OutputSpeed rejects hand back null, nothing is published.
    const speed = this._speed.step({ ms: signal.stepMs, tokens: signal.output, model: signal.model ?? null });
    if (speed) this.emit('speed', { agent: this.name, ...speed });
  }

  _settlePendingUsage() {
    // A runner that buffers a call's counts (claude's pendingUsage) can still
    // hold the last known numbers when the process is ending. Settle them onto
    // the live turn — once, while that turn's id and source are still
    // attributable — before any teardown clears it. A runner with nothing
    // pending hands back null and no row is fabricated.
    if (typeof this.runner.settleUsage !== 'function') return;
    const signal = this.runner.settleUsage();
    if (signal) this._recordUsage(signal, this._activeTurn());
  }

  _onExit(code, generation = this._generation, proc = this.proc, signal = null, error = null) {
    if (generation !== this._generation || proc !== this.proc) return;
    try { this._sessionChangeLock.releaseWashStop(); } catch (failure) { this._say('warn', `wash-stop cleanup failed: ${failure.message}`); }
    const restartVisibility = this._flowVisibility();
    const startFailure = this._startFailure.recordExit(this, error, processExitLabel(code, signal));
    const willRestart = startFailure.restart;
    const exitLevel = (code === 0 && !signal) ? 'info' : 'error';
    let restartAnnounced = false;
    if (willRestart) {
      const attempt = this._restartCount + 1;
      const delay = Math.min(2000 * 2 ** (attempt - 1), 30_000);
      this._emitFlow({
        kind: 'process-error',
        level: exitLevel,
        text: `process exited (${processExitLabel(code, signal)}) · restarting in ${delay / 1000}s (attempt ${attempt})`,
      }, restartVisibility);
      restartAnnounced = true;
    }
    this._settlePendingUsage();
    this._settleCommands();
    this.proc = null;
    this._revokeProcessAccess();
    this._compacting = false;
    this.turnWatchdogs.clear();
    interruptedTurn.beforeExit(this, `process exited (${processExitLabel(code, signal)})`);
    this._cleanupBackground();
    this._cancelApprovals(false);
    this._clearApprovalMemory();

    if (this.currentJob && (
      this.currentJob._loginFailureGeneration === generation
      || this.currentJob._loginExitGeneration === generation
      || this._login?.locked()
    )) {
      const job = this.currentJob;
      this._logTurnEnd(job, 'failed', `login required; process exited (${processExitLabel(code, signal)})`);
      this._requeueLoginJob(job);
      this.currentJob = null;
    } else if (this.currentJob) {
      interruptedTurn.settle(
        this, 'process-lost', `process exited (${processExitLabel(code, signal)}) mid-turn`,
      );
    }
    this._emitQueueUpdate();

    if (this._login?.locked()) { this._setState('stopped'); return; }
    if (this._stopping || this.state === 'stopped') return;

    if (startFailure.droppingSession) {
      this._say('warn', 'repeated crashes — dropping session and starting clean');
      this._emitFlow({
        kind: 'process-error', level: 'error', text: `process crashed repeatedly · session discarded${startFailure.stop ? '' : ' and restarted'}`,
      }, restartVisibility);
      this._sessionLedger.dropAfterRepeatedCrash(
        createRunner.configuredContextWindow(this.cfg.runner, this.contextLimit),
      );
      this._saveSession();
      this.emit('session:reset', { reason: 'repeated-crash' });
      this.emit('session', { agent: this.name, sessionId: null, reason: 'reset' });
      this._emitTodo();
      this._emitBackgroundSnapshot();
    }
    this.stats.errors++;
    if (startFailure.stop) {
      this._startFailure.stop(this, startFailure);
      return;
    }
    this._scheduleRestart({
      detail: processExitLabel(code, signal), visibility: restartVisibility,
      announced: restartAnnounced, level: exitLevel,
    });
    this._setState('error');
    if (startFailure.droppingSession) SessionRotate.greetDroppedSession(this);
  }

  _scheduleRestart(processExit = null) {
    this._startFailure.scheduleRestart(this, processExit);
  }

  /**
   * Kill a wedged process and recover the queue (unlike stop(), which stands down).
   * requested: the App itself is replacing the process for a session change. That
   * is not a failure, so no error line, no error state and no restart backoff.
   */
  _killAndRestart(reason, { requested = false, watchdog = null, readyHandshake = false } = {}) {
    this._readyHandshake.stop({ preserveFailure: readyHandshake });
    const quiet = requested && this.runner.persistent && !!this.proc;
    this._say(quiet ? 'info' : 'warn', `${reason} — ${quiet ? 'replacing' : 'killing'} process`);
    if (watchdog) this.emit('watchdog', { agent: this.name, ...watchdog });
    if (!quiet) {
      const visibility = this._flowVisibility();
      this._emitFlow({ kind: 'process-error', level: 'error', text: `${reason} · process killed and restarted` }, visibility);
    }
    this._compacting = false;
    this.turnWatchdogs.clear();
    this._cancelApprovals();
    this._clearApprovalMemory();
    const proc = this.proc;
    this._settlePendingUsage();
    this._settleCommands();
    if (this.currentJob) {
      const job = this.currentJob;
      const error = new Error(reason);
      error.reported = true;
      this._attachTurnError(error, job);
      this._logTurnEnd(job, 'process-lost', reason);
      job.reject(error);
      this.currentJob = null;
    }
    if (quiet) {
      this._noteProcessGone('requested-restart');
      this._retireProcess(proc, { graceful: false });
      return;
    }
    if (readyHandshake && proc) {
      this._noteProcessGone(reason);
      this._retireProcess(proc, { outcome: 'process-lost', detail: reason, graceful: false });
      return;
    }
    this.proc = null;
    this._revokeProcessAccess();
    const generation = ++this._generation;
    this._requeueInterjections(reason);
    this._cleanupBackground();
    if (proc && this._retractRuntime.stopWindowsProcess(proc, message => !this._destroyed && (this._say('warn', message), true), () => { if (generation === this._generation) this._scheduleRestart(); })) { this._setState('error'); return; }
    if (proc) { try { proc.kill('SIGTERM'); } catch {} }
    this._setState('error');       // not 'stopped', so _onExit reschedules and drains
    this._scheduleRestart();
  }

  _setState(state) {
    this.state = state;
    this.emit('state', { agent: this.name, state });
    // The step tracker only lives while a turn does; idle and stopped mean no step.
    if (state === 'idle' || state === 'stopped') this._recordActivity(null);
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    const backgroundHold = this.backgroundTaskCount() > 0
      || this._backgroundWakePending || this._backgroundTurn || this._claudeFollowupsPending.length;
    if (state === 'idle' && backgroundHold) return;
    if (state === 'idle' && !this._sessionChangeLock.active() && !this.currentJob && this._pendingConfigRestart) {
      this._restartForConfig();
      return;
    }
    if (state === 'idle' && this.proc && this.cfg.idleShutdown !== false && this.cfg.idleTimeoutMs > 0) {
      this._idleTimer = setTimeout(() => {
        this._say('info', `idle for ${Math.round(this.cfg.idleTimeoutMs / 60000)}min — standing down`);
        this.emit('log', {
          kind: 'idle-shutdown',
          message: `idle for ${Math.round(this.cfg.idleTimeoutMs / 60000)}min — standing down`,
        });
        this._noteProcessGone('idle-shutdown');
        this.stop();
      }, this.cfg.idleTimeoutMs);
      if (this._idleTimer.unref) this._idleTimer.unref();
    }
  }
  /** Reset the idle timer without sending anything. Cheap way to keep a process warm. */
  keepAlive() {
    if (this.state === 'idle') this._setState('idle');
  }
  abort() {
    if (!this._activeTurn() || !['busy', 'waiting_approval'].includes(this.state)) {
      this.emit('abort', { agent: this.name, pendingOnly: true });
      return { ok: false, reason: 'idle' };
    }
    if (typeof this.runner.abort !== 'function') {
      return { ok: false, reason: 'unsupported' };
    }
    if (!this.proc) return { ok: false, reason: 'idle' };
    const turn = this._activeTurn();
    if (turn) turn._interrupted = true;
    this.emit('abort', { agent: this.name });
    this._cancelApprovals();
    this._setState('busy');
    this.runner.abort(this.proc);
    return { ok: true };
  }

  updateConfig(cfg) {
    if (!this.proc) this._startFailure.resetAttempts();
    this.cfg = cfg;
    this.runner.cfg = cfg;
    this._login?.updateConfig(cfg);
    if (this._askingProcessUnderNever()) {
      for (const id of [...this.pendingApprovals.keys()]) {
        try { this.answerApproval(id, 'allow'); } catch { /* not written: the card stays up for the person to answer; an exit cancels it */ }
      }
    }
    this._pendingConfigRestart = true;
    if (!this.configRestartBlocked()) this._restartForConfig();
    return { queued: this._pendingConfigRestart };
  }

  configRestartBlocked = () => !!(this._sessionChangeLock.active() || this.currentJob || this.state === 'starting'
    || this.backgroundTaskCount() || this._backgroundWakePending || this._backgroundTurn
    || this._claudeFollowupsPending.length);

  _restartForConfig() {
    if (!this._pendingConfigRestart || this.configRestartBlocked()) return;
    if (!this.proc) {
      this._pendingConfigRestart = false;
      return;
    }
    this._noteProcessGone('config-change');
    this.stop();
    if (this.runner.persistent) this.start();
  }

  // ---------- stream handling ----------

  _onStdout(raw, generation = this._generation) {
    if (generation !== this._generation) return;
    this._stdoutBuf += raw.toString();
    let idx;
    while (generation === this._generation && (idx = this._stdoutBuf.indexOf('\n')) >= 0) {
      const line = this._stdoutBuf.slice(0, idx).trim();
      this._stdoutBuf = this._stdoutBuf.slice(idx + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); }
      catch { interruptedTurn.observe(this._activeTurn(), { type: 'flow', kind: 'raw' }); continue; }
      for (const signal of this.runner.translate(ev)) this._handleSignal(signal);
    }
  }

  _handleSignal(signal) {
    if ((signal.type === 'background:turn-start' || signal.emptyNotification || this._backgroundTurn)
        && claudeTurn.call(this, signal)) return;
    // Any word from the runner layer counts as signs of life for the active turn.
    if (this._activeTurn()) this._lastActivityAt = Date.now();
    if (signal.activity) this.turnWatchdogs.resetIdle();
    if (signal.type === 'turn:end') this._compactThreadsSignal(signal);
    switch (signal.type) {
      case 'prompt:accepted':
        return interruptedTurn.accept(this);
      case 'session':
        if (signal.sessionId) registerSession(this, signal.sessionId);
        break;

      case 'ready': {
        const wasStarting = this.state === 'starting';
        this._readyHandshake.ready();
        this._restartCount = 0;
        this._startFailure.ready();
        const activeTurn = this._activeTurn();
        if (wasStarting) this._setState(activeTurn ? 'busy' : 'idle');
        else if (!activeTurn) this._setState('idle');
        this._drainQueue();
        break;
      }

      case 'commands:replace': {
        const commands = storedCommands(signal.commands);
        if (commands !== null) {
          this.commands = commands;
          this._saveSessionLater();
        }
        break;
      }

      case 'commands:response':
        if (this._pendingCommands && signal.requestId === this._pendingCommands.requestId) {
          this._settleCommands({
            known: signal.known === true,
            commands: storedCommands(signal.commands) || [],
          });
        }
        break;

      case 'usage':
        // The turn's id and source are attached here, where the live turn is
        // known; rows outside any turn keep them null rather than guessing.
        this._recordUsage(signal, signal.outsideTurn ? null : this._activeTurn());
        break;

      case 'startup-blocked':
        this.stop();
        this._startupBlocked = true;
        this._say('error', signal.message);
        this._emitFlow({ kind: 'error', text: signal.message });
        break;
      case 'login-required':
        if (this.currentJob && this._login) {
          this.currentJob._loginFailureGeneration = this._generation;
        }
        this._login?.required(signal.message);
        break;

      case 'context': {
        // Context is measured from the usage each model call reports, NOT from the
        // end-of-turn roll-up. The roll-up sums every tool round in the turn, so it
        // tracks how many tools ran rather than how full the window is — using it gives
        // you a level that climbs with tool use and never matches reality.
        if (!this._sessionLedger.setContext(signal)) break;
        this.emit('context', {
          agent: this.name,
          tokens: this.contextTokens,
          window: this.contextWindow,
          sessionBytes: this.sessionBytes,
        });
        break;
      }

      case 'context:refresh':
        if (typeof this.runner.requestContext === 'function') this.runner.requestContext(this.proc);
        break;

      case 'wash-stop':
        if (this._sessionChangeLock.receiveWashStop(signal.session ?? this.sessionId)) this.emit('wash-stop', { agent: this.name, phase: signal.phase });
        break;

      case 'compaction': {
        const visibility = signal.outsideTurn ? {} : this._turnVisibility();
        if (signal.phase === 'start') {
          this._compacting = true;
          this.turnWatchdogs.suspendIdle();
          if (!signal.hidden) this.emit('compaction', {
            agent: this.name, phase: 'start', reason: signal.reason, ...visibility,
          });
          break;
        }
        const wasCompacting = this._compacting;
        // Pi refreshes usage asynchronously after compaction. Invalidate the old
        // measurement before releasing the hold or notifying any end listener;
        // estimatedTokensAfter is not the authoritative get_session_stats usage.
        // Also refresh after aborts: keep tokens unknown until Pi reports them.
        this._sessionLedger.finishCompaction(!!signal.ok);
        this._saveSession();
        this._compacting = false; this._compactThreadsSignal(signal);
        this.emit('context', {
          agent: this.name, tokens: null, window: this.contextWindow, sessionBytes: null,
        });
        if (!signal.hidden) this.emit('compaction', {
          agent: this.name, phase: 'end', reason: signal.reason,
          ok: !!signal.ok, count: this.compactions,
          tokensBefore: signal.tokensBefore, tokensAfter: signal.tokensAfter,
          ...visibility,
        });
        if (wasCompacting) this.turnWatchdogs.resumeIdle();
        break;
      }

      case 'self-compaction':
        this.emit('self-compaction', {
          agent: this.name, phase: signal.phase,
          ...(signal.reason ? { reason: signal.reason } : {}),
        });
        break;

      case 'quota': {
        const { type: _type, ...value } = signal;
        const quota = this.quotaStore ? this.quotaStore.record(value) : value;
        if (quota) this.emit('quota', { agent: this.name, ...quota, ...(this.quotaStore ? { now: new Date(this.quotaStore.now()).toISOString() } : {}) });
        break;
      }

      case 'background:snapshot':
      case 'background:started':
      case 'background:progress':
      case 'background:updated':
      case 'background:notification':
      case 'background:replay':
      case 'background:output-candidate':
      case 'background:finished':
        this.backgroundLedger.handle(this, signal);
        break;

      case 'background:observed':
        this._backgroundWake.observed(signal.taskId);
        break;

      case 'interjection:delivered':
        this._deliverInterjection(signal.text, signal.interjectionId);
        break;

      case 'interjection:undelivered':
        this._undeliverInterjection(signal.text, signal.interjectionId, signal.reason);
        break;

      case 'approval':
        this._requestApproval(signal);
        break;

      case 'ui:notify':
        // Fire-and-forget: never answered. The logbook file is the only consumer of
        // these lines (the device page polls it), so append directly with the level.
        if (this._logbook) {
          this._logbook.append({ level: signal.level, agent: this.name, kind: 'extension', text: signal.message });
        }
        break;

      case 'ui:cancel':
        if (typeof this.runner.respondApproval === 'function') {
          this.runner.respondApproval(this.proc, {
            requestId: signal.requestId,
            protocol: { method: 'unsupported', options: [] },
          }, 'cancelled');
        }
        this.emit('log', { kind: 'log', message: signal.message });
        break;

      case 'log':
        this.emit('log', { kind: 'log', message: signal.message });
        break;

      case 'flow': {
        const { type: _type, ...flow } = signal;
        if (signal.kind === 'retry') {
          if (Number.isFinite(signal.waitMs) && signal.waitMs > 0) this.turnWatchdogs.wait(signal.waitMs);
          const retry = {};
          if (Number.isFinite(signal.attempt)) retry.attempt = signal.attempt;
          if (Number.isFinite(signal.maxAttempts)) retry.maxAttempts = signal.maxAttempts;
          this._emitActivity('retrying', this._activeTurn(), retry);
        }
        // A recovery only clears the retry; it must not erase tools already started
        // in this turn (the claude layer appends it to the same signal batch).
        if (signal.kind === 'recovered') {
          if (this._activeTools.size) this._settleActivity();
          else this._emitActivity('waiting_model');
        }
        interruptedTurn.emitFlow(this, flow);
        break;
      }

      case 'activity':
        this._emitActivity(signal.phase);
        break;

      case 'thinking':
        this._thinkingSignal(signal);
        break;

      case 'tool':
        this._toolSignal(signal);
        break;

      case 'delta':
        if (signal.text) {
          if (this.currentJob) this.currentJob._chunks.push(signal.text);
          if (this._backgroundTurn) this._backgroundTurn._chunks.push(signal.text);
          this._recordText(this._activeTurn(), signal.text);
          if (this.currentJob || this._backgroundTurn || !this.runner.persistent) {
            const visibility = this._turnVisibility();
            this.emit('delta', { agent: this.name, text: signal.text, ...visibility });
          }
        }
        break;

      case 'text:end': {
        const job = this._activeTurn();
        this._endRecordedText(job, signal.content);
        if (job && !job._firstTextSegmentSeen) {
          job._firstTextSegmentSeen = true;
          this._noteFabricatedOpener(job, signal.content);
        }
        // text:end 是这一轮的段；整段回读只在不报段的模型上走（done 那一支）。
        if (job) {
          this.emit('text:end', {
            agent: this.name, content: signal.content, ...this._conversationVisibility(job),
          });
        }
        break;
      }

      case 'failure': {
        if (!this.currentJob && this._backgroundTurn) {
          this._diagnoseClaudeFollowupOrigin(this._backgroundTurn, signal.origin);
          this._logTurnEnd(this._backgroundTurn, 'failed', `background completion turn failed: ${signal.message}`);
          this.turnWatchdogs.clear();
          this._cancelApprovals();
          this._backgroundTurn = null;
          this._finishTurnState();
          break;
        }
        if (!this.currentJob) {
          this._say('warn', `unsolicited failure discarded: ${signal.message}`);
          this._setState('idle');
          this._drainQueue();
          break;
        }
        const job = this.currentJob;
        this.turnWatchdogs.clear();
        this._cancelApprovals();
        this.currentJob = null;
        this.stats.errors++;
        if ((signal.loginRequired || job._loginFailureGeneration === this._generation)
            && this._login) {
          this._logTurnEnd(job, 'failed', signal.message);
          this._requeueLoginJob(job, this._generation);
          this._emitQueueUpdate();
          this._finishTurnState();
          break;
        }
        interruptedTurn.settleFailedTurn(this, job, signal);
        break;
      }

      case 'done': {
        const text = typeof signal.text === 'string'
          ? signal.text
          : (this.currentJob ? this.currentJob._chunks.join('') : '');
        this._noteFabricatedReply(this.currentJob || this._backgroundTurn, text);
        const openerUndelivered = signal.openerUndelivered === true ? { openerUndelivered: true } : {};
        if (!this.currentJob && this._backgroundTurn) {
          const turn = this._backgroundTurn;
          this._diagnoseClaudeFollowupOrigin(turn, signal.origin);
          this.turnWatchdogs.clear();
          this._cancelApprovals();
          this._backgroundTurn = null;
          this.todoState.turnCompleted(turn.localSessionId);
          Object.assign(this.stats, { messages: this.stats.messages + 1, lastActiveAt: new Date().toISOString() });
          this._sessionLedger.completeMessage(turn.localSessionId, this.stats.lastActiveAt);
          this._saveSessionLater();
          this._logTurnEnd(turn, turn._interrupted ? 'interrupted' : 'finished');
          const result = {
            text,
            sessionId: this.sessionId,
            localSessionId: turn.localSessionId,
            cost: signal.cost || 0,
            durationMs: Date.now() - turn._startedAt,
            turn: this._finalizeTurnRecord(turn, text, false),
            ...this._turnVisibility(turn),
            ...openerUndelivered,
            ...(turn._replyAttachments?.length
              ? { attachments: turn._replyAttachments }
              : {}),
          };
          this.emit('done', {
            agent: this.name, ...result,
            caller: turn.opts.caller || null,
          });
          this._refreshQuota();
          this._finishTurnState();
          break;
        }
        if (!this.currentJob) {
          // A result with nobody waiting: the turn it belonged to already ended (timeout,
          // restart). Returning to idle is right; inventing a recipient is not.
          this._say('warn', `unsolicited result, ${String(text).length} chars discarded`);
          this._setState('idle');
          this._drainQueue();
          break;
        }
        const job = this.currentJob;
        this.turnWatchdogs.clear();
        this._cancelApprovals();
        if (!this.runner.persistent) this.currentJob = null;
        if (this.runner.persistent) this.todoState.turnCompleted(job.localSessionId);
        Object.assign(this.stats, { messages: this.stats.messages + 1, lastActiveAt: new Date().toISOString() });
        if (this.runner.persistent) {
          this._sessionLedger.completeMessage(job.localSessionId, this.stats.lastActiveAt);
        }
        if (this.runner.persistent) this._saveSessionLater();
        const durationMs = Date.now() - job._startedAt;
        let result = this.runner.persistent
          ? { text, sessionId: this.sessionId, cost: signal.cost || 0, durationMs,
            turn: this._finalizeTurnRecord(job, text, false) }
          : { text, durationMs, cost: signal.cost || 0,
            turn: this._finalizeTurnRecord(job, text, false) };
        result = { ...result, ...openerUndelivered };
        if (job.opts.source === 'dm' || job.opts.source === 'background'
            || job.opts.source === 'group') {
          result = { ...result, localSessionId: job.localSessionId };
        }
        if (job._replyAttachments?.length) {
          result = { ...result, attachments: job._replyAttachments };
        }
        const visibility = this._turnVisibility(job);
        this.emit('done', {
          agent: this.name, ...result, ...visibility,
          caller: job.opts.caller || null,
        });
        this._refreshQuota();
        this._logTurnEnd(job, job._interrupted ? 'interrupted' : 'finished',
          signal.refused ? signal.text || 'stop_reason: refusal' : '', { ...(signal.truncated === true ? { truncated: true } : {}),
            ...(signal.refused === true ? { refused: true } : {}), ...(signal.localCommand === true ? { localCommand: true } : {}) });
        job.resolve(job._interrupted ? { ...result, interrupted: true } : result);
        if (this.runner.persistent) this.currentJob = null;
        this._finishTurnState();
        break;
      }

      case 'command:done': {
        if (!this.currentJob) {
          this._say('warn', `unsolicited command result discarded: ${signal.command || 'unknown'}`);
          this._setState('idle');
          this._drainQueue();
          break;
        }
        if (!this.currentJob.opts.command) {
          this._handleSignal({ type: 'done', text: signal.text, cost: 0, localCommand: true });
          break;
        }
        const job = this.currentJob;
        this.turnWatchdogs.clear();
        this._cancelApprovals();
        this.currentJob = null;
        const text = typeof signal.text === 'string' ? signal.text : '';
        this._logTurnEnd(job, job._interrupted ? 'interrupted' : 'finished', '', { localCommand: true });
        job.resolve({
          commandOutput: { command: job.opts.command, text },
          sessionId: this.sessionId,
          localSessionId: job.localSessionId,
          durationMs: Date.now() - job._startedAt,
        });
        this._finishTurnState();
        break;
      }
    }
  }

  _writeMessage(text, attachments, onPromptWritten) {
    this.runner.write(this.proc, text, attachments, onPromptWritten);
  }
  // The process keeps the permission mode it was spawned with until the queued config
  // restart; a window switched to never in the meantime answers that process's cards itself.
  _askingProcessUnderNever() {
    return this.proc?._mousecrewPermissions === 'ask' && this.cfg.permissions === 'never';
  }

  _approvalKey(approval) {
    return `${approval.source}\0${approval.server || ''}\0${approval.tool}`;
  }

  _publicApproval(approval) {
    return {
      type: 'approval',
      requestId: approval.requestId,
      tool: approval.tool,
      title: approval.title,
      input: approval.input,
      source: approval.source,
      ...(approval.server ? { server: approval.server } : {}),
    };
  }

  _requestApproval(signal) {
    interruptedTurn.observe(this._activeTurn(), signal);
    if (!this._activeTurn() || !this.proc || typeof this.runner.respondApproval !== 'function') return;
    const approval = { ...signal, key: this._approvalKey(signal) };
    if (signal.instantAllow === true || this._askingProcessUnderNever()
        || washRoundAllow(signal, signal.outsideTurn ? null : this._activeTurn(), this.cfg)
        || this.sessionApprovals.has(approval.key)) {
      try { this.runner.respondApproval(this.proc, approval, 'allow'); return; } catch { /* unwritable allow: fall back to a card the person can answer */ }
    }
    if (this.pendingApprovals.has(approval.requestId)) return;
    this.pendingApprovals.set(approval.requestId, approval);
    this.turnWatchdogs.pause('approval');
    this._recordActivity('waiting_approval');
    this._setState('waiting_approval');
    this.emit('approval', { agent: this.name, ...this._publicApproval(approval) });
  }

  answerApproval(requestId, decision) {
    if (!APPROVAL_DECISIONS.has(decision)) {
      return { ok: false, reason: 'invalid_decision' };
    }
    const approval = this.pendingApprovals.get(requestId);
    if (!approval) {
      return { ok: false, reason: this.resolvedApprovals.has(requestId) ? 'resolved' : 'not_found' };
    }
    this.runner.respondApproval(this.proc, approval, decision);
    this.pendingApprovals.delete(requestId);
    this.resolvedApprovals.add(requestId);
    if (decision === 'allow_session') this.sessionApprovals.add(approval.key);
    this.emit('approval:resolved', { agent: this.name, requestId, decision });
    if (this.pendingApprovals.size === 0) {
      this.turnWatchdogs.resume('approval');
      if (this._activeTurn()) {
        this._setState('busy');
        this._settleActivity();
      }
    }
    return { ok: true, requestId, decision };
  }

  _cancelApprovals(writeResponse = true) {
    if (this.pendingApprovals.size === 0) return;
    for (const approval of this.pendingApprovals.values()) {
      if (writeResponse && this.proc && typeof this.runner.respondApproval === 'function') {
        try { this.runner.respondApproval(this.proc, approval, 'cancelled'); } catch { /* process is leaving */ }
      }
      this.resolvedApprovals.add(approval.requestId);
      this.emit('approval:resolved', {
        agent: this.name, requestId: approval.requestId, decision: 'cancelled',
      });
    }
    this.pendingApprovals.clear();
    this.turnWatchdogs.resume('approval');
  }

  _clearApprovalMemory() {
    this.sessionApprovals.clear();
    this.resolvedApprovals.clear();
  }

  _refreshQuota() {
    if (typeof this.runner.getQuota !== 'function') return Promise.resolve();
    return Promise.resolve(this.runner.getQuota(this._quotaSources))
      .then((signal) => { if (signal && !this._destroyed) this._handleSignal(signal); })
      .catch((error) => { if (!this._destroyed) this.emit('log', { kind: 'log', message: error.message }); });
  }
  _interjectionEligible(opts) {
    if (this._login?.locked() || this._retractRuntime.active()
        || (this._sessionChangeLock.washLocked()
          && !this._sessionChangeLock.allowsWhileWashLocked(opts))) return false;
    const capabilities = createRunner.capabilitiesFor(this.cfg.runner, this.cfg.acp?.provider);
    if (capabilities.interjectMode === 'none' || !this.runner.persistent || !this.proc
        || typeof this.runner.interject !== 'function') return false;
    if (this.pendingApprovals.size) return false;
    const visibility = this._visibility();
    if (!visibility.job || (visibility.background && !visibility.showReply)) return false;
    if (typeof this.runner.interjectionReady === 'function' && !this.runner.interjectionReady()) return false;
    return interjectionPolicy.canJoin(opts, { replyHome: visibility.job.opts.homeReply || null,
      groupTurn: visibility.group, slashCommand: capabilities.interjectOnSlashCommand === true });
  }
  currentTurnIsAppGroup() { return this.currentJob?.opts?.source === 'group'; }
  canInterject(opts = {}) { return this._interjectionEligible(opts); }

  interject(message, opts = {}) {
    if (!this._interjectionEligible(opts)) return null;
    let ticket;
    const work = new Promise((resolve, reject) => {
      ticket = {
        message, opts, resolve, reject,
        localSessionId: this.localSessionId,
        awaitingClaudeTurn: false,
      };
      try {
        if (typeof opts.onInterjectionStart === 'function') {
          opts.onInterjectionStart(ticket.localSessionId, this._activeTurn()?._turn?.id);
        }
        this._interjections.push(ticket);
        ticket.runnerInterjectionId = this.runner.interject(
          this.proc, message, opts.attachments || [], opts,
        );
        this._onMessageTaken?.(opts);
        this._emitQueueUpdate();
      } catch (error) {
        const index = this._interjections.indexOf(ticket);
        if (index >= 0) this._interjections.splice(index, 1);
        try {
          if (typeof opts.onInterjectionStatus === 'function') {
            opts.onInterjectionStatus('undelivered', ticket.localSessionId);
          }
        } catch (metadataError) {
          reject(metadataError);
          return;
        }
        reject(error);
      }
    });
    work.interjected = true;
    return work;
  }

  _settleInterjection(ticket, status, turnId) {
    const index = this._interjections.indexOf(ticket); if (index < 0) return;
    this._interjections.splice(index, 1);
    try {
      if (typeof ticket.opts.onInterjectionStatus === 'function') {
        ticket.opts.onInterjectionStatus(status, ticket.localSessionId, status === 'delivered' && ticket.followupOwner === true, turnId);
      }
    } catch (error) {
      ticket.reject(error);
      this._emitQueueUpdate(); this._drainQueue();
      return;
    }
    ticket.resolve({
      text: '', interjected: true, delivered: status === 'delivered',
      localSessionId: ticket.localSessionId,
      ...(status === 'delivered' ? { followup: ticket.followupOwner === true, ...(turnId ? { turnId } : {}) } : { status }),
    });
    this._emitQueueUpdate(); this._drainQueue();
  }

  _findInterjection(text, interjectionId) {
    return this._interjections.find(candidate => (
      interjectionId
        ? candidate.runnerInterjectionId === interjectionId
        : !candidate.runnerInterjectionId && candidate.message === text
    ));
  }

  _deliverInterjection(text, interjectionId) {
    const ticket = this._findInterjection(text, interjectionId);
    if (!ticket) {
      this.emit('log', {
        kind: 'log', message: 'interjection delivery arrived after its pending ticket was gone',
      });
      return;
    }
    this._clearClaudeFollowupWaitTimer();
    if (ticket.awaitingClaudeTurn && !this._activeTurn()) this._startInterjectionTurn(ticket);
    this._settleInterjection(ticket, 'delivered', this._activeTurn()?._turn?.id);
    this._armClaudeFollowupWait();
  }

  _undeliverInterjection(text, interjectionId, reason) {
    const ticket = this._findInterjection(text, interjectionId);
    if (!ticket) {
      this.emit('log', {
        kind: 'log', message: 'interjection rejection arrived after its pending ticket was gone',
      });
      return;
    }
    this._settleInterjection(ticket, 'undelivered');
    this._clearClaudeFollowupWaitTimer(); this._armClaudeFollowupWait();
    if (this.state === 'busy' && !this._activeTurn() && !this._claudeFollowupWaitTimer) this._setState('idle');
    this.emit('log', {
      kind: 'log',
      message: `Pi rejected an interjection before acceptance: ${reason || 'unknown reason'}`,
    });
  }

  _requeueInterjections(reason) {
    if (!this._interjections.length) return;
    const tickets = this._interjections.splice(0);
    if (typeof this.runner.clearInterjections === 'function') this.runner.clearInterjections();
    const jobs = [];
    for (const ticket of tickets) {
      try {
        if (typeof ticket.opts.onInterjectionStatus === 'function') {
          ticket.opts.onInterjectionStatus('requeued', ticket.localSessionId);
        }
      } catch (error) {
        ticket.reject(error);
        continue;
      }
      jobs.push({
        message: ticket.message,
        opts: ticket.opts,
        resolve: ticket.resolve,
        reject: ticket.reject,
        _chunks: [],
      });
    }
    this.queue = interruptedTurn.withInterjections(this.queue, jobs);
    this.emit('log', {
      kind: 'log',
      message: `requeued ${jobs.length} interjection(s) after ${reason}`,
    });
    this._emitQueueUpdate();
  }

  // A message the brain had not taken when the turn ended is answered in a turn of
  // its own — Claude as a followup it announces, pi as a run it starts after the
  // settle, opened when the message lands — so the queue waits for that turn
  // instead of sending the next message into it.
  _holdInterjectionsAfterTurn() {
    for (const ticket of this._interjections) ticket.awaitingClaudeTurn = true;
  }

  _finishTurnState() {
    try { this._sessionChangeLock.finishWashStopTurn(); } catch (error) { this._say('warn', `wash-stop cleanup failed: ${error.message}`); }
    this._holdInterjectionsAfterTurn();
    const waitingForClaude = this._interjections.some(ticket => ticket.awaitingClaudeTurn);
    this._setState(waitingForClaude ? 'busy' : 'idle');
    this._armClaudeFollowupWait();
    this._drainQueue();
  }

  _activeTurn() {
    return this.currentJob || this._backgroundTurn;
  }

  _startInterjectionTurn(ticket) {
    // The followup turn belongs to the ticket it was started for; a ticket absorbed
    // into another ticket's followup never owned a turn. Where its reply goes follows
    // the tickets waiting for it (interjection-policy).
    const awaiting = this._interjections.filter(candidate => candidate.awaitingClaudeTurn);
    const uniform = awaiting.every(candidate => (candidate.opts.caller || 'dm') === (ticket.opts.caller || 'dm'));
    if (uniform) ticket.followupOwner = true;
    const reply = interjectionPolicy.followupReply(awaiting.map(candidate => candidate.opts));
    this._backgroundTurn = {
      _chunks: [],
      _startedAt: Date.now(),
      localSessionId: ticket.localSessionId,
      opts: {
        source: 'dm', caller: reply.caller, showReply: true, interjectionFollowup: true,
        ...(reply.homeReply ? { homeReply: reply.homeReply } : {}),
      },
    };
    this._beginTurnRecord(this._backgroundTurn);
    this._logTurnStart(this._backgroundTurn);
    this._setState('busy');
    this._emitActivity('waiting_model', this._backgroundTurn);
    this._lastActivityAt = this._backgroundTurn._startedAt;
    this.turnWatchdogs.start(this._backgroundTurn);
  }

  _startBackgroundTurn(expectedRunId, waitForContent, boundary) {
    this._backgroundTurn = {
      _chunks: [],
      _startedAt: Date.now(),
      localSessionId: this.localSessionId,
      roundBoundary: boundary,
      opts: { source: 'background', showReply: true, caller: 'self-wake' },
      ...(expectedRunId !== undefined ? { _expectedClaudeRunId: expectedRunId } : {}),
    };
    if (!waitForContent) {
      this._beginTurnRecord(this._backgroundTurn);
      this._logTurnStart(this._backgroundTurn);
    }
    this._setState('busy');
    if (!waitForContent) this._emitActivity('waiting_model', this._backgroundTurn);
    this._lastActivityAt = this._backgroundTurn._startedAt;
    this.turnWatchdogs.start(this._backgroundTurn);
  }

  _diagnoseClaudeFollowupOrigin(turn, origin) {
    if (!Object.hasOwn(turn || {}, '_expectedClaudeRunId')) return;
    const matches = origin?.kind === 'task-notification'
      && (turn._expectedClaudeRunId === null || origin.runId === turn._expectedClaudeRunId);
    if (!matches) {
      this.emit('log', {
        kind: 'log',
        message: `Claude background follow-up result origin did not match ${turn._expectedClaudeRunId || 'the queued notification'}`,
      });
    }
  }

  _clearClaudeFollowupWaitTimer() {
    if (this._claudeFollowupWaitTimer) clearTimeout(this._claudeFollowupWaitTimer);
    this._claudeFollowupWaitTimer = null;
  }

  _armClaudeFollowupWait(ms = CLAUDE_FOLLOWUP_WAIT_MS) {
    const awaitingInterjection = this._interjections.some(ticket => ticket.awaitingClaudeTurn);
    if (this.currentJob || this._backgroundTurn
        || (!this._claudeFollowupsPending.length && !awaitingInterjection)
        || this._claudeFollowupWaitTimer) return;
    this._claudeFollowupWaitTimer = setTimeout(() => {
      this._claudeFollowupWaitTimer = null;
      const left = this._interjections.some(ticket => ticket.awaitingClaudeTurn)
        && this.runner.interjectionWaitLeft?.(Date.now(), CLAUDE_FOLLOWUP_WAIT_MS);
      if (left > 0) return this._armClaudeFollowupWait(left);
      const count = this._claudeFollowupsPending.length;
      this._claudeFollowupsPending = [];
      if (count) {
        this.emit('log', {
          kind: 'log',
          message: `Claude background follow-up did not start within ${CLAUDE_FOLLOWUP_WAIT_MS}ms; released ${count} queued notification(s)`,
        });
      }
      const waiting = this._interjections.filter(ticket => ticket.awaitingClaudeTurn);
      if (createRunner.capabilitiesFor(this.cfg.runner, this.cfg.acp?.provider).interjectMode === 'followup'
          && typeof this.runner.clearInterjections === 'function') {
        this.runner.clearInterjections();
      }
      for (const ticket of waiting) this._settleInterjection(ticket, 'undelivered');
      if (waiting.length) {
        this.emit('log', {
          kind: 'log',
          message: `${waiting.length} interjection(s) got no turn of their own within ${CLAUDE_FOLLOWUP_WAIT_MS}ms`,
        });
      }
      if (!this._backgroundTurn && !this.currentJob) this._setState('idle');
      this._drainQueue();
    }, ms);
    if (this._claudeFollowupWaitTimer.unref) this._claudeFollowupWaitTimer.unref();
  }

  _visibility(job = this._activeTurn()) {
    const source = job?.opts?.source;
    const turnId = job?._turn?.id;
    const background = source === 'background';
    const group = source === 'group';
    return {
      job,
      source,
      turnId,
      background,
      showReply: background ? job.opts.showReply : undefined,
      group,
    };
  }

  _turnVisibility(job = this._activeTurn()) {
    const visibility = this._visibility(job);
    if (visibility.background) {
      return {
        background: true,
        showReply: visibility.showReply,
        ...(visibility.turnId ? { turnId: visibility.turnId } : {}),
      };
    }
    return {
      ...(visibility.group ? { group: true } : {}),
      ...(job?.opts?.interjectionFollowup ? { interjectionFollowup: true } : {}),
      ...(visibility.turnId ? { turnId: visibility.turnId } : {}),
    };
  }

  _flowVisibility(job = this._activeTurn()) {
    if (job && job === this._backgroundTurn && !job._turn) return { turn: false, showInConversation: false };
    const visibility = this._visibility(job);
    return {
      turn: !!visibility.job,
      ...(visibility.turnId ? { turnId: visibility.turnId } : {}),
      showInConversation: true,
    };
  }

  _conversationVisibility(job = this._activeTurn()) {
    const visibility = this._visibility(job);
    return {
      ...(visibility.turnId ? { turnId: visibility.turnId } : {}),
      showInConversation: !!visibility.job,
    };
  }

  _noteProcessGone(reason) {
    try { this._sessionChangeLock.clearWashStopGate(); } catch (error) { this._say('warn', `wash-stop cleanup failed: ${error.message}`); }
    this._processGone = { reason, at: new Date().toISOString() };
  }

  _processGoneStatus() {
    // A bounded start failure stays readable even when spawn never returned a process.
    // Otherwise unspawnedStatus keeps fresh runtimes and manager-only rows identical.
    if (Number.isInteger(this._processGone?.restartAttempt)) return this._processGone;
    if (!this.runner.persistent || !this._processEverStarted) {
      return unspawnedStatus(this.cfg).process;
    }
    return this._processGone || { reason: 'stopped', at: null };
  }

  _activityForStatus() {
    // The step belongs to a turn. The one exception is waking_up: it is emitted while
    // the message still sits at the head of the queue waiting for the process.
    if (this._activeTurn()) return this._activity;
    if (this._activity && this._activity.phase === 'waking_up' && this.queue.length) {
      return this._activity;
    }
    return null;
  }

  _recordActivity(phase, extra = null) {
    if (phase === null) {
      this._activity = null;
      this._activeTools.clear();
      return;
    }
    // Staying in the same phase (a second tool starts, one of several ends) keeps the
    // original since: the step began when the phase began.
    const since = this._activity && this._activity.phase === phase
      ? this._activity.since
      : new Date().toISOString();
    this._activity = { phase, since, ...(extra || {}) };
  }

  // The waiting phase is derived, never assigned: while any tool of this turn is
  // still running the step stays on it (named after the latest still running); only
  // with none left is the turn waiting on the model again.
  _settleActivity() {
    if (this._activeTools.size) {
      const names = [...this._activeTools.values()].filter(Boolean);
      this._recordActivity('tool', names.length ? { tool: names[names.length - 1] } : null);
    } else {
      this._recordActivity('waiting_model');
    }
  }

  _emitActivity(phase, job = this._activeTurn(), extra = null) {
    this._recordActivity(phase, extra);
    this.emit('activity', {
      agent: this.name, phase, ...this._conversationVisibility(job),
    });
  }

  _emitQueueUpdate() {
    const conversation = [];
    for (const ticket of this._interjections) {
      if (typeof ticket.opts.clientMessageId === 'string') {
        conversation.push({ id: ticket.opts.clientMessageId, interjection: true });
      }
    }
    const activeAhead = this._activeTurn() ? 1 : 0;
    for (let index = 0; index < this.queue.length; index++) {
      const job = this.queue[index];
      if (job.opts.source === 'dm' && typeof job.opts.clientMessageId === 'string') {
        conversation.push({ id: job.opts.clientMessageId, ahead: activeAhead + index });
      }
    }
    this.emit('queue:update', {
      agent: this.name,
      length: this.queue.length,
      conversation,
    });
  }

  _beginTurnRecord(job) { turnRecord.beginTurnRecord(job); }

  _closeRecordedText(job, endedAt) { turnRecord.closeRecordedText(job, endedAt); }

  _recordText(job, text) { turnRecord.recordText(job, text); }

  _endRecordedText(job, text) { turnRecord.endRecordedText(job, text); }

  _recordTool(job, tool) {
    interruptedTurn.observe(job, { type: 'tool', ...tool });
    turnRecord.recordTool(job, tool);
  }

  _recordFlow(job, flow) {
    interruptedTurn.observe(job, { type: 'flow', ...flow });
    turnRecord.recordFlow(job, flow);
  }

  // Dispatch still posts a group turn's partial text to the group, so the window files
  // its copy through the same done listener a finished group turn uses — one writer,
  // the executing session pinned on the event, incompleteness carried by partial + turn.
  _emitGroupPartialDone(job, result) {
    if (job.opts.source !== 'group') return;
    this.emit('done', {
      agent: this.name, ...result, ...this._turnVisibility(job),
      caller: job.opts.caller || null,
    });
  }

  _finalizeTurnRecord(job, text, incomplete) { return turnRecord.finalizeTurnRecord(job, text, incomplete); }

  readTurnSnapshot({ hiddenText = '' } = {}) {
    const job = this._activeTurn();
    if (!job?._turn || !this._conversationVisibility(job).showInConversation) return null;
    const turn = structuredClone(job._turn);
    let hidden = typeof hiddenText === 'string' ? hiddenText : '';
    if (hidden) {
      turn.items = turn.items.filter((item) => {
        if (!hidden || item.type !== 'text' || typeof item.text !== 'string') return true;
        const length = Math.min(hidden.length, item.text.length);
        if (item.text.slice(0, length) !== hidden.slice(0, length)) return true;
        item.text = item.text.slice(length);
        hidden = hidden.slice(length);
        return item.text.length > 0;
      });
    }
    return turn;
  }

  _attachTurnError(error, job) {
    if (!job) return error;
    const text = job._chunks.join('');
    error.text = text;
    error.localSessionId = job.localSessionId;
    error.turn = this._finalizeTurnRecord(job, text, true);
    if (job._replyAttachments?.length) error.attachments = job._replyAttachments;
    return error;
  }

  _emitFlow(flow, visibility = this._flowVisibility()) {
    const event = {
      agent: this.name,
      id: flow.id || `process-${++this._flowSerial}`,
      kind: flow.kind,
      text: flow.text,
      ts: flow.ts || new Date().toISOString(),
      ...(flow.level ? { level: flow.level } : {}),
      ...(Number.isFinite(flow.durationMs) ? { durationMs: flow.durationMs } : {}),
      ...visibility,
    };
    if (event.turn) this._recordFlow(this._activeTurn(), event);
    this.emit('flow', event);
  }

  attachReplyFiles(paths) {
    let turn;
    if (this.currentJob) {
      if (this.currentJob.opts.source === 'background' && !this.currentJob.opts.showReply) {
        throw new Error('reply files are unavailable for a background turn whose reply does not go to her');
      }
      // 主窗 / 副窗之间递话那一轮看得见了，但这句话是回给对方那扇窗的：照旧不能挂附件。
      if (['main-window-message', 'main-window-reply'].includes(this.currentJob.opts.caller)) {
        throw new Error('reply files are unavailable for a relay turn');
      }
      if (!['dm', 'background'].includes(this.currentJob.opts.source)) {
        throw new Error('reply files are available only in a direct-message turn');
      }
      turn = this.currentJob;
    } else if (this._backgroundTurn) {
      turn = this._backgroundTurn;
    } else {
      throw new Error('reply files need an active reply turn');
    }
    if (!interjectionPolicy.replyFilesAllowed(turn.opts)) throw new Error('reply files are available only in a direct-message turn');
    const existing = turn._replyAttachments || [];
    const saved = new DmAttachments(this.cfg.workDir, this.name).saveWorkspaceFiles(paths, existing);
    turn._replyAttachments = [...existing, ...saved.records];
    return saved.records;
  }
  // ---------- queue ----------
  humanReviewHeld() { return !!this._humanReviewHold; }
  holdForHumanReview(details) {
    if (this._humanReviewHold) return false;
    this._humanReviewHold = { reason: 'cybersecurity', ...details };
    queueMicrotask(() => {
      if (this._humanReviewHold && !this._destroyed) this.stop();
    });
    return true;
  }

  releaseHumanReviewHold({ resume = false } = {}) {
    if (!this._humanReviewHold) return false;
    this._humanReviewHold = false;
    if (resume && this.queue.length) queueMicrotask(() => {
      if (this._humanReviewHold || !this.queue.length) return;
      this.start(); this._drainQueue();
    });
    return true;
  }

  /**
   * Queue a message. Resolves with { text, ... } or { text:'', skipped:'stale' }.
   * @param {object} opts { source, freshness, onStart, attachments } — freshness is checked
   * at dequeue; onStart receives the session that owns the job before the runner sees it.
   */
  send(message, opts = {}) {
    return new Promise((resolve, reject) => {
      if (this._destroyed || !this._sessionChangeLock.acceptsJob(opts)) {
        reject(new Error(this._destroyed ? 'agent runtime has been destroyed' : 'session change ended'));
        return;
      }
      const waitForRestart = !this.proc && this.state === 'error'
        && this._startFailure.waitForScheduledRetry(this);
      this.ensureLocalSession(); this._compactThreads?.refresh(); // 这次发出去可能带新开的线
      if (opts.source !== 'background'
          && opts.source !== 'group'
          && this.runner.persistent && !this.sessionId
          && this._pendingSessionTitle === undefined) {
        this._sessionLedger.setPendingTitle(opts.originalMessage ?? message, opts.messageRowId);
      } else if (opts.source !== 'background'
          && opts.source !== 'group'
          && this.runner.persistent && this._untitledNewSessionId === this.sessionId) {
        // A loaded or switched-to session may legitimately have no title. Only a session
        // first observed without any message may claim a later send as its first message.
        if (this._sessionLedger.setCurrentTitle(opts.originalMessage ?? message, { messageId: opts.messageRowId })) {
          this._saveSessionLater();
        }
      }
      const heldDuplicate = this._sessionChangeLock.held() && opts.caller === 'order:nudge' && this.queue.some(queued => queued.opts?.caller === 'order:nudge' && queued.message === message);
      if (heldDuplicate) { this._say('info', 'dropping duplicate held order nudge'); return resolve({ text: '', skipped: 'duplicate' }); }
      const job = { message, opts, resolve, reject, _chunks: [] };
      const humanRelease = this._humanReviewHold
        && opts.source === 'dm' && opts.caller === 'dm' && opts.resumeTrigger !== true;
      if (humanRelease) {
        this.releaseHumanReviewHold();
        interruptedTurn.enqueue(this.queue, job);
      } else if (opts.prepend) interruptedTurn.enqueue(this.queue, job);
      else if (!this._sessionChangeLock.enqueuePi(this.queue, job)) this.queue.push(job);
      this._onMessageTaken?.(opts);
      this._emitQueueUpdate();
      if (!this._login?.locked() && !this.currentJob && this.queue[0] === job
          && (!this.proc || this.state === 'starting')) this._emitActivity('waking_up', job);
      if (this._login?.locked()) return;
      if (!this.runner.persistent) return this._drainOneShot();
      if (!this.proc && this.state !== 'starting' && !waitForRestart
          && (!this._sessionChangeLock.active() || this._sessionChangeLock.nextJobIndex(this.queue) >= 0)) this.start();
      else if (this.state === 'idle') this._drain();
    });
  }

  _logTurnStart(job) {
    job._turnEndLogged = false;
    const source = job?.opts?.source || 'unknown';
    this.emit('log', { kind: 'turn-start', source, turnId: job?._turn?.id, message: `turn started (source ${source})` });
  }

  _logTurnEnd(job, outcome, detail = '', flags) {
    if (!job || !Number.isFinite(job._startedAt) || job._turnEndLogged) return;
    if (job === this._backgroundTurn && !job._turn) {
      this._say('info', `ignored Claude unseen background turn (${outcome}: ${detail})`);
      return;
    }
    job._turnEndLogged = true;
    const source = job.opts?.source || 'unknown';
    this.emit('log', {
      kind: 'turn-end', outcome, source, ...flags,
      durationMs: Date.now() - job._startedAt,
      message: typeof detail === 'string' ? detail : String(detail),
    });
  }

  _takeFreshJob() {
    // A loop, not recursion: N stale items would otherwise be N stack frames, and JS
    // makes no promise about tail calls.
    while (this.queue.length) {
      const index = this._sessionChangeLock.nextJobIndex(this.queue); if (index < 0) return null;
      const [job] = this.queue.splice(index, 1);
      if (!this._sessionChangeLock.acceptsJob(job.opts)) { job.reject(new Error('session change ended')); continue; }
      let verdict = null;
      if (!job._restartReplay?.replayed && typeof job.opts.freshness === 'function') {
        try { verdict = job.opts.freshness(); }
        catch (e) {
          this._say('error', `freshness check threw, delivering anyway: ${e.message}`); verdict = null;
        }
      }
      if (verdict && verdict.skip) {
        this._say('info', `dropping stale message: ${verdict.reason || 'stale'}`);
        job.resolve({ text: '', skipped: 'stale', reason: verdict.reason || 'stale' });
        continue;
      }
      return job; }
    return null;
  }
  _drain() {
    if (this._humanReviewHold || this._loginRecoveryPending || this._login?.locked()
        || this._sessionChangeLock.holdsQueue(this.queue)
        || this.currentJob || this._backgroundTurn
        || this._claudeFollowupsPending.length
        || this._interjections.some(ticket => ticket.awaitingClaudeTurn)
        || !this.queue.length) return;
    if (!this.proc || this.state === 'starting') return;

    const job = this._takeFreshJob();
    if (!job) { this._emitQueueUpdate(); return; }

    job._startedAt = Date.now();
    job.localSessionId = this.runner.persistent ? this.localSessionId : null;
    this.currentJob = job;
    this._beginTurnRecord(job);
    this._logTurnStart(job);
    this._setState('busy');
    this._lastActivityAt = job._startedAt;
    this._emitQueueUpdate();

    if (!job._restartReplay?.replayed && typeof job.opts.onStart === 'function') {
      try { job.opts.onStart(job.localSessionId, job._turn.id, job._turn.startedAt); }
      catch (error) {
        this.currentJob = null;
        this._attachTurnError(error, job);
        this._logTurnEnd(job, 'failed', error.message);
        job.reject(error);
        this._setState('idle');
        this._drain();
        return;
      }
    }

    this.turnWatchdogs.start(job);

    try {
      this._writeTurn(job);
      this._emitActivity('waiting_model', job);
      if (!job._restartReplay?.replayed && !job.opts.verbatim
          && !(typeof job.opts.source === 'string' && job.opts.source.startsWith('meeting:'))) {
        const snapshot = this.todoState.markReminded(job.localSessionId);
        if (snapshot) {
          this._saveSessionLater();
          this._emitTodo(snapshot, true);
        }
      }
    } catch (e) {
      this.turnWatchdogs.clear();
      this.currentJob = null;
      this._attachTurnError(e, job);
      this._logTurnEnd(job, 'failed', e.message);
      job.reject(e);
      this._setState('error');
      this._scheduleRestart();
    }
  }

  _thinkingSignal(signal) {
    if (signal.phase === 'start') this._recordActivity('thinking');
    else if (signal.phase === 'end') this._recordActivity('waiting_model');
    const { activity: _activity, type: _type, ...thinking } = signal;
    const event = turnRecord.recordThinking(this._activeTurn(), thinking, this.cfg.effort || '');
    this.emit('thinking', {
      agent: this.name, ...event, ...this._conversationVisibility(),
    });
  }

  _toolSignal(signal) {
    if (signal.phase === 'end') this.turnWatchdogs.resetHard();
    if (signal.phase === 'start') {
      const key = signal.id !== undefined && signal.id !== null ? signal.id : signal.name;
      this._activeTools.set(key, typeof signal.name === 'string' ? signal.name : null);
      this._recordActivity('tool', typeof signal.name === 'string' ? { tool: signal.name } : null);
    } else if (signal.phase === 'end') {
      const key = signal.id !== undefined && signal.id !== null ? signal.id : signal.name;
      if (!this._activeTools.delete(key) && typeof signal.name === 'string') {
        for (const [held, heldName] of this._activeTools) {
          if (heldName === signal.name) { this._activeTools.delete(held); break; }
        }
      }
      // One tool ending does not end them all: settle from what is still running.
      this._settleActivity();
    }
    const { activity: _activity, type: _type, ...tool } = signal;
    this._recordTool(this._activeTurn(), tool);
    const visibility = this._turnVisibility();
    this.emit('tool', { agent: this.name, ...tool, ...visibility });
  }

  _writeTurn(job) {
    interruptedTurn.write(this, job);
  }

  _drainQueue() {
    if (this.runner.persistent) this._drain();
    else this._drainOneShot();
  }

  _drainOneShot() {
    if (this.currentJob || !this.queue.length || this._homeFiles?.blocked()) return;
    const job = this._takeFreshJob();
    if (!job) return;

    job._startedAt = Date.now();
    job.localSessionId = null;
    this.currentJob = job;
    this._beginTurnRecord(job);
    this._logTurnStart(job);
    this._setState('busy');
    this._lastActivityAt = job._startedAt;

    const fail = (error, countMessage) => {
      if (this.currentJob !== job) return;
      this.currentJob = null;
      if (countMessage) {
        this.stats.messages++;
        this.stats.lastActiveAt = new Date().toISOString();
      }
      this._attachTurnError(error, job);
      this._logTurnEnd(job, 'failed', error.message);
      job.reject(error);
      this._setState('idle');
      this._drainOneShot();
    };
    if (typeof job.opts.onStart === 'function') {
      try { job.opts.onStart(null, job._turn.id); }
      catch (error) {
        fail(error, false);
        return;
      }
    }

    try {
      this.runner.runTurn({
        spawn: this._spawn,
        message: job.message, onPromptWritten: job.opts.onPromptWritten,
        onSignal: (signal) => {
          if (this.currentJob === job) this._handleSignal(signal);
        },
        onFailure: fail,
        onWriteError: (error) => {
          if (this.currentJob !== job) return;
          this._attachTurnError(error, job);
          this._logTurnEnd(job, 'failed', error.message);
          job.reject(error);
          this.currentJob = null;
        },
      });
      this._emitActivity('waiting_model', job);
    } catch (error) {
      fail(error, false);
    }
  }

  status() {
    return runtimeStatus.call(this);
  }

  remove() {
    const rollback = this._sessionLedger.removeRecovery();
    try { this.backgroundLedger.removeRecovery(); }
    catch (error) { rollback(error); throw error; }
    return this.destroy();
  }

  /** Public teardown used by tests and shutdown. Never leaves a timer behind. */
  destroy() {
    this._beginDestroy();
    return this._finishDestroy(this.stop());
  }

  destroyStopped() {
    this._beginDestroy();
    try { this._sessionChangeLock.releaseWashStop({ destructive: true }); } catch (error) { this._say('warn', `wash-stop cleanup failed: ${error.message}`); }
    return this._finishDestroy(true);
  }

  _beginDestroy() {
    this._destroyed = true;
    this._login?.close();
    this._activeShell?.destroy();
    this._activeShell = null;
    this._pendingShellResults = [];
    this._sessionRotate.cancel();
  }

  _finishDestroy(saved) {
    this.removeAllListeners();
    return this._sessionLedger.flush().then(flushed => saved && flushed);
  }

  _cleanupBackground(outcome = 'process-lost', detail = 'background process cleaned up') {
    // Visible background turns keep their matching ending before cleanup. An
    // unseen turn only records why it was discarded. The ending's attribution is
    // the caller's — a requested restart says restarted, everything else stays
    // the process-lost error it always was.
    if (this._backgroundTurn) this._logTurnEnd(this._backgroundTurn, outcome, detail);
    this._clearClaudeFollowupWaitTimer();
    this._claudeFollowupsPending = [];
    this.backgroundLedger.stop(this);
    this._backgroundTurn = null;
    if (typeof this.runner.cleanupBackground !== 'function') return;
    const count = this.runner.cleanupBackground(message => this.emit('log', { kind: 'log', message }));
    if (count) this.emit('log', { kind: 'log', message: `cleaned ${count} background process group(s)` });
  }
  _loginChanged(needed) {
    this.emit('state', { agent: this.name, state: this.state });
    if (needed || this._destroyed) return;
    if (!this.proc && this.runner.persistent && this.queue.length) {
      this.start();
    } else {
      this._drainQueue();
    }
  }

  _requeueLoginJob(job, exitGeneration = null) {
    const retry = this._login.retry(job);
    if (Number.isFinite(exitGeneration)) retry._loginExitGeneration = exitGeneration;
    this.queue.unshift(retry);
  }
}

module.exports = { AgentRuntime, unspawnedStatus };
