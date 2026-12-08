'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');

const SIGNAL_PREFIX = 'mousecrew-wash-stop:';

function gateFile(workDir, id) {
  return path.join(path.resolve(workDir), '.mousecrew', 'wash-stop', id, 'gate.json');
}

function lineFile(workDir, id) {
  return path.join(path.resolve(workDir), '.mousecrew', 'wash-stop', id, 'line.json');
}

function sessionChangeFile(workDir, id) {
  return path.join(path.resolve(workDir), '.mousecrew', 'wash-stop', id, 'session-change.json');
}

function readWashLine(gatePath, session, fsImpl = fs) {
  if (typeof session !== 'string' || !session) return null;
  try {
    const value = JSON.parse(fsImpl.readFileSync(path.join(path.dirname(gatePath), 'line.json'), 'utf8'));
    if (!value || value.session !== session || !Number.isSafeInteger(value.tokens) || value.tokens <= 0) return null;
    return { session: value.session, tokens: value.tokens };
  } catch { return null; }
}

function signalFrom(event) {
  if (event.type !== 'extension_ui_request' || event.method !== 'notify'
      || typeof event.message !== 'string' || !event.message.startsWith(SIGNAL_PREFIX)) return null;
  let value;
  try { value = JSON.parse(event.message.slice(SIGNAL_PREFIX.length)); }
  catch { return null; }
  if (!value || value.phase !== 'stop' || !Number.isInteger(value.turnIndex)
      || value.turnIndex < 0) return null;
  return { type: 'wash-stop', phase: 'stop', turnIndex: value.turnIndex,
    session: typeof value.session === 'string' && value.session ? value.session : null };
}

function readGate(file, session, fsImpl = fs) {
  if (typeof session !== 'string' || !session) return null;
  try {
    const value = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (!value || value.session !== session || !['step', 'compaction'].includes(value.mode)) return null;
    return { session: value.session, mode: value.mode };
  } catch { return null; }
}

class PiWashStop {
  constructor(workDir, id, fsImpl = fs, { say } = {}) {
    this.fs = fsImpl;
    this.say = say || (() => {});
    this.file = gateFile(workDir, id);
    this.line = lineFile(workDir, id);
    this.changeFile = sessionChangeFile(workDir, id);
    this.fs.rmSync(this.file, { force: true });
    this.fs.rmSync(this.line, { force: true });
    this.fs.rmSync(this.changeFile, { force: true });
    this.armed = null;
    this.armedLine = null;
    this.stopped = false;
    this.sessionChange = null;
    this.openingPending = false;
  }

  writeSessionChangeMarker(session) {
    if (typeof session !== 'string' || !session) return;
    try {
      this.fs.mkdirSync(path.dirname(this.changeFile), { recursive: true, mode: 0o700 });
      atomicWrite(this.fs, this.changeFile, `${JSON.stringify({ session })}\n`);
      this.markerSession = session;
    } catch (error) {
      this.say('warn', `session-change marker write failed: ${error.message}; background_run is not blocked during this session change`);
    }
  }

  clearSessionChangeMarker() {
    this.markerSession = null;
    try { this.fs.rmSync(this.changeFile, { force: true }); }
    catch (error) { this.say('warn', `session-change marker removal failed: ${error.message}`); }
  }

  arm(session, mode) {
    if (typeof session !== 'string' || !session || !['step', 'compaction'].includes(mode)) return false;
    if (this.armed?.session === session && this.armed.mode === mode) return true;
    const temporary = `${this.file}.tmp`;
    this.fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      this.fs.writeFileSync(temporary, `${JSON.stringify({ session, mode })}\n`, { mode: 0o600 });
      this.fs.renameSync(temporary, this.file);
    } catch (error) {
      try { this.fs.rmSync(temporary, { force: true }); } catch {}
      throw error;
    }
    this.armed = { session, mode };
    return true;
  }

  armLine(session, tokens) {
    if (typeof session !== 'string' || !session || !Number.isSafeInteger(tokens) || tokens <= 0) return false;
    if (this.armedLine?.session === session && this.armedLine.tokens === tokens) return true;
    this.fs.mkdirSync(path.dirname(this.line), { recursive: true, mode: 0o700 });
    atomicWrite(this.fs, this.line, `${JSON.stringify({ session, tokens })}\n`);
    this.armedLine = { session, tokens };
    return true;
  }

  clearGate() {
    this.fs.rmSync(this.file, { force: true });
    this.armed = null;
  }

  clearLine() {
    this.fs.rmSync(this.line, { force: true });
    this.armedLine = null;
  }

  receive(session) {
    const gate = readGate(this.file, session, this.fs);
    const line = readWashLine(this.file, session, this.fs);
    if (!gate && !line) return false;
    this.clearGate();
    this.clearLine();
    this.stopped = true;
    return true;
  }

  finishTurn() {
    this.clearGate();
    return this.stopped;
  }

  pending() { return this.stopped; }
  holdingQueue() { return this.stopped || !!this.sessionChange || this.openingPending; }
  canArchive(queueLength) { return queueLength === 0 || this.stopped; }

  release({ destructive = false } = {}) {
    const held = this.stopped || this.openingPending;
    this.clearGate();
    this.clearLine();
    if (destructive || !this.markerSession) this.clearSessionChangeMarker();
    this.stopped = false;
    this.sessionChange = null;
    this.openingPending = false;
    return held;
  }

  beginSessionChange(token, localSessionId, sessionId) {
    this.writeSessionChangeMarker(sessionId);
    if (!this.stopped) return;
    this.stopped = false;
    this.sessionChange = { token, localSessionId, sessionId };
  }

  endSessionChange(token, localSessionId, sessionId, { opening = false } = {}) {
    this.clearSessionChangeMarker();
    if (!this.sessionChange || this.sessionChange.token !== token) return false;
    const previous = this.sessionChange;
    this.sessionChange = null;
    const switched = previous.localSessionId
      ? previous.localSessionId !== localSessionId
      : previous.sessionId !== sessionId;
    this.openingPending = switched && opening;
    return this.openingPending;
  }

  enqueue(queue, job) {
    if (this.openingPending && job.opts?.source === 'background' && job.opts?.caller === 'wash') {
      this.openingPending = false;
      queue.unshift(job);
    } else {
      queue.push(job);
    }
    return true;
  }
}

class PiWashStopReader {
  constructor(workDir, id) {
    this.gate = gateFile(workDir, id);
    this.contextTokens = null;
  }

  armed(session) { return !!readGate(this.gate, session); }

  stopBelongs(signal, session) {
    return signal.session ? signal.session === session : this.armed(session) || this.crossed(session);
  }

  crossed(session) {
    const line = readWashLine(this.gate, session);
    return !!line && Number.isFinite(this.contextTokens) && this.contextTokens >= line.tokens;
  }

  remember(usage) {
    this.contextTokens = usage && Number.isFinite(usage.tokens) ? usage.tokens : null;
    return this.contextTokens;
  }
}

module.exports = {
  PiWashStop, PiWashStopReader, gateFile, lineFile, sessionChangeFile, readGate, readWashLine, signalFrom,
};
