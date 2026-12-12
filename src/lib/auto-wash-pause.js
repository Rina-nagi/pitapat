'use strict';

const { pauseHandoffPrewrite } = require('./handoff-prewrites');
const { WASH_INTERRUPTED } = require('./wash-auto-ending');

const stopped = new WeakMap();

function autoWashBlocked(runtime) {
  if (stopped.has(runtime)) return 'manually_stopped';
  if (runtime.runner?.cooldown?.remaining() > 0) return 'rate_limited';
  return null;
}

function externalTurnStarted(runtime) {
  const hold = stopped.get(runtime);
  if (hold && !runtime.sessionChangeActive) hold.nextTurn = true;
}

function watchAutoWashPause(manager, id, runtime) {
  runtime.on('abort', event => {
    if (event.origin !== 'human') return;
    stopped.set(runtime, { nextTurn: false });
    try {
      runtime.releaseWashStop();
    } catch (error) {
      manager._say?.('warn', `stopped window queue release failed: ${error.code || error.name}`, { agent: id });
    }
    try {
      pauseHandoffPrewrite(manager._handoffPrewrites.get(id));
    } catch (error) {
      manager._say?.('warn', `stopped window handoff cleanup failed: ${error.code || error.name}`, { agent: id });
    }
    manager._scheduleAutoWash(id, runtime);
  });
  runtime.on('log', event => {
    const hold = stopped.get(runtime);
    if (!hold) return;
    if (event.kind !== 'turn-end' || !hold.nextTurn) return;
    stopped.delete(runtime);
    manager._scheduleAutoWash(id, runtime);
  });
  const cooldown = runtime.runner?.cooldown;
  if (!cooldown) return;
  const changed = () => manager._scheduleAutoWash(id, runtime);
  let listening = false;
  const listen = () => {
    const active = runtime.state !== 'stopped';
    if (active === listening) return;
    listening = active;
    if (active) cooldown.on('change', changed);
    else cooldown.off('change', changed);
  };
  runtime.on('state', listen);
  listen();
}

function checkAutoWash(runtime, options) {
  if (!options.auto) return;
  const reason = autoWashBlocked(runtime);
  if (!reason) return;
  const error = new Error(reason);
  error.washReason = reason === 'manually_stopped' ? WASH_INTERRUPTED : reason;
  throw error;
}

module.exports = { autoWashBlocked, watchAutoWashPause, checkAutoWash, externalTurnStarted };
