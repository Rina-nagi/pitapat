function saveSession(runtime, method) {
  try {
    return runtime._sessionLedger.save({
      todoSessions: runtime.todoState.serialize(), commands: runtime.commands,
    }, method);
  } catch (error) {
    runtime._say('error', `session save failed: ${error.message}`);
    if (method === 'writeForArchive') throw error;
    return false;
  }
}

function saveSessionForArchive(runtime) {
  try {
    return { ok: true, saved: saveSession(runtime, 'writeForArchive') };
  } catch (error) {
    return { ok: false, code: 'session_save_failed', systemCode: error.code };
  }
}

function sessionShutdownFailure(logbook, error) {
  logbook.append({ level: 'error', kind: 'server', text: `shutdown failed: ${error.message}` });
  return 1;
}

function destroySessions(runtimes) {
  return runtimes.map(([id, runtime]) => {
    const saved = runtime.destroy();
    const code = sessionSaveFailure(runtime);
    return Promise.resolve(saved).then(ok => ok ||
      new Error(`${id} (${code || sessionSaveFailure(runtime) || 'SESSION_SAVE_FAILED'})`));
  });
}

function requireSessionSaves(results) {
  const failed = results.filter(result => result instanceof Error).map(error => error.message);
  if (failed.length) throw new Error(`session save failed: ${failed.join(', ')}`);
}

function sessionSaveFailure(runtime) {
  return runtime._sessionLedger.file.saveFailure()?.code || null;
}

function prepareSessionForRunnerChange(runtime, nextRunner) {
  runtime._cancelApprovals();
  runtime._clearApprovalMemory();
  if (!runtime.runner.persistent || nextRunner === runtime.cfg.runner
      || !runtime.sessionId) return true;
  if (!runtime._sessionLedger.prepareRunnerChange(() => runtime._saveSession())) return false;
  runtime.emit('session', { agent: runtime.name, sessionId: null, reason: 'runner-change' });
  runtime._emitTodo();
  runtime._emitBackgroundSnapshot();
  return true;
}

function initializeSession(runtime) {
  runtime._loadSession();
  saveSession(runtime, 'rememberLoaded');
}

module.exports = { saveSession, saveSessionForArchive, destroySessions, requireSessionSaves, sessionShutdownFailure,
  prepareSessionForRunnerChange, initializeSession };
