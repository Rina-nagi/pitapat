const backgroundOutcome = require('./background-outcome');
const { readBackgroundOutputTail } = require('./background-output');

function publicEntry(entry) {
  return { taskId: entry.id, runId: entry.runId, kind: entry.kind, subagentType: entry.subagentType,
    name: entry.name || null, description: entry.description || null, status: entry.status,
    startedAt: entry.startedAt, lastActivity: entry.lastActivity, observedTimes: [...entry.observedTimes] };
}

class BackgroundLedger {
  constructor({ now = () => new Date(), recovery } = {}) {
    this.now = now;
    this.recovery = recovery;
    this.sessions = new Map();
    this.lastSnapshotAt = 0;
    this.snapshotTimer = null;
  }

  _session(sessionId) {
    if (!this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, { entries: new Map(), active: new Set(), warnedUnknown: new Set(), updatedAt: null });
    }
    return this.sessions.get(sessionId);
  }

  get(sessionId) {
    const session = this.sessions.get(sessionId);
    return {
      sessionId: sessionId || null,
      updatedAt: session?.updatedAt || null,
      tasks: session ? [...session.active].map(id => publicEntry(session.entries.get(id))) : [],
    };
  }

  getEntry(sessionId, id) {
    const entry = this.sessions.get(sessionId)?.entries.get(id);
    return entry ? { ...entry } : null;
  }

  activeCount(sessionId) {
    return this.sessions.get(sessionId)?.active.size || 0;
  }

  update(sessionId, signal, turnId = null, readTail = null) {
    const session = this._session(sessionId);
    const now = this.now().toISOString();
    const events = [];
    const warnings = [];
    const make = (id, data = {}) => ({
      id, runId: data.runId || null,
      kind: data.taskType === 'local_bash' ? 'bash' : data.taskType === 'pi' ? 'pi' : 'agent',
      subagentType: data.subagentType || null, description: data.description || '',
      startedAt: data.startedAt || now, lastActivity: null, status: 'running',
      endedAt: null, durationMs: null, summary: null, outputFile: data.outputFile || null, usage: null, turnId,
      observedTimes: data.startedAt ? [] : ['startedAt'],
    });
    if (signal.type === 'background:snapshot') {
      const active = new Set();
      for (const task of signal.tasks) {
        if (!task.taskId || active.has(task.taskId)) continue;
        active.add(task.taskId);
        let entry = session.entries.get(task.taskId);
        if (!entry || (task.runId && entry.runId !== task.runId)) {
          entry = make(task.taskId, task);
          session.entries.set(task.taskId, entry);
        } else if (entry.status === 'unknown') {
          entry.status = 'running';
          warnings.push({ id: task.taskId, reason: 'reappeared after disappearing' });
        }
      }
      for (const id of session.active) {
        if (active.has(id)) continue;
        const entry = session.entries.get(id);
        if (entry && !entry.finished && entry.status !== 'unknown') {
          entry.status = 'unknown';
          warnings.push({ id, reason: 'disappeared without a completion' });
        }
      }
      session.active = active;
    } else if (signal.type === 'background:started' && signal.taskType === 'pi') {
      if (session.entries.has(signal.taskId)) return { events, warnings, changed: false };
      const entry = make(signal.taskId, signal);
      session.entries.set(entry.id, entry);
      session.active.add(entry.id);
      events.push({ action: 'started', ...entry });
    } else {
      const entry = session.entries.get(signal.taskId);
      if (!entry) {
        if (['background:started', 'background:progress', 'background:updated', 'background:notification', 'background:finished'].includes(signal.type)
            && !session.warnedUnknown.has(signal.taskId)) {
          session.warnedUnknown.add(signal.taskId);
          warnings.push({ id: signal.taskId, reason: `unknown task for ${signal.type}` });
        }
        return { events, warnings, changed: false };
      }
      if (signal.runId && entry.runId && signal.runId !== entry.runId) return { events, warnings, changed: false };
      if (signal.type === 'background:started') {
        Object.assign(entry, { toolUseId: signal.toolUseId, description: signal.description || entry.description,
          subagentType: signal.subagentType || entry.subagentType, outputFile: signal.outputFile || entry.outputFile });
        if (!entry.started) {
          entry.started = true;
          events.push({ action: 'started', ...entry });
        }
      } else if (signal.type === 'background:progress') {
        if (entry.finished) return { events, warnings, changed: false };
        if (entry.kind === 'agent') { entry.lastActivity = signal.description || entry.lastActivity; entry.progressed = true; }
        entry.usage = signal.usage || entry.usage;
      } else if (signal.type === 'background:output-candidate') {
        if (entry.kind !== 'bash' || entry.finished || !entry.toolUseId || entry.toolUseId !== signal.toolUseId) {
          return { events, warnings, changed: false };
        }
        entry.outputFile = signal.outputFile;
      } else if (signal.type === 'background:updated') {
        if (signal.status) entry.status = signal.status === 'canceled' ? 'cancelled' : signal.status;
        entry.endedAt = signal.endTime ? new Date(signal.endTime).toISOString() : entry.endedAt;
      } else if (signal.type === 'background:notification' || signal.type === 'background:finished') {
        if (!entry.finished) {
          entry.finished = true;
          entry.status = signal.status === 'canceled' ? 'cancelled' : signal.status || 'completed';
          const forcedStop = signal.type === 'background:finished' && signal.status === 'stopped' && !signal.endedAt;
          const observedEnd = forcedStop || (!signal.endedAt && !entry.endedAt);
          entry.endedAt = forcedStop ? now : signal.endedAt || entry.endedAt || now;
          if (observedEnd) entry.observedTimes.push('endedAt');
          entry.summary = signal.summary || null;
          entry.outputFile = signal.outputFile || entry.outputFile;
          entry.usage = signal.usage || entry.usage;
          Object.assign(entry, this._ending(entry, signal, readTail));
          entry.durationMs = signal.usage?.durationMs ?? (entry.endedAt && entry.startedAt
            ? Math.max(0, Date.parse(entry.endedAt) - Date.parse(entry.startedAt)) : null);
          if (signal.usage?.durationMs == null && entry.durationMs != null && entry.observedTimes.length) entry.observedTimes.push('durationMs');
          if (entry.kind === 'pi') session.active.delete(entry.id);
          events.push({ action: 'finished', ...entry, turnId });
        } else {
          Object.assign(entry, { summary: signal.summary || entry.summary,
            outputFile: signal.outputFile || entry.outputFile });
          entry.usage = signal.usage || entry.usage;
        }
      } else return { events, warnings, changed: false };
    }
    session.updatedAt = now;
    return { events, warnings, changed: true };
  }

  _ending(entry, signal, readTail) {
    const shape = { kind: entry.kind, status: entry.status, summary: entry.summary, exitCode: signal.exitCode };
    const end = backgroundOutcome(shape);
    if (end.outcome !== 'exit_error' || !Number.isInteger(end.exitCode) || end.exitCode === 0) return end;
    return backgroundOutcome(shape, typeof readTail === 'function' ? readTail(entry.id) : null);
  }

  emitSnapshot(runtime) {
    const emit = () => {
      this.snapshotTimer = null;
      this.lastSnapshotAt = Date.now();
      runtime.emit('background-task', { agent: runtime.name, action: 'snapshot', ...this.get(runtime.localSessionId) });
    };
    const wait = 1000 - (Date.now() - this.lastSnapshotAt);
    if (wait <= 0) { if (this.snapshotTimer) clearTimeout(this.snapshotTimer); emit(); }
    else if (!this.snapshotTimer) {
      this.snapshotTimer = setTimeout(emit, wait);
      this.snapshotTimer.unref?.();
    }
  }

  handle(runtime, signal) {
    if (signal.type === 'background:replay') {
      if (runtime.currentJob || runtime._backgroundTurn) {
        const index = runtime._claudeFollowupsPending.indexOf(signal.runId);
        if (index !== -1) runtime._claudeFollowupsPending.splice(index, 1);
      }
      return;
    }
    runtime._ensureSessionState();
    const sessionId = runtime.localSessionId;
    const before = JSON.stringify(this.get(sessionId).tasks);
    const turn = runtime._activeTurn();
    const result = this.update(sessionId, signal, turn?._turn?.id || null, id => readBackgroundOutputTail(runtime, id));
    for (const { id, reason } of result.warnings) runtime._say('warn', `background task ${id} ${reason}`);
    if (!result.changed) return;
    this.recovery?.record(sessionId, this.sessions.get(sessionId), signal);
    for (const { id, action, ...entry } of result.events) {
      if (action === 'finished') runtime.turnWatchdogs.resetHard();
      runtime.emit('background-task', { agent: runtime.name, action, sessionId, taskId: id, runId: entry.runId,
        kind: entry.kind, subagentType: entry.subagentType, name: entry.name || null,
        description: entry.description || null, status: entry.status, startedAt: entry.startedAt,
        endedAt: entry.endedAt, durationMs: entry.durationMs, summary: entry.summary,
        outcome: entry.outcome ?? null, exitCode: entry.exitCode ?? null, failedTests: entry.failedTests ?? null,
        observedTimes: [...entry.observedTimes], ...(entry.turnId ? { turnId: entry.turnId } : {}),
        ...(action === 'finished' ? { backgroundPlacement: !turn?._turn ? 'standalone'
          : turn === runtime._backgroundTurn && turn.opts.source === 'background' && !turn._turnTextSerial ? 'opener' : 'turn' } : {}),
        ts: this.now().toISOString() });
    }
    if (signal.type === 'background:notification' && result.events.length) {
      runtime._claudeFollowupsPending.push(signal.runId || null);
      runtime._armClaudeFollowupWait();
    }
    if (signal.type === 'background:finished') {
      runtime._backgroundWake.finished({
        ...signal, outputFile: signal.outputFile || this.getEntry(sessionId, signal.taskId)?.outputFile || null,
      });
    }
    if (before !== JSON.stringify(this.get(sessionId).tasks)) this.emitSnapshot(runtime);
    if (runtime._idleTimer) { clearTimeout(runtime._idleTimer); runtime._idleTimer = null; }
    if (!this.activeCount(sessionId) && !runtime._backgroundWakePending && !runtime._backgroundTurn
        && !runtime._claudeFollowupsPending.length && runtime.state === 'idle') runtime._setState('idle');
  }

  stop(runtime) {
    const session = this.sessions.get(runtime.localSessionId);
    if (!session) return;
    this.recovery?.stop(runtime.localSessionId, session);
    for (const id of [...session.active]) {
      const entry = session.entries.get(id);
      if (!entry.finished) this.handle(runtime, { type: 'background:finished', taskId: id, status: 'stopped', processGone: true });
    }
    session.active.clear();
    this.emitSnapshot(runtime);
  }

  removeRecovery() { this.recovery?.remove(); }

  clear(sessionId) {
    this.sessions.delete(sessionId);
  }
}

module.exports = BackgroundLedger;
