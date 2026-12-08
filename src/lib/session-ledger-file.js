const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { createSay } = require('./logbook');
const { supportsSession } = require('./runners');

const dailyWrites = new Map();

function contentIdentity({ updatedAt, ...content }) {
  return JSON.stringify(content);
}

function storedCompactions(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function storedWashFailure(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.reason !== 'string'
      || !value.reason || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))
      || !['tokens', 'compactions'].includes(value.by)
      || !['prewrite_failed', 'fallback_running', 'fallback_failed', 'retrying'].includes(value.stage)) return null;
  return { reason: value.reason, detail: typeof value.detail === 'string' ? value.detail : null,
    at: new Date(value.at).toISOString(), current: Number.isFinite(value.current) ? value.current : null,
    limit: Number.isFinite(value.limit) ? value.limit : null, by: value.by, stage: value.stage,
    ...(typeof value.fallbackReason === 'string' ? { fallbackReason: value.fallbackReason } : {}) };
}

function currentSessionEntry(session) {
  const localSessionId = typeof session.localSessionId === 'string' && session.localSessionId
    ? session.localSessionId : null;
  const sessionId = typeof session.sessionId === 'string' && session.sessionId ? session.sessionId : null;
  return (Array.isArray(session.sessions) ? session.sessions : []).find(entry => entry
    && typeof entry === 'object' && (localSessionId
      ? entry.localSessionId === localSessionId : sessionId && entry.sessionId === sessionId)) || null;
}

function currentSessionCompactions(session, runner) {
  const sessionId = session.sessionId || null;
  const localSessionId = typeof session.localSessionId === 'string' && session.localSessionId
    ? session.localSessionId
    : null;
  const compactions = storedCompactions(session.compactions);

  const seen = new Set();
  for (const entry of (Array.isArray(session.sessions) ? session.sessions : [])) {
    if (!entry || typeof entry !== 'object') continue;
    const entrySessionId = typeof entry.sessionId === 'string' && entry.sessionId
      ? entry.sessionId
      : null;
    const entryLocalSessionId = typeof entry.localSessionId === 'string' && entry.localSessionId
      ? entry.localSessionId
      : null;
    const key = entryLocalSessionId || entrySessionId;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const current = localSessionId
      ? entryLocalSessionId === localSessionId
      : entrySessionId === sessionId;
    if (!current) continue;
    const entryRunner = supportsSession(entry.runner, 'resume') ? entry.runner : runner;
    return entryRunner === runner ? storedCompactions(entry.compactions) : 0;
  }
  return compactions;
}

class SessionLedgerFile {
  constructor(filePath, say) {
    this.filePath = filePath;
    this.say = say || createSay({ agent: path.basename(filePath, '.json').slice('session_'.length), kind: 'runtime' });
    this.writeBlocked = false;
    this.revision = 0;
    this.pending = null;
    this.writing = null;
    this.failed = false;
    this.saved = undefined;
  }

  read() {
    return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
  }

