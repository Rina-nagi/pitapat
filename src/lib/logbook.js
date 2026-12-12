// logbook.js — the server's logbook. One file on disk, one complete JSON object per
// line: agent process lifecycles (start, exit, kill, stderr, retries, turn begin/end),
// the server's own lifecycle (start, stop, uncaught errors), and everything the server
// used to print straight to the console.
//
// Guarantees the rest of the server relies on:
//   - Sequence numbers climb forever: reopening the same directory continues where the
//     previous process left off, and trimming never renumbers.
//   - A line returned by append() is on disk: writes are synchronous, so everything
//     recorded before a `kill -9` survives it.
//   - Bounded size: once the file grows past MAX_BYTES the oldest lines are dropped.
//     `oldest` in query results lets readers notice the gap.
//   - Polling with `after` never re-reads the whole file: an in-memory index plus a
//     tail cache answers it from RAM.
//   - One utterance, one line: console mirroring lives in exactly one place here
//     (consoleMirror). A book with `mirror: true` prints every line it records, so
//     nothing is ever said twice.

const fs = require('node:fs');
const path = require('node:path');
const { readFullOrNull, rewrite } = require('./logbook-retract');
const mainThreadStall = require('./main-thread-stall');

const FILE_NAME = 'server-log.jsonl';
const MAX_BYTES = 8 * 1024 * 1024;
const TRIM_KEEP_RATIO = 0.75;        // after a trim the file holds at most this much
const TAIL_KEEP = 2000;              // parsed entries cached for polling reads
const TEXT_LIMIT = 500;              // same cap stderr diagnostics already had
const LEVELS = { info: 0, warn: 1, error: 2 };

/** The only place in src/ that writes to the console. Levels keep their original
 *  stream: info → stdout (console.log), warn → console.warn, error → console.error. */
function consoleMirror(level, text) {
  if (level === 'error') console.error(text);
  else if (level === 'warn') console.warn(text);
  else console.log(text);
}

/** How a line is announced on the console: the agent's id when there is one, else the
 *  kind (unless it is the generic `log`), else bare text — the same shape the old
 *  bracketed prints had. */
function mirrorPrefix(entry) {
  const tag = entry.agent || (entry.kind && entry.kind !== 'log' ? entry.kind : null);
  return tag ? `[${tag}] ` : '';
}

/** Clip without splitting a surrogate pair in half. */
function clipText(text, limit = TEXT_LIMIT) {
  if (typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  let clipped = text.slice(0, limit);
  const last = clipped.charCodeAt(clipped.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) clipped = clipped.slice(0, -1);
  return clipped;
}

/** One line read through a handle opened and closed for it alone. */
function readOnce(file, { bytes, offset }) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try { return readFullOrNull(fd, bytes, offset); } finally { fs.closeSync(fd); }
}

/** One utterance, said once: with a book it becomes a logbook line (the mirror prints
 *  it); without one it just prints, exactly as before. Bind it where the file gets its
 *  other dependencies — never a global singleton. `agent`/`kind` may be overridden per
 *  call (e.g. dispatch tags the agent it is talking about). */
function createSay({ logbook = null, agent = null, kind = 'log' }) {
  return (level, text, { agent: callAgent, kind: callKind } = {}) => {
    if (logbook) {
      logbook.append({ level, agent: callAgent !== undefined ? callAgent : agent, kind: callKind || kind, text });
    } else {
      const tag = (callAgent !== undefined ? callAgent : agent) || (kind && kind !== 'log' ? kind : null);
      consoleMirror(level, `${tag ? `[${tag}] ` : ''}${text}`);
    }
  };
}

function createAskSay({ logbook = null }) {
  const say = createSay({ logbook, kind: 'thread-asks' });
  return (text) => say('warn', text);
}

class LogBook {
  /**
   * @param {string} dir data directory (created 0700, file 0600).
   * @param {object} [opts] `{ maxBytes }` exists for tests only — production always
   *   uses the MAX_BYTES constant above. There is deliberately no config knob.
   *   `mirror: true` also prints every recorded line to the console (server builds
   *   turn this on so a CLI-launched server keeps saying everything out loud).
   */
  constructor(dir, opts = {}) {
    this._maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : MAX_BYTES;
    this._mirror = opts.mirror === true;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    this._file = path.join(dir, FILE_NAME);
    this._index = [];   // { seq, offset, bytes, level, agent, kind } — every line on disk
    this._tail = [];    // parsed entries, newest TAIL_KEEP at most
    this._size = 0;
    this._nextSeq = 1;
    this._backoff = null;   // _size a failed trim may be tried again at (bytes, not clock)
    this._fd = null;
    this._closed = false;
    this._load();
    this._reopen();
    fs.chmodSync(this._file, 0o600);
    this._attachedProcess = null;
    this._onMonitor = this._onWarning = null;
  }

