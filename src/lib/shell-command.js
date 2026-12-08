const crypto = require('node:crypto');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const ShellGroup = require('../../kit/core/background/ShellGroup');

const MAX_LINES = 2_000;
const MAX_BYTES = 50 * 1024;
const LIVE_BATCH_BYTES = 16 * 1024;
const LIVE_INTERVAL_MS = 100;
const LIVE_BYTES_PER_SECOND = 64 * 1024;
const TRUNCATION_MARKER = '[output truncated: earlier output omitted]';
const SKIP_MARKER = '[intermediate output skipped]';

function utf8Suffix(value, maxBytes) {
  if (maxBytes <= 0 || !value) return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (Buffer.byteLength(value.slice(middle), 'utf8') <= maxBytes) high = middle;
    else low = middle + 1;
  }
  let start = low;
  if (start > 0 && start < value.length
      && value.charCodeAt(start) >= 0xDC00 && value.charCodeAt(start) <= 0xDFFF
      && value.charCodeAt(start - 1) >= 0xD800 && value.charCodeAt(start - 1) <= 0xDBFF) {
    const pairStart = start - 1;
    if (Buffer.byteLength(value.slice(pairStart), 'utf8') <= maxBytes) start = pairStart;
    else start += 1;
  }
  return value.slice(start);
}

function boundedTail(value) {
  const input = String(value || '');
  let text = input;
  let truncated = false;
  const lines = text.split('\n');
  if (lines.length > MAX_LINES) {
    text = lines.slice(-MAX_LINES).join('\n');
    truncated = true;
  }
  let bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_BYTES) {
    text = utf8Suffix(text, MAX_BYTES);
    truncated = true;
    bytes = Buffer.byteLength(text, 'utf8');
  }
  return { text, truncated, bytes };
}

function tailOutput(value, alreadyTruncated = false) {
  const retained = boundedTail(value);
  let { text, truncated } = retained;
  truncated ||= alreadyTruncated;
  if (truncated) {
    const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8') + (text ? 1 : 0);
    const contentLimit = Math.max(0, MAX_BYTES - markerBytes);
    if (Buffer.byteLength(text, 'utf8') > contentLimit) {
      text = utf8Suffix(text, contentLimit);
    }
    text = `${text}${text ? '\n' : ''}${TRUNCATION_MARKER}`;
  }
  return { text, truncated, bytes: Buffer.byteLength(text, 'utf8') };
}

function formatResult(command, output, exitCode, cancelled, error = null) {
  const suffix = exitCode !== 0 && exitCode !== null
    ? `\n\nCommand exited with code ${exitCode}`
    : cancelled ? '\n\n(command cancelled)'
      : error ? `\n\nCommand failed to start: ${error}` : '';
  return `Ran \`${command}\`\n\`\`\`\n${output}\n\`\`\`${suffix}`;
}

function utf8Prefix(value, maxBytes) {
  if (maxBytes <= 0 || !value) return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), 'utf8') <= maxBytes) low = middle;
    else high = middle - 1;
  }
  // String indexes are UTF-16 code units. A byte budget can land between the
  // two units of an astral character; keep the pair together for each live
  // batch so consumers never receive an unpaired surrogate.
  if (low > 0 && low < value.length
      && value.charCodeAt(low - 1) >= 0xD800 && value.charCodeAt(low - 1) <= 0xDBFF
      && value.charCodeAt(low) >= 0xDC00 && value.charCodeAt(low) <= 0xDFFF) {
    low -= 1;
  }
  return value.slice(0, low);
}

function killProcessGroup(proc, signal) {
  if (!proc) return;
  const pid = Number(proc.pid);
  if (Number.isInteger(pid) && pid > 1) {
    try { process.kill(-pid, signal); } catch { /* group may already be gone */ }
  }
  try { proc.kill(signal); } catch { /* process may already be gone */ }
}

class ShellCommand extends EventEmitter {
  constructor({ command, cwd, env, spawn: spawnImpl, now = Date.now } = {}) {
    super();
    if (typeof command !== 'string' || !command.trim()) throw new TypeError('command must be non-empty');
    this.id = crypto.randomUUID();
    this.command = command;
    this.cwd = cwd;
    this.env = env;
    this._spawn = spawnImpl;
    this._now = now;
    this.startedAt = null;
    this._startedMs = null;
    this._proc = null;
    this._raw = '';
    this._rawTruncated = false;
    this._done = false;
    this.cancelled = false;
    this._liveBuffer = '';
    this._liveSkipped = false;
    this._liveTimer = null;
    this._liveTimes = [];
    this._abortTimer = null;
    this._stdoutDecoder = new StringDecoder('utf8');
    this._stderrDecoder = new StringDecoder('utf8');
    this._stdoutEnded = false;
    this._stderrEnded = false;
  }

