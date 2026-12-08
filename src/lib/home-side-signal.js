const { reasonFor } = require('./side-failure-text');

function resumeTicket(kind, windowId, read) {
  let finish, settled = false;
  const completion = new Promise(resolve => { finish = resolve; });
  const current = queued => {
    const value = settled ? null : read(queued);
    return value && value.now < value.expiresAt ? value : null;
  };
  const resolve = result => {
    if (settled) return false;
    settled = true;
    finish(result);
    return true;
  };
  const signal = {
    kind, windowId, queued: false,
    keep: () => current(signal.queued) !== null,
    discard: () => resolve({ expired: true }),
  };
  const enqueue = (id, failure) => {
    const selection = current(true);
    if (!selection) return signal.discard();
    return resolve({ id, failure, selection });
  };
  return { signal, enqueue, completion };
}

function resumeReasonFor(failure) {
  const code = failure.code || failure.error?.code;
  if (code === 'network' || code === 'disconnected') return `家里断线（${code}）`;
  if (code === 'side_limit') return '副窗座位已满';
  return reasonFor(failure);
}

function createHomeSideSignals({ manager, routeSide }) {
  const queued = new Set();

  async function prepare(windowId, text, { kind, read }) {
    const window = manager.get(windowId);
    if (!window?.side?.collected) return { id: window?.id || null, text };
    const { signal, enqueue, completion } = resumeTicket(kind, windowId, read);
    try {
      const route = await routeSide(window.side.parent || null, window.id, enqueue, { signal });
      if (route?.queued) queued.add(signal);
      const result = route?.queued ? await completion : route;
      if (result?.failure) {
        const resumeReason = resumeReasonFor(result.failure);
        throw Object.assign(new Error(resumeReason), { resumeReason, code: result.failure.code });
      }
      const { id, selection, expired } = result || {};
      return { id: id || null, text: selection?.text ?? text,
        ...(selection ? { selection } : {}), ...(expired ? { expired: true } : {}) };
    } finally {
      signal.discard();
      queued.delete(signal);
    }
  }

  function hasQueued(windowId, kind) {
    return [...queued].some(signal => signal.windowId === windowId && signal.kind === kind && signal.keep());
  }

  function prune() {
    for (const signal of queued) if (!signal.keep()) signal.discard();
  }

  function destroy() {
    for (const signal of queued) signal.discard();
  }

  return { prepare, hasQueued, prune, destroy };
}

module.exports = { createHomeSideSignals };