  _load() {
    let raw;
    try { raw = fs.readFileSync(this._file); } catch { return; }
    // Cut a crash's half-written tail back to the last newline — a glued line would
    // vanish on the next open and its seq number would be reused.
    const goodBytes = raw.lastIndexOf(0x0a) + 1;
    if (raw.length > goodBytes) {
      // An append-mode handle cannot shorten the file on Windows: a separate read-write handle cuts it.
      const fd = fs.openSync(this._file, 'r+');
      try { fs.ftruncateSync(fd, goodBytes); } finally { fs.closeSync(fd); }
      raw = raw.subarray(0, goodBytes);
    }
    this._size = goodBytes;
    let offset = 0;
    for (const line of raw.toString('utf8').split('\n')) {
      const bytes = Buffer.byteLength(line) + 1;
      if (line.trim()) {
        try {
          const entry = JSON.parse(line);
          if (Number.isFinite(entry.seq)) {
            this._index.push({
              seq: entry.seq, offset, bytes,
              level: entry.level, agent: entry.agent ?? null, kind: entry.kind,
            });
            this._tail.push(entry);
            this._nextSeq = entry.seq + 1;
          }
        } catch { /* a corrupted line is ignored, never trusted */ }
      }
      offset += bytes;
    }
    if (this._tail.length > TAIL_KEEP) this._tail.splice(0, this._tail.length - TAIL_KEEP);
  }

  removeRetracted(agent, startedAt, endedAt) {
    this._ensureOpen();
    this._closeFd();
    try {
      const result = rewrite(this._file, agent, startedAt, endedAt, TAIL_KEEP);
      if (!result) return 0;
      Object.assign(this, { _index: result.index, _tail: result.tail, _size: result.size });
      return result.count;
    } finally { this._reopen(); }
  }

  /** Append one line. Returns the entry (with its assigned seq). */
  append({ level = 'info', agent = null, kind = 'log', text = '', at = null }, { mirror = true } = {}) {
    const entry = {
      seq: this._nextSeq++,
      ts: typeof at === 'string' && at ? at : new Date().toISOString(),
      level: LEVELS[level] === undefined ? 'info' : level,
      agent: agent ?? null,
      kind,
      text: clipText(text, kind === 'main-thread-stall' ? 8000 : TEXT_LIMIT),
    };
    const line = JSON.stringify(entry) + '\n';
    const bytes = Buffer.byteLength(line);
    if (this._fd === null) this._reopen();
    fs.writeSync(this._fd, line, 'utf8');
    this._index.push({
      seq: entry.seq, offset: this._size, bytes,
      level: entry.level, agent: entry.agent, kind: entry.kind,
    });
    this._tail.push(entry);
    if (this._tail.length > TAIL_KEEP) this._tail.shift();
    this._size += bytes;
    if (this._mirror && mirror) consoleMirror(entry.level, mirrorPrefix(entry) + entry.text);
    if (this._size > this._maxBytes && (this._backoff === null || this._size >= this._backoff)) this._trim();
    return entry;
  }

  _ensureOpen() {
    if (this._closed) throw new Error('logbook is closed');
  }

  _reopen() {
    this._ensureOpen();
    this._fd = fs.openSync(this._file, 'a+', 0o600);
  }

  /** Forget the number at once: a closed number can be handed to an unrelated file. */
  _closeFd() {
    if (this._fd === null) return;
    try { fs.closeSync(this._fd); } catch { /* already closed */ }
    this._fd = null;
  }