  start() {
    if (this._proc || this._done) throw new Error('shell command already started');
    this._startedMs = this._now();
    this.startedAt = new Date(this._startedMs).toISOString();
    this.emit('start', { id: this.id, command: this.command, startedAt: this.startedAt });
    let proc;
    try {
      this._group = ShellGroup.start(this.command, {
        cwd: this.cwd, env: this.env, stdio: ['ignore', 'pipe', 'pipe'],
        directory: os.tmpdir(), spawn: this._spawn,
      });
      proc = this._group.child;
    } catch (error) {
      this._finish(null, false, error);
      return this;
    }
    this._proc = proc;
    const attachOutput = (stream, decoder, which) => {
      if (!stream) return;
      stream.on('data', chunk => this._append(decoder.write(chunk)));
      stream.once('end', () => {
        if (which === 'stdout') this._stdoutEnded = true;
        else this._stderrEnded = true;
        this._append(decoder.end());
      });
    };
    attachOutput(proc.stdout, this._stdoutDecoder, 'stdout');
    attachOutput(proc.stderr, this._stderrDecoder, 'stderr');
    proc.once('error', error => this._finish(null, this.cancelled, error));
    proc.once('close', (code, signal) => {
      if (!this._stdoutEnded) {
        this._stdoutEnded = true;
        this._append(this._stdoutDecoder.end());
      }
      if (!this._stderrEnded) {
        this._stderrEnded = true;
        this._append(this._stderrDecoder.end());
      }
      const exitCode = this.cancelled ? null : (Number.isInteger(code) ? code : null);
      const finish = () => this._finish(exitCode, this.cancelled || !!signal, this._stopError);
      if (this._windowsStop) this._windowsStop.then(finish);
      else finish();
    });
    return this;
  }

  _append(chunk) {
    if (this._done || !chunk) return;
    const retained = boundedTail(this._raw + chunk);
    this._raw = retained.text;
    this._rawTruncated ||= retained.truncated;
    this._liveBuffer += chunk;
    if (Buffer.byteLength(this._liveBuffer, 'utf8') > LIVE_BATCH_BYTES * 4) {
      let start = this._liveBuffer.length;
      while (start > 0 && Buffer.byteLength(this._liveBuffer.slice(start), 'utf8') > LIVE_BATCH_BYTES * 4) start--;
      this._liveBuffer = this._liveBuffer.slice(start);
      this._liveSkipped = true;
    }
    this._scheduleLiveFlush();
  }

  _scheduleLiveFlush() {
    if (this._liveTimer || this._done) return;
    this._liveTimer = setTimeout(() => {
      this._liveTimer = null;
      this._flushLive();
      if (this._liveBuffer && !this._done) this._scheduleLiveFlush();
    }, LIVE_INTERVAL_MS);
    if (this._liveTimer.unref) this._liveTimer.unref();
  }

  _flushLive() {
    if (!this._liveBuffer && !this._liveSkipped) return;
    const now = this._now();
    this._liveTimes = this._liveTimes.filter(item => now - item.at < 1000);
    const available = LIVE_BYTES_PER_SECOND - this._liveTimes.reduce((sum, item) => sum + item.bytes, 0);
    if (available <= 0) {
      this._liveSkipped = true;
      this._liveBuffer = '';
      return;
    }
    const marker = this._liveSkipped ? `${SKIP_MARKER}\n` : '';
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    if (markerBytes > available || markerBytes > LIVE_BATCH_BYTES) {
      this._liveBuffer = '';
      this._liveSkipped = true;
      return;
    }
    const limit = Math.min(available - markerBytes, LIVE_BATCH_BYTES - markerBytes);
    const text = utf8Prefix(this._liveBuffer, limit);
    const remaining = this._liveBuffer.slice(text.length);
    this._liveBuffer = remaining;
    if (remaining) this._liveSkipped = true;
    else if (marker) this._liveSkipped = false;
    if (!text && !marker) return;
    const payload = `${marker}${text}`;
    const sentBytes = Buffer.byteLength(payload, 'utf8');
    this._liveTimes.push({ at: now, bytes: sentBytes });
    this.emit('output', { id: this.id, command: this.command, text: payload });
  }

  _kill(signal) {
    if (process.platform !== 'win32') return killProcessGroup(this._proc, signal);
    if (!this._proc || this._windowsStop) return;
    this._windowsStop = this._group.stop().catch(error => { this._stopError = error; });
  }

  abort() {
    if (this._done) return false;
    this.cancelled = true;
    this._kill('SIGTERM');
    this._abortTimer = setTimeout(() => {
      this._abortTimer = null;
      // The shell can close before descendants do (for example a child that
      // ignores SIGTERM). Keep the process-group cleanup alive past the shell's
      // own close/done event so cancellation cannot leave that child behind.
      this._kill('SIGKILL');
    }, 500);
    if (this._abortTimer.unref) this._abortTimer.unref();
    return true;
  }

  destroy() {
    if (this._done) return;
    this.cancelled = true;
    this._kill('SIGKILL');
    if (!this._proc) this._finish(null, true);
  }

  _finish(exitCode, cancelled, error = null) {
    if (this._done) return;
    this._done = true;
    error ||= this._group?.cleanupError;
    if (this._liveTimer) { clearTimeout(this._liveTimer); this._liveTimer = null; }
    // An abort timer is the remaining owner of descendant cleanup when the
    // shell itself closes first. Do not clear it until it has sent SIGKILL.
    if (this._abortTimer && !this.cancelled) {
      clearTimeout(this._abortTimer);
      this._abortTimer = null;
    }
    this._flushLive();
    const tail = tailOutput(this._raw, this._rawTruncated);
    const durationMs = Math.max(0, this._now() - this._startedMs);
    const result = {
      id: this.id,
      command: this.command,
      output: tail.text,
      formatted: formatResult(this.command, tail.text, exitCode, cancelled, error?.message),
      exitCode,
      cancelled: !!cancelled,
      truncated: tail.truncated,
      durationMs,
      startedAt: this.startedAt,
      ...(error ? { error: error.message } : {}),
    };
    this.emit('done', result);
  }
}

module.exports = {
  ShellCommand,
  MAX_LINES,
  MAX_BYTES,
  LIVE_BATCH_BYTES,
  LIVE_INTERVAL_MS,
  LIVE_BYTES_PER_SECOND,
  TRUNCATION_MARKER,
  SKIP_MARKER,
  tailOutput,
  formatResult,
};
