function registerSession(runtime, sessionId) {
  const firstJob = [runtime.currentJob, ...runtime.queue]
    .find(job => job && job.opts.source !== 'background' && job.opts.source !== 'group');
  const firstMessage = firstJob?.message;
  const registered = runtime._sessionLedger.registerCliSession(sessionId, {
    firstMessage,
    hasFirstMessage: runtime._pendingSessionTitle !== undefined || typeof firstMessage === 'string',
  });
  if (!registered.started) {
    if (registered.changed) runtime._saveSessionLater();
    return;
  }
  if (registered.numbered) {
    runtime._saveSession();
    runtime.emit('session', {
      agent: runtime.name,
      sessionId: runtime.sessionId,
      localSessionId: runtime.localSessionId,
      reason: 'new',
    });
  } else {
    runtime._emitSessionSegment('new');
  }
  runtime._emitTodo();
  runtime._emitBackgroundSnapshot();
}

module.exports = { registerSession };