  /** Drop the oldest lines so at most TRIM_KEEP_RATIO of the cap stays. Sequences survive. */
  _trim() {
    const keepTarget = Math.floor(this._maxBytes * TRIM_KEEP_RATIO);
    let kept = 0;
    let first = this._index.length;
    while (first > 0 && kept + this._index[first - 1].bytes <= keepTarget) {
      first--;
      kept += this._index[first].bytes;
    }
    if (first === 0) return;   // nothing old enough to drop yet
    const tmpFile = `${this._file}.trim-${process.pid}`;
    try {
      const out = fs.openSync(tmpFile, 'w', 0o600);
      try {
        for (let i = first; i < this._index.length; i++) {
          const { offset, bytes } = this._index[i];
          const chunk = readFullOrNull(this._fd, bytes, offset);
          if (chunk === null) throw new Error('the index points past the end of the file');
          let done = 0;
          while (done < bytes) {
            const wrote = fs.writeSync(out, chunk, done, bytes - done);
            if (wrote === 0) throw new Error('short write to the trim temp file');
            done += wrote;
          }
        }
      } finally {
        fs.closeSync(out);
      }
    } catch (error) {
      try { fs.unlinkSync(tmpFile); } catch { /* never got written */ }
      this._backoff = this._size + Math.ceil(this._maxBytes / 8);
      return;   // the original file is untouched and the handle was never closed
    }
    // Windows refuses to rename over a file anyone holds open — close ours first.
    this._closeFd();
    try {
      fs.renameSync(tmpFile, this._file);
    } catch (error) {
      try { fs.unlinkSync(tmpFile); } catch { /* already gone */ }
      this._backoff = this._size + Math.ceil(this._maxBytes / 8);
      try { this._reopen(); } catch { /* handle lost; the next append or query retries */ }
      return;   // the index still matches the untouched original on disk
    }
    this._index = this._index.slice(first);
    let offset = 0;
    for (const row of this._index) { row.offset = offset; offset += row.bytes; }
    this._size = offset;
    try { this._reopen(); } catch { /* handle lost; the next append or query retries */ }
    this._backoff = null;
  }

  _hydrate(row) {
    const tailStart = this._tail.length ? this._tail[0].seq : Infinity;
    if (row.seq >= tailStart) {
      const hit = this._tail[row.seq - tailStart];
      if (hit && hit.seq === row.seq) return hit;
    }
    const chunk = this._closed ? readOnce(this._file, row) : this._readOpen(row);
    if (chunk === null) return null;   // no handle, or the index claims more than the disk has: skip the line
    try { return JSON.parse(chunk.toString('utf8')); } catch { return null; }
  }

  _readOpen({ bytes, offset }) {
    if (this._fd === null) {
      try { this._reopen(); } catch { return null; }   // no handle: these lines stay unread this time
    }
    return readFullOrNull(this._fd, bytes, offset);
  }

  /** Read entries, always ordered by ascending seq.
   * `{ limit, after, before, agent, server, level, q }` — route validation happens in
   * routes/logs.js; here absent filters simply match everything. Index-level filters
   * (seq/agent/server/level) run in RAM; only `q` forces entries to be hydrated. */
  query({ limit = 200, after, before, agent, server, level, q } = {}) {
    const needle = typeof q === 'string' && q ? q.toLowerCase() : null;
    const minLevel = level ? LEVELS[level] : null;
    const indexMatches = (row) => {
      if (agent !== undefined && row.agent !== agent) return false;
      if (server && row.agent !== null) return false;
      if (minLevel !== null && LEVELS[row.level] < minLevel) return false;
      return true;
    };
    const inSeqRange = (row) => (after !== undefined ? row.seq > after : before === undefined || row.seq < before);
    const forward = after !== undefined;
    const entries = [];
    const start = forward ? 0 : this._index.length - 1;
    const step = forward ? 1 : -1;
    for (let i = start; i >= 0 && i < this._index.length && entries.length < limit; i += step) {
      const row = this._index[i];
      if (!inSeqRange(row) || !indexMatches(row)) continue;
      const entry = this._hydrate(row);
      if (!entry) continue;
      if (needle && !entry.text.toLowerCase().includes(needle)) continue;
      entries.push(entry);
    }
    if (!forward) entries.reverse();
    return {
      entries,
      oldest: this._index.length ? this._index[0].seq : null,
      newest: this._index.length ? this._index[this._index.length - 1].seq : null,
    };
  }

  // ---------- shaped recorders ----------

  /** A manager-forwarded `flow` event. stderr arrives via `log`, so plain `process`
   *  flows are skipped — one happening, one line. `extension-` flows are Pi extension
   *  diagnostics that have no `log` twin; they are recorded as warnings. The three
   *  process-error texts whose console utterance was converted to a `say` call are
   *  skipped here as well: the say side is recorded, the event side is the twin. */
  recordFlow(event) {
    if (!event || typeof event !== 'object') return;
    const { kind, text, agent } = event;
    if (kind === 'process') {
      if (typeof event.id === 'string' && event.id.startsWith('extension-')) {
        if (typeof text === 'string' && text) this.append({ level: 'warn', agent, kind: 'extension', text });
      }
      return;
    }
    if (kind === 'process-error' && typeof text === 'string'
        && (text.startsWith('process error · ')
          || text === 'process crashed repeatedly · session discarded and restarted'
          || text.endsWith('，窗口已停掉重起'))) return;
    const levelByKind = { 'process-error': 'error', retry: 'warn', recovered: 'info', error: 'error' };
    const level = event.level || levelByKind[kind] || 'info';
    if (typeof text !== 'string' || !text) return;
    this.append({ level, agent, kind: kind || 'flow', text });
  }

