const createRunner = require('./runners');
const { failureForRuntime } = require('./model-failure');

function runtimeStatus() {
  const rotation = this._sessionRotate.status();
  const turn = this._activeTurn();
  const account = createRunner.quotaProfileFor(this.cfg, this.runner.billing).account;
  return {
    id: this.name,
    transport: 'local',
    runner: this.cfg.runner,
    ...(this.quotaStore ? { quota: this.quotaStore.forWindow(createRunner.quotaProfileFor(this.cfg, this.runner.billing)) } : {}),
    ...(account ? { claudeAccount: account } : {}),
    state: this.state,
    humanReviewHold: this._humanReviewHold || null,
    modelFailure: failureForRuntime(this),
    queueLength: this.queue.length,
    processAlive: !!this.proc,
    login: this._login?.status() || null,
    activity: this._activityForStatus(),
    turn: turn && Number.isFinite(turn._startedAt) ? {
      startedAt: new Date(turn._startedAt).toISOString(),
      lastActivityAt: new Date(
        Number.isFinite(this._lastActivityAt) ? this._lastActivityAt : turn._startedAt,
      ).toISOString(),
    } : null,
    process: this.proc ? null : this._processGoneStatus(),
    shell: this._activeShell ? {
      id: this._activeShell.id,
      command: this._activeShell.command,
      startedAt: this._activeShell.startedAt,
    } : null,
    sessionId: this.sessionId,
    localSessionId: this.localSessionId,
    context: {
      tokens: this.contextTokens,
      limit: this.contextWindow ?? this.contextLimit,
      window: this.contextWindow,
      sessionBytes: this.sessionBytes,
    },
    sessionMessages: this.sessionMessages,
    compactions: this.compactions,
    speed: this._speed.speed(),
    lastRotate: rotation.lastRotate,
    rotationStatus: rotation.rotationStatus || null,
    rotationWaitMs: rotation.rotationWaitMs,
    rotateQueued: rotation.rotateQueued,
    washLocked: this.washLocked(),
    washFailure: this.washFailure(),
    backgroundTasksActive: this.backgroundTaskCount(),
    approvals: [...this.pendingApprovals.values()].map(approval => this._publicApproval(approval)),
    stats: this.stats,
  };
}

// The status detail of a local agent that has no runtime yet. The manager spreads
// this into its unspawned row, so a never-touched agent reads exactly like a runtime
// that has not started: no step, no turn, and the process reason a fresh runtime
// would give. Whether the runner keeps one process alive is the runner's own
// declaration (capabilitiesFor) — nobody else re-lists which runner is which.
function unspawnedStatus(cfg) {
  const account = createRunner.quotaProfileFor(cfg).account;
  return {
    humanReviewHold: null,
    modelFailure: null,
    activity: null,
    turn: null,
    ...(account ? { claudeAccount: account } : {}),
    process: createRunner.capabilitiesFor(cfg && cfg.runner).persistent
      ? { reason: 'never-started', at: null }
      : { reason: 'one-shot', at: null },
  };
}

const CALL_UNAVAILABLE = '这扇窗口还不能打电话';

function callAvailability(cfg) {
  return cfg?.transport === 'local' ? { canCall: true } : { canCall: false, callUnavailable: CALL_UNAVAILABLE };
}

module.exports = { runtimeStatus, unspawnedStatus, callAvailability };
