'use strict';

// home-roster-push.js — which local roster rows go to home, and what happens
// when the push fails. The local roster itself (homeRoster.js, GET /api/roster)
// keeps every window: names resolve locally against the full set. Only the
// PUSHED copy is trimmed — a collected side window can only be woken while its
// parent thread is still open at home, and the server's roster has a hard cap
// (200 entries, whole push rejected on overflow), so past it the oldest
// collected sides are left out first and the live windows still get through.
//
// Thread rows arrive in two shapes (mousecrew home: `name`/status/`archived`;
// external home: `thread`/status). Both vocabularies are judged through the shared
// helpers in side-threads.js — the same words the resume/collect paths use.
// Neither home returns archived threads in a name query, so "not found" and
// "finished or archived" both mean unreachable — dropped either way.

const { threadFinished, threadArchived } = require('./side-threads');
const { normalizeThreadRow } = require('./side-briefing');
const HomeThreadProtocol = require('./HomeThreadProtocol');
const MouseRelayProjection = require('./mouse-relay-projection');

const THREADS_CACHE_MS = 60 * 1000;
const HOME_ROSTER_CAP = 200;

/**
 * Normalize a home thread-list payload into the set of OPEN thread names.
 * The unwrap and the per-row naming share the house vocabulary — openRows'
 * `Array.isArray : rows?.threads` and briefing's normalizeThreadRow — so a
 * mousecrew home (array of `name` rows) and external home (`{threads: [{thread}]}`)
 * read the same. Any other shape returns null (unreadable). Neither home
 * returns archived threads in a name query, so "not found" already means
 * finished-or-archived.
 */
function openThreadNames(payload) {
  const rows = Array.isArray(payload) ? payload : payload?.threads;
  if (!Array.isArray(rows)) return null;
  const open = new Set();
  for (const raw of rows) {
    const row = normalizeThreadRow(raw);
    if (!row) continue;
    if (threadFinished(row) || threadArchived(row)) continue;
    open.add(row.name);
  }
  return open;
}

/**
 * The rows that go to home this push.
 * `entries` are the home-roster rows (after stripping the local-only `window`
 * field); `open` is the open-thread set from openThreadNames, or null when the
 * thread list could not be read. Main rows and uncollected sides always go;
 * a collected side goes only while its parent thread is open. When `open` is
 * null every collected side is dropped — falling back to "push all" would
 * re-overflow the server's cap and take the live windows down with it.
 */
function selectPushRows(entries, open) {
  if (!Array.isArray(entries)) return [];
  return entries.filter(entry => {
    if (entry?.collected !== true) return true;
    if (open === null) return false;
    const thread = entry.thread;
    return typeof thread === 'string' && open.has(thread);
  });
}

/**
 * Fit the picked rows under home's cap without losing a live window: main rows
 * and uncollected sides always stay; collected sides are left out oldest-first
 * (the window list is in creation order). Live rows alone over the cap still go
 * out whole — home refuses them and the failure is reported as before.
 */
function fitRosterCap(rows, cap = HOME_ROSTER_CAP) {
  const collected = rows.filter(row => row.collected === true).length;
  const dropped = Math.min(Math.max(rows.length - cap, 0), collected);
  if (dropped === 0) return { rows, dropped };
  let skip = dropped;
  return { rows: rows.filter(row => row.collected !== true || skip-- <= 0), dropped };
}

/**
 * Owns the push loop's state: the last-pushed fingerprint, the thread-list
 * cache (each name expires after a minute, invalidated on reconnect), and the failure
 * reason dedup — warn when the reason changes, silent while it repeats, reset
 * on success.
 */
class RosterPusher {
  constructor({ get, request, group, snapshot, deviceId, say, isCurrent, authError, onFatal, manager }) {
    this._get = get;
    this._request = request;
    this._group = group;
    this._snapshot = snapshot;
    this._deviceId = deviceId;
    this._say = say;
    this._isCurrent = isCurrent;
    this._authError = authError;
    this._onFatal = onFatal;
    this.lastFingerprint = null;
    this.lastFailureReason = null;
    this.lastDropped = 0;
    this._threadsCache = new Map();
    this._threadsPending = null;
    this.origins = new Map();
    this._pushTail = Promise.resolve();
    this.manager = manager;
    this.relays = new MouseRelayProjection();
  }

  // A reconnect must push the whole roster again (the server copy is memory-
  // only) and must not reuse thread rows from the previous home connection.
  reset() {
    this.lastFingerprint = null;
    this.lastFailureReason = null;
    this.lastDropped = 0;
    this._threadsCache = new Map();
    this._threadsPending = null;
    this.origins.clear();
  }