  /** A manager-forwarded `log` event (agent already attached by the manager).
   *  Kinds process-start / restart-scheduled / idle-shutdown now travel via `say`
   *  calls — the event side is the twin and is skipped, exactly like a pairedWithFlow
   *  flag but named by kind. */
  recordAgentLog(event) {
    if (!event || typeof event !== 'object') return;
    // Some happenings are emitted as a log/flow pair for two different consumers
    // (e.g. the manager's auto-wash catch). The pair is marked at the source; the
    // flow side is the one recorded, so one happening stays one line. This pairs on
    // the event's own flag, never on matching text — two real failures at different
    // times still get one line each.
    if (event.pairedWithFlow) return;
    const { agent, kind, message } = event;
    if (kind === 'process-start' || kind === 'restart-scheduled' || kind === 'idle-shutdown') return;
    if (kind === 'turn-start') {
      this.append({ level: 'info', agent, kind, text: `turn started (source ${event.source || 'unknown'})` });
      return;
    }
    if (kind === 'turn-end') {
      const seconds = Number.isFinite(event.durationMs) ? (event.durationMs / 1000).toFixed(1) : '?';
      const detail = typeof message === 'string' && message ? ` · ${message}` : '';
      this.append({
        level: (event.outcome === 'failed' || event.outcome === 'process-lost') ? 'error' : 'info',
        agent, kind,
        text: `turn ${event.outcome} in ${seconds}s (source ${event.source || 'unknown'})${detail}`,
      });
      return;
    }
    if (typeof message !== 'string' || !message) return;
    const level = (kind === 'stderr' || kind === 'restart-scheduled') ? 'warn' : 'info';
    this.append({ level, agent, kind: kind || 'log', text: message });
  }

  /** The server's own lifecycle lines (agent stays null). */
  recordServerStart({ version, pid, host, port, agents, startup = null }) {
    this.append({
      level: 'info', agent: null, kind: 'server-start',
      text: `server started · version ${version} · pid ${pid} · listening on http://${host}:${port} · ${agents} agents${startup ? ` · ${startup}` : ''}`,
    });
  }

  recordServerStop(signal) {
    this.append({
      level: 'info', agent: null, kind: 'server-stop',
      text: `server stopping · received ${signal}`,
    });
  }

  recordFatal(error, origin) {
    const stack = error && typeof error.stack === 'string' ? error.stack : String(error);
    this.append({
      level: 'error', agent: null, kind: 'fatal',
      text: clipText(`${origin}: ${stack.split('\n').slice(0, 5).join('\n')}`),
    });
  }

  /** Watch-and-record only: the process keeps behaving exactly as before (a thrown
   *  error still crashes it, an unhandled rejection stays whatever the launcher made
   *  it). The monitor's second argument names the true origin. Electron's launcher
   *  reports one rejection as two adjacent identical warnings — the twin is folded
   *  into a single line. attach/detach are idempotent so tests can stack several
   *  books on one proc. */
  attachProcessHandlers(proc = process) {
    if (this._attachedProcess) return;
    this._attachedProcess = proc;
    this._onMonitor = (error, origin) => this.recordFatal(error, origin || 'uncaughtException');
    this._onWarning = (warning) => {
      if (!warning || warning.name !== 'UnhandledPromiseRejectionWarning') return;
      // One rejection arrives as two warnings with the same name: the first carries
      // the original error's stack, the second is Node's form letter ("Unhandled
      // promise rejection. This error originated...") with no original words. Record
      // the former, skip the latter — one rejection, one line.
      const message = String(warning.message || warning);
      if (message.startsWith('Unhandled promise rejection.')) return;
      this.recordFatal(warning, 'unhandledRejection');
    };
    proc.on('uncaughtExceptionMonitor', this._onMonitor);
    proc.on('warning', this._onWarning);
    mainThreadStall.attach(this, proc, path.dirname(this._file), consoleMirror);
  }

  detachProcessHandlers() {
    if (!this._attachedProcess) return;
    mainThreadStall.detach(this);
    this._attachedProcess.off('uncaughtExceptionMonitor', this._onMonitor);
    this._attachedProcess.off('warning', this._onWarning);
    this._attachedProcess = null;
    this._onMonitor = null;
    this._onWarning = null;
  }

  close() {
    this.detachProcessHandlers();
    this._closed = true;
    this._closeFd();
  }
}

module.exports = { LogBook, FILE_NAME, MAX_BYTES, TEXT_LIMIT, createSay, createAskSay, consoleMirror };