  readForLoad() {
    let raw, reason;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      reason = error.code;
    }
    if (!reason) {
      let stored;
      try { stored = JSON.parse(raw); } catch { reason = 'invalid-json'; }
      if (!reason) {
        if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored;
        reason = 'not-object';
      }
    }
    const base = `${this.filePath}.corrupt-${Date.now()}`;
    let backup = base, suffix = 0;
    while (fs.existsSync(backup)) backup = `${base}-${++suffix}`;
    let outcome = 'archived';
    try {
      fs.renameSync(this.filePath, backup);
    } catch (error) {
      this.writeBlocked = true;
      outcome = `archive-failed ${error.code}`;
    }
    this.say('error', `session ledger ${reason}: ${outcome} ${path.basename(backup)}`);
    return null;
  }

  rememberLoaded(value) {
    if (!this.failed && this.saved === undefined) this.saved = contentIdentity(value);
    return true;
  }

  writeForArchive(value) {
    return this.writeBlocked ? false : this.writeIfChanged(value);
  }

  writeIfChanged(value) {
    if (contentIdentity(value) !== this.saved) return this.write(value);
    this.revision++;
    this.pending = null;
    this.failed = false;
    return true;
  }

  write(value) {
    try {
      this._writeSync(value);
      this.revision++;
      this.pending = null;
      this.failed = false;
      this.saved = contentIdentity(value);
      return true;
    } catch (error) {
      this.failed = error;
      throw error;
    }
  }

  writeLater(value) {
    if (this.writeBlocked) throw new Error('session ledger archive failed; writes blocked');
    this.pending = { revision: ++this.revision, content: JSON.stringify(value, null, 2), identity: contentIdentity(value) };
    this.failed = false;
    if (!this.writing) {
      this.writing = this._drain(dailyWrites.get(this.filePath));
      dailyWrites.set(this.filePath, this.writing);
    }
    return true;
  }

  async _drain(previous) {
    await previous;
    while (this.pending) {
      const snapshot = this.pending;
      this.pending = null;
      try { await this._writeLater(snapshot); }
      catch (error) {
        if (snapshot.revision === this.revision) this.failed = error;
        this.say('error', `session save failed: ${error.message}`);
      }
    }
    if (dailyWrites.get(this.filePath) === this.writing) dailyWrites.delete(this.filePath);
    this.writing = null;
    return !this.failed;
  }

  async _writeLater(snapshot) {
    const temporary = `${this.filePath}.tmp-${randomUUID()}`;
    let handle;
    try {
      await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
      let mode = 0o600;
      try { mode &= (await fs.promises.stat(this.filePath)).mode; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (snapshot.revision !== this.revision) return;
      handle = await fs.promises.open(temporary, 'wx', mode);
      await handle.writeFile(snapshot.content);
      await handle.sync();
      const closing = handle;
      handle = undefined;
      await closing.close();
      if (snapshot.revision === this.revision) {
        fs.renameSync(temporary, this.filePath);
        this.saved = snapshot.identity;
        this.failed = false;
      }
    } finally {
      if (handle) { try { await handle.close(); } catch {} }
      try { await fs.promises.unlink(temporary); } catch {}
    }
  }

  saveFailure() { return this.failed || null; }

  flush() {
    return dailyWrites.get(this.filePath) || this.writing || Promise.resolve(!this.failed);
  }

  _writeSync(value) {
    if (this.writeBlocked) throw new Error('session ledger archive failed; writes blocked');
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    let mode = 0o600;
    try { mode &= fs.statSync(this.filePath).mode; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temporary = `${this.filePath}.tmp-${randomUUID()}`;
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', mode);
      fs.writeFileSync(fd, JSON.stringify(value, null, 2));
      fs.fsyncSync(fd);
      const closing = fd;
      fd = undefined;
      fs.closeSync(closing);
      fs.renameSync(temporary, this.filePath);
    } catch (error) {
      if (fd !== undefined) {
        const closing = fd;
        fd = undefined;
        try { fs.closeSync(closing); } catch {}
      }
      throw error;
    } finally {
      try { fs.unlinkSync(temporary); } catch {}
    }
  }
}

function readPersistedSessionStatus(sessionFile, runner) {
  try {
    const file = new SessionLedgerFile(sessionFile);
    const stored = file.read();
    let washFailure = storedWashFailure(currentSessionEntry(stored)?.washFailure);
    if (washFailure && washFailure.stage !== 'fallback_failed') {
      washFailure = { ...washFailure, stage: 'fallback_failed', fallbackReason: 'backend_restart' };
    }
    return { compactions: currentSessionCompactions(stored, runner), washFailure };
  } catch {
    return { compactions: 0, washFailure: null };
  }
}

module.exports = {
  SessionLedgerFile,
  currentSessionEntry,
  currentSessionCompactions,
  readPersistedSessionStatus,
  storedCompactions,
  storedWashFailure,
};
