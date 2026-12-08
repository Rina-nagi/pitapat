const StderrRedactor = require('./StderrRedactor');

const STDERR_FLOW_LIMIT = 8192;

function visibleStderr(value) {
  const characters = Array.from(value);
  if (characters.length <= STDERR_FLOW_LIMIT) return value;
  const omitted = characters.length - STDERR_FLOW_LIMIT;
  return `${characters.slice(0, STDERR_FLOW_LIMIT).join('')}… [stderr truncated: ${omitted} characters omitted]`;
}

function attachProcessEvents(proc, generation, spawnArgs, spawnedAt) {
  proc._mousecrewPermissions = this.cfg.permissions || 'ask';
  proc._mousecrewSpawnedAt = [spawnedAt, Date.now()];
  const error = this._windowProcesses?.record(this, proc);
  if (error) {
    spawnArgs.cleanup?.();
    this._startFailure.failBeforeSpawn(this, error);
    return;
  }
  this.proc = proc;
  this._processEverStarted = true;
  this._retractRuntime.processStarted();
  this._processGone = null;
  this.emit('log', {
    kind: 'process-start',
    message: `process started (${this.sessionId ? `resume ${this.sessionId.slice(0, 8)}` : 'new session'})`,
  });
  this._stdoutBuf = '';
  proc.stdout.on('data', (raw) => this._onStdout(raw, generation));
  const stderrRedactor = new StderrRedactor();
  let stderrEnded = false;
  const forwardStderr = (original) => {
    if (!original || generation !== this._generation) return;
    this._startFailure.recordStderr(original);
    this._emitFlow({ kind: 'process', text: `stderr · ${visibleStderr(original)}` });
    const diagnostic = original.trim();
    if (diagnostic) this.emit('log', { kind: 'stderr', message: diagnostic.slice(0, 500) });
  };
  const endStderr = () => {
    if (stderrEnded) return;
    stderrEnded = true;
    forwardStderr(stderrRedactor.end());
  };
  proc.stderr.on('data', (raw) => {
    forwardStderr(stderrRedactor.push(raw));
  });
  proc.stderr.on('end', endStderr);
  proc.on('error', (e) => {
    if (generation !== this._generation) return;
    endStderr();
    this._say('error', `process error: ${e.message}`);
    this._emitFlow({ kind: 'process-error', text: `process error · ${e.message}` });
    this._onExit(-1, generation, proc, null, e);
  });
  proc.on('close', (code, signal) => {
    endStderr();
    this._onExit(code, generation, proc, signal);
  });
  this._readyHandshake.start(proc);
}

module.exports = attachProcessEvents;