  async _readThreads(controller, names) {
    const open = new Set();
    for (const path of HomeThreadProtocol.namesQueries(names)) {
      const batch = openThreadNames(await this._get(controller, path));
      if (batch === null) throw new Error('thread list returned an unreadable reply');
      for (const name of batch) open.add(name);
    }
    return open;
  }

  async _openThreads(controller, entries) {
    const now = Date.now();
    const names = [...new Set(entries.filter(entry => entry.collected === true)
      .map(entry => entry.thread).filter(name => typeof name === 'string' && name))];
    for (const [name, cached] of this._threadsCache) {
      if (now - cached.at >= THREADS_CACHE_MS) this._threadsCache.delete(name);
    }
    const missing = names.filter(name => !this._threadsCache.has(name));
    if (missing.length) {
      const cache = this._threadsCache;
      const pending = this._readThreads(controller, missing).catch(() => null);
      this._threadsPending = pending;
      const open = await pending;
      if (this._threadsPending === pending) {
        this._threadsPending = null;
        for (const name of missing) cache.set(name, { open: open === null ? null : open.has(name), at: now });
      }
      if (cache !== this._threadsCache || open === null) return null;
    }
    if (names.some(name => this._threadsCache.get(name).open === null)) return null;
    return new Set(names.filter(name => this._threadsCache.get(name).open));
  }

  _noteDropped(dropped) {
    if (dropped === this.lastDropped) return;
    this.lastDropped = dropped;
    if (dropped) this._say('warn', `名册超过 ${HOME_ROSTER_CAP} 条：收起的副窗少推 ${dropped} 扇（最早开的先不推），家里叫不到它们`);
  }

  relayFor(mouse) { return this.relays.read(mouse); }

  originFor(mouse) {
    const origin = this.origins.get(mouse);
    return origin ? { ...origin } : null;
  }

  refresh() {
    const current = this._snapshot();
    if (!current) { this.origins.clear(); return null; }
    return this.push(current.controller, current.windows, current.homeRoster, { refresh: true });
  }

  push(controller, windows, homeRoster, { refresh = false } = {}) {
    const pending = this._pushTail.then(() => this._push(controller, windows, homeRoster, refresh));
    this._pushTail = pending.catch(() => {});
    return pending;
  }

  async _push(controller, windows, homeRoster, refresh) {
    if (!this._isCurrent(controller)) return;
    let entries;
    try {
      const raw = homeRoster(windows).map(({ window: _window, ...entry }) => entry);
      // The thread read only matters while a collected side exists; an empty
      // set keeps the same "drop collected" verdict without the request.
      const open = raw.some(entry => entry.collected === true)
        ? await this._openThreads(controller, raw)
        : new Set();
      const fitted = fitRosterCap(selectPushRows(raw, open));
      entries = fitted.rows;
      this._noteDropped(fitted.dropped);
      const device = this._deviceId?.() ?? null;
      const body = device ? { device, entries } : { entries };
      const fingerprint = JSON.stringify(body);
      if (!refresh && fingerprint === this.lastFingerprint && Date.now() - this.relays.confirmedAt < 20000) return;
      this._group?.emit('roster', this._group.membership());
      const result = await this._request('post', '/api/group/roster', body);
      if (!this._isCurrent(controller)) return;
      const origins = new Map(Object.entries(result?.origins || {}).filter(([, origin]) => origin
        && typeof origin.workspaceId === 'string' && origin.workspaceId
        && (origin.device === null || (typeof origin.device === 'string' && origin.device))));
      const transferred = this.relays.update(result?.relays || {}, origins);
      this.origins = origins;
      this.manager?.companionActive?.()?.relayStop?.reconcile(transferred);
      this.lastFingerprint = fingerprint;
      this.lastFailureReason = null;
      if (Array.isArray(result?.rejected) && result.rejected.length) {
        const dropped = result.rejected.map(({ id, reason, clash }) => ({ id, reason,
          ...(clash !== undefined ? { clash } : {}) }));
        this._say('warn', `名册上报被拒 ${dropped.length} 条：${JSON.stringify(dropped)}`);
      }
      return result;
    } catch (error) {
      if (!this._isCurrent(controller)) return;
      this.origins.clear();
      if (this._authError(error)) { this._onFatal(controller, error); return; }
      const reason = error.upstreamError || error.code || error.message;
      if (reason !== this.lastFailureReason) {
        const count = entries === undefined ? '?' : entries.length;
        this._say('warn', `名册上报失败（${count} 条）：${reason}，稍后重试`);
        this.lastFailureReason = reason;
      }
    }
  }
}

module.exports = { RosterPusher, selectPushRows, fitRosterCap, openThreadNames, THREADS_CACHE_MS, HOME_ROSTER_CAP };
