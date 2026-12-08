'use strict';

const { performance } = require('node:perf_hooks');
const stopWindowsProcess = require('./stop-windows-process');

class RetractRuntime {
  constructor(runtime) {
    this.runtime = runtime;
    this.token = null;
    this.turnId = null;
    this.windowsCleanup = null;
  }

  stopWindowsProcess(...args) {
    const stopped = stopWindowsProcess(...args);
    if (stopped) {
      const cleanup = stopWindowsProcess.cleanupFor(args[0]);
      this.windowsCleanup = this.windowsCleanup
        ? Promise.all([this.windowsCleanup, cleanup]).then(results => results.every(Boolean)) : cleanup;
    }
    return stopped;
  }

  processStarted() { this.windowsCleanup = null; }

  blocked() {
    const rt = this.runtime;
    if (rt._activeShell) return 'shell_busy';
    if (rt.backgroundTaskCount() || rt._backgroundWake.active() || rt._backgroundTurn
        || rt._claudeFollowupsPending.length || rt._interjections.some(ticket => ticket.awaitingClaudeTurn)) return 'background_busy';
    if (rt._compacting) return 'compaction_busy';
    if (rt._sessionChangeLock.active() || rt._login?.locked()
        || rt.state === 'starting' || (rt.state === 'busy' && !rt.currentJob)) return 'session_busy';
    return false;
  }

  begin() {
    const rt = this.runtime;
    if (this.blocked()) return null;
    this.token = rt._sessionChangeLock.begin(rt.localSessionId, rt.sessionId);
    this.turnId = rt.currentJob?._turn?.id || null;
    return this.token;
  }

  active() { return !!this.token; }
  queuedMessageIds() { return this.runtime.queue.map(job => job.opts.messageRowId).filter(Number.isSafeInteger); }
  removeQueued(messageIds, shellIds) {
    const rt = this.runtime;
    const removedShells = new Set(shellIds);
    rt._pendingShellResults = rt._pendingShellResults.filter(result => !removedShells.has(result.id));
    const removed = new Set(messageIds);
    const kept = [];
    for (const job of rt.queue) {
      if (removed.has(job.opts.messageRowId)) job.resolve({ text: '', retracted: true });
      else kept.push(job);
    }
    if (kept.length !== rt.queue.length) { rt.queue = kept; rt._emitQueueUpdate(); }
  }
  suppresses(turnId) { return !!turnId && turnId === this.turnId && this.active(); }

  prepareEmptyClaude() {
    const ledger = this.runtime._sessionLedger;
    const snapshot = ledger.prepareEmptyClaude();
    if (!this.runtime._saveSession()) {
      ledger.restoreEmptyClaude(snapshot);
      throw new Error('session ledger save failed');
    }
    return snapshot;
  }

  restoreEmptyClaude(snapshot) {
    if (!snapshot) return;
    this.runtime._sessionLedger.restoreEmptyClaude(snapshot);
    if (!this.runtime._saveSession()) throw new Error('session ledger restore failed');
  }

  clearTitle(messageIds) {
    const rt = this.runtime;
    const ledger = rt._sessionLedger;
    const snapshot = ledger.snapshotTitle();
    if (!ledger.clearRetractedTitle(messageIds)) return null;
    if (!rt._saveSession()) {
      ledger.restoreTitle(snapshot);
      throw new Error('session title save failed');
    }
    return snapshot;
  }

  restoreTitle(snapshot) {
    if (!snapshot) return;
    const rt = this.runtime;
    rt._sessionLedger.restoreTitle(snapshot);
    if (!rt._saveSession()) throw new Error('session title restore failed');
  }

  shellBriefing(job) {
    if (!job || job.opts?.verbatim || !['dm', 'dm:telegram'].includes(job.opts?.caller)) return null;
    const rt = this.runtime;
    const current = rt.localSessionId;
    const matching = [];
    for (const result of rt._pendingShellResults) {
      if (result.localSessionId === current) matching.push(result);
    }
    // Results from an old window can no longer be shown in this session. They are
    // intentionally discarded at the next ordinary direct message boundary, but only
    // after the runner accepts the message. A failed write must leave the queue intact.
    job._shellResultsToConsume = [...rt._pendingShellResults];
    if (!matching.length) return null;
    return matching.map(result => result.formatted).join('\n\n');
  }

  consumeShellBriefing(job) {
    const consumed = job?._shellResultsToConsume;
    if (!consumed?.length) return;
    const rt = this.runtime;
    rt._pendingShellResults = rt._pendingShellResults.filter(
      result => !consumed.includes(result),
    );
    job._shellResultsToConsume = null;
  }

  async stop(token) {
    const rt = this.runtime;
    if (!token || token !== this.token) throw new Error('session change ended');
    const proc = rt.proc || rt._dyingProc;
    const timing = { exitMs: null, pipeCloseMs: null };
    if (!proc && !this.windowsCleanup) return timing;
    const started = performance.now();
    const onExit = () => { timing.exitMs = performance.now() - started; };
    if (proc?.exitCode != null || proc?.signalCode != null) timing.exitMs = 0;
    else proc?.once('exit', onExit);
    let timer, onClose;
    const closed = proc ? new Promise(resolve => {
      onClose = () => {
        timing.pipeCloseMs = timing.exitMs === null ? null : performance.now() - started - timing.exitMs;
        resolve();
      };
      proc.once('close', onClose);
    }) : Promise.resolve();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('旧进程树没退干净'), { code: 'retract_stop_timeout' })), 10000);
    });
    try {
      if (proc && rt.proc === proc) {
        rt._dyingProc = proc;
        proc.once('close', () => {
          if (rt._dyingProc !== proc) return;
          rt._dyingProc = null;
          if (rt._restartPending && !rt._destroyed) { rt._restartPending = false; rt.start(); }
        });
        rt.stop();
      }
      const cleanup = this.windowsCleanup || (proc && stopWindowsProcess.cleanupFor(proc));
      const both = process.platform === 'win32' && (Number.isSafeInteger(proc?.pid) || cleanup)
        ? Promise.all([closed, cleanup || Promise.resolve(false)]).then(([, clean]) => {
          if (!clean) throw Object.assign(new Error('旧进程树没退干净'), {
            code: proc ? 'retract_stop_failed' : 'retract_previous_stop_failed',
          });
        }) : closed;
      await Promise.race([both, timeout]);
      return timing;
    } catch (error) {
      error.retractTiming = timing;
      throw error;
    } finally {
      clearTimeout(timer);
      if (proc) { proc.removeListener('close', onClose); proc.removeListener('exit', onExit); }
    }
  }

  end(token) {
    if (!token || token !== this.token) return false;
    this.token = null;
    this.turnId = null;
    return this.runtime.endSessionChange(token);
  }
}

module.exports = RetractRuntime;
