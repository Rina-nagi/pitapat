const { setTimeout: delay } = require('node:timers/promises');

async function untilAbort(value, signal) {
  let abort;
  try {
    return await Promise.race([value, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function verifyRemoteInstall(target, connection, version, signal, windowMs = 60_000) {
  const deadline = Date.now() + windowMs;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(windowMs)]);
  try {
    while (Date.now() < deadline) {
      stop.throwIfAborted();
      await untilAbort(connection.retry(), stop);
      const state = connection.device();
      const left = deadline - Date.now();
      if (left <= 0) break;
      if (state.state === 'ready' && state.version === version && await untilAbort(target.pidMatches(left), stop)) return true;
      await delay(Math.min(1000, left), undefined, { signal: stop });
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!stop.aborted) throw error;
  }
  return false;
}

module.exports = verifyRemoteInstall;
