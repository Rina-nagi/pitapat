'use strict';

const WASH_INTERRUPTED = 'wash_interrupted';

function autoWashEnding(manager, runtime, { id, error, reason, washFailure, progress, options }) {
  if (options.auto && (error.code === 'rate_limited' || reason === 'rate_limited')) {
    runtime.prepareWashRetry();
    progress({ type: 'wash', phase: 'skipped', reason: 'rate_limited' });
    return { status: 'skipped', washed: false, reason: 'rate_limited' };
  }
  if (washFailure) lockWashFailure(manager, runtime, id, washFailure, reason);
  if (!options.auto) return null;
  let locked = !!washFailure;
  if (!washFailure && !options.rotate) {
    if (interrupted(error, reason)) {
      runtime.prepareWashRetry();
      progress({ type: 'wash', phase: 'skipped', reason });
      return { status: 'skipped', washed: false, reason };
    }
    if (runtime.status?.().rotateQueued === true) {
      progress({ type: 'wash', phase: 'skipped', reason });
      return { status: 'skipped', washed: false, reason };
    }
    const incident = washIncident(manager, runtime, id, error, reason);
    if (runtime.markWashFailure(incident)) {
      lockWashFailure(manager, runtime, id, incident, reason);
      locked = true;
    } else {
      manager._say?.('warn', `wash failure could not be recorded: ${reason}`, { agent: id });
    }
  }
  progress({ type: 'wash', phase: 'skipped', reason, ...(locked ? { locked: true } : {}) });
  return { status: 'skipped', washed: false, reason };
}

function lockWashFailure(manager, runtime, id, incident, reason) {
  runtime.failWashFallback(reason);
  manager.emit('wash-failure:outcome', { agent: id, phase: 'failed', incident, reason });
}

function interrupted(error, reason) {
  return reason === WASH_INTERRUPTED || error.interrupted === 'restarted';
}

function washIncident(manager, runtime, id, error, reason) {
  const cfg = manager.get(id);
  const status = runtime.status();
  const by = cfg?.autoWash?.by === 'compactions' ? 'compactions' : 'tokens';
  const current = by === 'compactions' ? status.compactions : status.context?.tokens;
  return { reason, detail: typeof error.washDetail === 'string' ? error.washDetail : null,
    at: new Date().toISOString(),
    current: Number.isFinite(current) ? current : null,
    limit: Number.isFinite(cfg?.autoWash?.limit) ? cfg.autoWash.limit : null, by };
}

function washFailureReason(runtime, error) {
  if (error.code === 'rate_limited'
      || error.washReason === 'timeout' && runtime.runner?.waitingForRateLimit) return 'rate_limited';
  return error.washReason || 'wash_failed';
}

module.exports = { autoWashEnding, WASH_INTERRUPTED, washFailureReason };