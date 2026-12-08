const fs = require('node:fs');
const path = require('node:path');
const { capabilitiesFor } = require('./runner-capabilities');

const INTERJECTION_REMINDER = fs.readFileSync(
  path.join(__dirname, '../../kit/seat/home-interjection-message.md'), 'utf8',
).trim();
const FOLLOWUP_MESSAGE = fs.readFileSync(
  path.join(__dirname, '../../kit/seat/app-group-followup-message.md'), 'utf8',
).trim();
const RETRY_MS = 60_000;

class GroupInterjection {
  constructor({ manager, settings, say, followup, timers = globalThis, now = () => Date.now() }) {
    this.manager = manager;
    this.settings = settings;
    this.say = say;
    this.followup = followup;
    this.timers = timers;
    this.now = now;
    this.records = new Set();
    this.followups = new Map();
    this.destroyed = false;
  }

  track({ windowId, sender, message, freshness, groupTurn, reDispatch, immediateInterjection, onDelivered }) {
    const record = {
      windowId, sender, message, freshness, groupTurn, reDispatch, immediateInterjection, onDelivered,
      queuedAt: this.now(), timer: null, attempting: false,
      delivered: false, finished: false, attempts: 0, loggedFailure: false,
    };
    this.records.add(record);
    return record;
  }

  freshness(record) {
    if (record.delivered) return { skip: true, reason: 'app_group_interjected' };
    return this._originalFreshness(record);
  }

  _originalFreshness(record) {
    if (typeof record.freshness !== 'function') return null;
    let verdict;
    try { verdict = record.freshness(); }
    catch (error) {
      this.say('error', `freshness check threw, delivering anyway: ${error.message}`, {
        agent: record.windowId, kind: 'app-group-interjection',
      });
      return null;
    }
    if (verdict?.skip) this.finish(record);
    return verdict;
  }

  started(record) { this.finish(record); }

  queued(record) { this._consider(record); }

  finish(record) {
    if (!record || record.finished) return;
    record.finished = true;
    if (record.timer) this.timers.clearTimeout(record.timer);
    record.timer = null;
    this.records.delete(record);
  }

  destroy() {
    this.destroyed = true;
    for (const record of [...this.records]) this.finish(record);
    this.followups.clear();
  }

  _groupSettings() {
    try { return this.settings?.get('app') || null; }
    catch { return null; }
  }

  _consider(record) {
    if (this.destroyed || record.finished || record.attempting) return;
    if (this._originalFreshness(record)?.skip) return;
    const window = this.manager.get(record.windowId);
    if (!window || window.transport !== 'local' || capabilitiesFor(window.runner, window.acp?.provider).interjectMode === 'none') {
      this.finish(record);
      return;
    }
    if (record.immediateInterjection) {
      this._attempt(record, 'immediate');
      return;
    }
    const settings = this._groupSettings();
    if (!settings) {
      this._schedule(record, RETRY_MS);
      return;
    }
    const senderListed = record.sender !== 'system' && settings.senders.includes(record.sender);
    const fallbackDue = settings.fallbackMinutes !== null
      && this.now() - record.queuedAt >= settings.fallbackMinutes * 60_000;
    if (senderListed || fallbackDue) {
      this._attempt(record, senderListed ? 'sender-list' : 'fallback');
      return;
    }
    const untilFallback = settings.fallbackMinutes === null ? RETRY_MS
      : record.queuedAt + settings.fallbackMinutes * 60_000 - this.now();
    this._schedule(record, Math.min(RETRY_MS, Math.max(0, untilFallback)));
  }

  _schedule(record, delay) {
    if (this.destroyed || record.finished || record.timer) return;
    record.timer = this.timers.setTimeout(() => {
      record.timer = null;
      this._consider(record);
    }, delay);
    record.timer?.unref?.();
  }

  _retry(record) {
    record.attempting = false;
    if (!record.finished) this._schedule(record, RETRY_MS);
  }

  _attempt(record, reason) {
    record.attempting = true;
    const firstAttempt = record.attempts === 0;
    record.attempts += 1;
    const logFailure = (status) => {
      if (firstAttempt || record.loggedFailure) return;
      record.loggedFailure = true;
      this._log(record, reason, status);
    };
    let runtime;
    try { runtime = this.manager.runtime(record.windowId); }
    catch {
      logFailure('unavailable');
      this._retry(record);
      return;
    }
    if (record.groupTurn && runtime.currentJob?.opts?.groupTurn === record.groupTurn) {
      this.finish(record);
      return;
    }
    const currentTurnIsAppGroup = () => runtime.currentTurnIsAppGroup?.() === true;
    let statusLogged = false;
    const noteStatus = (status) => {
      if (statusLogged) return;
      statusLogged = true;
      if (status === 'delivered') { this._log(record, reason, status); return; }
      logFailure(status);
    };
    let work;
    try {
      work = runtime.interject(`${INTERJECTION_REMINDER}\n\n${record.message}`, {
        source: 'app-group', caller: 'group:app', groupTurn: record.groupTurn,
        freshness: () => ({ skip: true, reason: 'app_group_interjection_copy' }),
        onInterjectionStatus: (status, localSessionId, _followup, turnId) => {
          if (status === 'delivered') {
            noteStatus('delivered');
            this._delivered(record, currentTurnIsAppGroup(), localSessionId, turnId);
            return;
          }
          noteStatus(status);
          if (status === 'undelivered' || status === 'requeued') this._retry(record);
        },
      });
    } catch {
      noteStatus('error');
      this._retry(record);
      return;
    }
    if (!work) {
      noteStatus('unavailable');
      this._retry(record);
      return;
    }
    Promise.resolve(work).then((result) => {
      if (result?.delivered) {
        noteStatus('delivered');
        this._delivered(record, currentTurnIsAppGroup(), result.localSessionId, result.turnId);
      } else if (!statusLogged) {
        noteStatus(result?.status || 'undelivered');
        this._retry(record);
      }
    }, () => {
      noteStatus('error');
      this._retry(record);
    });
  }

  _delivered(record, appGroupTurn, localSessionId = null, turnId = null) {
    if (record.delivered || record.finished) return;
    record.delivered = true;
    try { record.onDelivered?.(localSessionId, turnId); }
    catch (error) {
      this.say('warn', `App 群插话起轮标记失败: ${error.message}`, {
        agent: record.windowId, kind: 'app-group-interjection',
      });
    }
    this.finish(record);
    if (!appGroupTurn) this._queueFollowup(record.windowId, record.reDispatch);
  }

  _queueFollowup(windowId, reDispatch) {
    if (typeof this.followup !== 'function') return;
    const existing = this.followups.get(windowId);
    if (existing) {
      if (reDispatch === false) existing.reDispatch = false;
      return;
    }
    const entry = { reDispatch: reDispatch !== false, pending: null };
    const pending = Promise.resolve().then(() => (
      this.followup(windowId, FOLLOWUP_MESSAGE, () => entry.reDispatch)
    ));
    entry.pending = pending;
    this.followups.set(windowId, entry);
    pending.catch(() => {
      this.say('warn', 'App 群补轮投递失败', { agent: windowId, kind: 'app-group-interjection' });
    }).finally(() => {
      if (this.followups.get(windowId) === entry) this.followups.delete(windowId);
    });
  }

  _log(record, mode, status) {
    this.say(status === 'delivered' ? 'info' : 'warn', JSON.stringify({
      window: record.windowId,
      count: 1,
      mode,
      waitedMs: Math.max(0, this.now() - record.queuedAt),
      status,
    }), { agent: record.windowId, kind: 'app-group-interjection' });
  }
}

module.exports = GroupInterjection;
