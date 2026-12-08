'use strict';

const path = require('path');
const os = require('os');
const { redactSecrets } = require('./start-failure');

function commandName(error) {
  const value = error && typeof error.path === 'string' ? error.path : '';
  return value ? path.basename(value) : '未知命令';
}

function failureReason(error, detail) {
  if (!error) return `进程在握手成功前退出（${detail}）`;
  if (error.code === 'ENOENT') return `找不到命令〈${commandName(error)}〉`;
  return `起进程报错（${error.code || error.name || '未知错误'}）`;
}

class AgentStartFailure {
  constructor(limit = 0) {
    this.limit = Number.isInteger(limit) && limit > 0 ? limit : 0;
    this.attempts = 0;
    this.reported = false;
    this.awaitingReady = false;
    this.stderrTail = [];
    this.stderrLine = '';
  }

  limited() { return this.limit > 0; }
  resetAttempts() { this.attempts = 0; this.awaitingReady = false; }
  started() {
    if (this.stderrLine.trim()) this.stderrTail = [...this.stderrTail, this.stderrLine].slice(-2);
    this.stderrLine = '';
    this.awaitingReady = true;
  }
  cancelStart() { this.awaitingReady = false; }
  ready() {
    this.attempts = 0; this.reported = false; this.awaitingReady = false;
    this.stderrTail = []; this.stderrLine = '';
  }

  recordStderr(original) {
    if (!this.awaitingReady && !this.attempts) return;
    const lines = (this.stderrLine + original).split(/\r\n|\n|\r/);
    this.stderrLine = lines.pop();
    this.stderrTail = [...this.stderrTail, ...lines.filter(line => line.trim())].slice(-2);
  }

  waitForScheduledRetry(runtime) {
    if (!this.limit || !this.attempts) return false;
    if (runtime._restartTimer) return true;
    runtime._restartCount = 0;
    this.resetAttempts();
    return false;
  }

  recordExit(runtime, error = null, detail = '进程退出') {
    const beforeReady = this.awaitingReady;
    const droppingSession = !!(runtime._restartCount >= 2 && runtime.sessionId);
    const restart = !runtime._login?.locked() && !runtime._stopping
      && (beforeReady || runtime.state !== 'stopped');
    this.awaitingReady = false;
    if (!restart || !beforeReady) return { stop: false, restart, droppingSession };
    const attempts = ++this.attempts;
    const reason = failureReason(error, detail);
    // The exit that drops the session hands the next process a clean start:
    // that attempt is the one that decides, so this exit neither reports nor stops.
    const dropping = attempts >= (this.limit || 3) && droppingSession;
    const stop = !dropping && this.limit > 0 && attempts >= this.limit;
    if (!dropping && !this.limit && attempts >= 3) this._report(runtime, reason, attempts, 'start-retrying');
    return { stop, restart: !stop, attempts, reason, droppingSession };
  }

  scheduleRestart(runtime, processExit = null) {
    if (runtime._restartTimer) return;
    runtime._restartCount++;
    const delay = Math.min(2000 * 2 ** (runtime._restartCount - 1), 30_000);
    const goneAt = runtime._processGone && runtime._processGone.reason === 'error'
      ? runtime._processGone.at
      : new Date().toISOString();
    runtime._processGone = {
      reason: 'error', at: goneAt,
      restartAttempt: runtime._restartCount,
      nextRestartAt: new Date(Date.now() + delay).toISOString(),
    };
    if (processExit && !processExit.announced) {
      runtime._emitFlow({
        kind: 'process-error',
        level: processExit.level || 'error',
        text: `process exited (${processExit.detail}) · restarting in ${delay / 1000}s (attempt ${runtime._restartCount})`,
      }, processExit.visibility);
    }
    if (!processExit) {
      runtime.emit('log', {
        kind: 'restart-scheduled',
        message: `restarting in ${delay}ms (attempt ${runtime._restartCount})`,
      });
    }
    runtime._say('info', `restarting in ${delay}ms (attempt ${runtime._restartCount})`);
    runtime._restartTimer = setTimeout(() => {
      runtime._restartTimer = null;
      runtime.start();
    }, delay);
    if (runtime._restartTimer.unref) runtime._restartTimer.unref();
  }

  stop(runtime, failure) {
    if (runtime._restartTimer) { clearTimeout(runtime._restartTimer); runtime._restartTimer = null; }
    runtime._restartPending = false;
    runtime._readyHandshake.stop();
    runtime._processGone = {
      reason: 'error', at: new Date().toISOString(), restartAttempt: failure.attempts,
    };
    runtime._setState('error');
    this._report(runtime, failure.reason, failure.attempts, 'gave-up');
  }

  failBeforeSpawn(runtime, error) {
    this.awaitingReady = false;
    if (runtime._restartTimer) { clearTimeout(runtime._restartTimer); runtime._restartTimer = null; }
    runtime._restartPending = false;
    runtime._revokeProcessAccess();
    error.reported = true;
    runtime._say('error', `process start failed: ${error.message}`);
    runtime._emitFlow({
      kind: 'process-error', level: 'error', text: `process start failed · ${error.message}`,
    });
    runtime._processGone = { reason: 'error', at: new Date().toISOString() };
    runtime.stats.errors++;
    const queued = runtime.queue.splice(0);
    for (const job of queued) job.reject(error);
    runtime._emitQueueUpdate();
    runtime._setState('error');
    this._report(runtime, '起进程前的准备没完成', 1, 'gave-up');
    return { ok: false, reason: 'start-failed', error: error.message };
  }

  _report(runtime, reason, attempts, event) {
    if (this.reported) return;
    this.reported = true;
    const stderr = [...this.stderrTail, this.stderrLine].filter(line => line.trim()).slice(-2)
      .map(line => Array.from(redactSecrets(line.trim()).replaceAll(os.homedir(), '~').replaceAll('@', '＠')).slice(0, 200).join(''));
    runtime.emit(event, { agent: runtime.name, kind: event === 'start-retrying' ? 'start-retrying' : 'start',
      reason, attempts, ...(stderr.length ? { stderr } : {}) });
  }
}

module.exports = AgentStartFailure;
