const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const HomeConnection = require('./HomeConnection');
const { fingerprint } = require('./sidecar-core');
const groupAttachments = require('./home-group-attachments');

// Opaque base64url cursor minted by the mousecrew home's pager; long enough to
// hold its JSON payload, short enough to keep junk from leaving the box.
const CURSOR_SHAPE = /^[A-Za-z0-9_-]{16,512}$/;

// Trigger line for the hold below, not a hard cap. The working cap is 500;
// while a fetch for the newest page keeps failing the view holds rows past it
// so the entry row is never dropped. Two caps of slack covers bursts between
// fetches; a hold that still crosses it means the home is not answering
// history, so the view hands the page to the bridge's real
// disconnect-reconnect (the same path a failed poll takes). The batch being
// handled when the line is crossed still lands, so the hold can sit a little
// past it; after the disconnect no live row enters, and rows the inbox has
// already seen are never dropped just to get back under it.
const HOLD_BOUND = 1000;

// The snapshot answers only the newest page; older rows are reached by paging
// /api/home-group/history — the snapshot must stay bounded no matter how far
// the held rows grow.
const SNAPSHOT_ROWS = 200;

class HomeGroupView extends EventEmitter {
  constructor({ config, kind, senderNames, connected, post, download, say, get, normalize, getRoster, onOverflow }) {
    super();
    this.config = config;
    // Which home this page faces: a mousecrew home has exactly one group and
    // its rows carry no reliable room, so every row belongs to this page; any
    // other kind (or an unknown one) is still filtered by the configured room.
    this.kind = kind;
    this.senderNames = senderNames || {};
    this.connected = connected;
    this.post = post;
    this.download = download;
    this.say = say;
    this.get = get;
    this.normalize = normalize;
    this.getRoster = getRoster;
    this.messages = [];
    this.pending = [];
    this._snapshotQueued = false;
    // The mousecrew home's pager honors only its own opaque cursors. The paging
    // entry must always name the oldest row still shown: it is set from the
    // first backfill (the page this.messages starts from) and re-anchored to
    // the newest backfill page's boundary when a landing backfill collects the
    // hold past the cap.
    this.olderCursor = null;
    this._entryFirstId = null;
    this._latestPage = null;
    this._healing = false;
    // After a failed fetch for the newest page, do not fire one per incoming
    // row: hold off until any backfill lands, then fetch normally again.
    this._healPaused = false;
    // The hold hit HOLD_BOUND and the bridge was told (once per stay above
    // the bound); _reanchor re-arms it whenever the view is back at or below
    // the bound, whichever road shrank it, so the next overflow tells again.
    this._overflowNotified = false;
    this.onOverflow = onOverflow || (() => {});
    // Bumped by the bridge on every real disconnect: a fetch answered from
    // before it is not recovery and must not touch the view.
    this._generation = 0;
  }

  noteDisconnect() { this._generation += 1; }

  // Every backfill refreshes the newest page's boundary and clears the fetch
  // pause. Only the first one — before any row is kept — sets the entry. A
  // landing backfill collects the hold right away: past the cap the kept rows
  // re-anchor to its boundary. The page's rows never enter the view here —
  // they arrive through the inbox road. Other home kinds page by numeric row
  // id and never call this.
  noteHistoryPage(payload) {
    if (this.kind !== 'mousecrew' || !payload || typeof payload !== 'object'
      || !('older' in payload)) return;
    const first = Array.isArray(payload.messages) ? payload.messages[0] : null;
    this._latestPage = first && Number.isInteger(first.id)
      ? { firstId: first.id, ts: first.ts,
          older: typeof payload.older === 'string' && payload.older ? payload.older : null }
      : null;
    this._healPaused = false;
    if (this.messages.length === 0) {
      this.olderCursor = this._latestPage?.older ?? null;
      this._entryFirstId = this._latestPage?.firstId ?? null;
      return;
    }
    if (this._entryFirstId === this._latestPage?.firstId && this.olderCursor !== this._latestPage.older) {
      this.olderCursor = this._latestPage.older;
      this._publishSnapshot();
    }
    if (this._entryFirstId !== this.messages[0]?.homeMessageId) this._reanchor();
    if (this.messages.length > 500) this._reanchor();
  }

  // Move the kept rows and the entry forward to the newest page boundary. A
  // landing page may only drop view rows provably older than its first row —
  // never newer ones, and never a row without a home row number. A row that
  // sat in front of the page's first row yet is newer than it is the late row
  // of a reconnect gap: dropping it would leave the stretch between
  // them neither shown nor reachable from the entry. When the first row is not
  // in view and every kept row is older than it, the whole hold is older and is
  // dropped instead, so its rows can arrive through the inbox road exactly
  // once; if some kept row is newer, nothing moves (a gap in view is not proof
  // that the hold is older). Rows dropped either way stay reachable by paging
  // back from the entry. Age follows the home's stored timestamp and row number.
  _reanchor() {
    const page = this._latestPage;
    if (!page || typeof page.ts !== 'string') return;
    const boundary = [page.ts, page.firstId];
    const atOrAfter = item => {
      const key = this._orderKey(item);
      return key == null || HomeGroupView._compareKeys(key, boundary) >= 0;
    };
    const index = this.messages.findIndex(item => item.homeMessageId === page.firstId);
    if (index > 0) {
      this.messages = this.messages.filter(atOrAfter);
    } else if (index < 0) {
      if (!this.messages.length || this.messages.some(atOrAfter)) return;
      this.messages = [];
    }
    this.olderCursor = page.older;
    this._entryFirstId = page.firstId;
    if (this.messages.length <= HOLD_BOUND) this._overflowNotified = false;
  }

  membership() {
    const roster = this.getRoster();
    const names = new Set(roster.map(entry => entry.name));
    return { members: this.config.members.filter(name => !names.has(name)), roster };
  }

  snapshot() {
    if (this.messages.length <= SNAPSHOT_ROWS) {
      const anchor = this.messages.find(row => row.before != null);
      return { enabled: true, kind: this.kind, connected: this.connected(), name: this.config.name,
        ...this.membership(), messages: this.messages,
        older: this.kind === 'mousecrew' ? this.olderCursor : anchor ? anchor.before : null };
    }
    return { enabled: true, kind: this.kind, connected: this.connected(), name: this.config.name,
      ...this.membership(), ...this._pagedSnapshot() };
  }

  // The order a row carries for picking the snapshot page — the same order
  // the home itself pages history by. A mousecrew home pages by its own
  // timestamp first and the row number on ties (message-history.js orders by
  // ts DESC, id DESC, comparing the stored text), so the key is the pair
  // (home timestamp, row number); any other home numbers its rows and its
  // pushed rows carry no home timestamp, so the key is the row number alone.
  // A row counts as ordered only when every piece of the key is there:
  // row number, its own paging cursor, and — for a mousecrew home — the
  // home's timestamp. Anything missing a piece rides along unnumbered.
  _orderKey(row) {
    if (this.kind === 'mousecrew') {
      if (row.homeMessageId == null || row.before == null || row.homeTs == null) return null;
      return [row.homeTs, row.homeMessageId];
    }
    if (row.homeMessageId == null || row.before == null) return null;
    return row.homeMessageId;
  }

  static _compareKeys(a, b) {
    if (Array.isArray(a)) {
      // Timestamps compare as the stored text, the way the home's SQLite
      // compares them — never parsed into dates: differently shaped strings
      // ("…:27Z" vs "…:27.500Z") order differently under the two readings.
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      return a[1] - b[1];
    }
    return a - b;
  }

  _pagedSnapshot() {
    const rows = this.messages;
    // Rows are held in arrival order, but paging back follows the home's own
    // order, so the page is picked by that order alone, never by position:
    // rows are never dropped just because a row ordered before them arrived
    // later — only rows ordered below the batch sit out, and those come back
    // in their position when paging back. A rider joins only when it arrived
    // after the batch's earliest row (rows the home never stored can never be
    // paged back to, so earlier ones are left out entirely).
    const batchKeys = rows.map((row, index) => ({ key: this._orderKey(row), index }))
      .filter(entry => entry.key != null);
    if (!batchKeys.length) {
      return { messages: rows.slice(-SNAPSHOT_ROWS), older: null };
    }
    const ranked = batchKeys.map(entry => entry.key)
      .sort((a, b) => HomeGroupView._compareKeys(a, b))
      .slice(-SNAPSHOT_ROWS);
    // Keys are unique across rows — a mousecrew key ends in the row number,
    // other keys are the row number itself — so membership by key and
    // membership by row agree.
    const keySet = new Set(ranked.map(key => JSON.stringify(key)));
    const inTop = key => key != null && keySet.has(JSON.stringify(key));
    const pick = () => {
      const headIndex = rows.findIndex(row => inTop(this._orderKey(row)));
      return rows.filter((row, index) => {
        const key = this._orderKey(row);
        if (key != null) return inTop(key);
        return index > headIndex;
      });
    };
    let page = pick();
    // Past the cap, the batch gives up its smallest-ordered row one at a
    // time — paging back reaches those exactly once below the new page
    // minimum — and riders that arrived before the batch's new earliest row
    // leave with it. Down to a single batch row, the cap is filled with the
    // newest riders instead: that row is the page's only anchor into history
    // and never leaves.
    while (page.length > SNAPSHOT_ROWS) {
      const batchRows = page.filter(row => this._orderKey(row) != null);
      if (batchRows.length <= 1) {
        const anchor = batchRows[0];
        if (!anchor) {
          page = page.slice(-SNAPSHOT_ROWS);
          break;
        }
        const riders = page.filter(row => row !== anchor).slice(-(SNAPSHOT_ROWS - 1));
        const keep = new Set([anchor, ...riders]);
        page = page.filter(row => keep.has(row));
        break;
      }
      const smallest = batchRows.reduce((low, row) =>
        HomeGroupView._compareKeys(this._orderKey(row), this._orderKey(low)) < 0 ? row : low);
      keySet.delete(JSON.stringify(this._orderKey(smallest)));
      page = pick();
    }
    const anchoredInPage = page.filter(row => this._orderKey(row) != null);
    const smallest = anchoredInPage.length
      ? anchoredInPage.reduce((low, row) =>
          HomeGroupView._compareKeys(this._orderKey(row), this._orderKey(low)) < 0 ? row : low)
      : null;
    return { messages: page, older: smallest ? smallest.before : null };
  }

  // A row's own paging cursor. A mousecrew home mints one per row and it is
  // carried through untouched; any other home pages by row id, so its cursor is
  // that number as a string — written here once, for both the entry and every
  // row. A row the home did not store has neither.
  _rowCursor(message) {
    if (this.kind === 'mousecrew') {
      return typeof message.before === 'string' && message.before ? message.before : null;
    }
    return message.homeMessageId != null ? String(message.homeMessageId) : null;
  }

  _row(message, source, receivedAt) {
    const configuredName = Object.hasOwn(this.senderNames, message.sender) ? this.senderNames[message.sender] : null;
    return { id: randomUUID(), sender: message.sender,
      displayName: message.displayName || configuredName || message.sender,
      content: message.content, time: source === 'history' ? (message.ts ?? null) : new Date(receivedAt).toISOString(),
      timeSource: source === 'history' ? 'home' : 'local', system: message.sender === 'system',
      attachments: this.kind === 'mousecrew' ? groupAttachments.project(message.attachments)
        : (Array.isArray(message.attachments) ? message.attachments : [])
          .filter(item => HomeConnection.isUploadPath(item?.url))
          .map(item => ({ name: String(item.name || item.url.split('/').pop()).slice(0, 120), url: item.url })),
      orderRef: message.orderRef, homeMessageId: message.homeMessageId ?? null,
      before: this._rowCursor(message) };
  }

  // The home's own timestamp for this row, remembered apart from the wire
  // shape: snapshot rows answer exactly the fields they always have, but the
  // mousecrew home pages by (its timestamp, row number), so picking that
  // page needs it. Non-enumerable keeps it out of JSON and off the wire.
  _noteHomeTime(row, message) {
    Object.defineProperty(row, 'homeTs', {
      value: typeof message.ts === 'string' ? message.ts : null,
      enumerable: false, writable: true, configurable: true,
    });
  }

  append(message, source, receivedAt) {
    if (this.kind !== 'mousecrew' && message.room !== this.config.room) return;
    this.prune();
    const row = this._row(message, source, receivedAt);
    if (!row.system && (source === 'history' || message.role === 'user')) {
      const index = this.pending.findIndex(item => item.message === message.content);
      if (index >= 0) row.clientMessageId = this.pending.splice(index, 1)[0].clientMessageId;
    }
    if (this.kind === 'mousecrew') this._noteHomeTime(row, message);
    const reordered = this._insert(row, source);
    if (this.messages.length > 500) this._trimToCap();
    if (reordered) this._publishSnapshot();
    else this.emit('message', row);
  }

  _insert(row, source) {
    const key = this.kind === 'mousecrew' && source === 'history' ? this._orderKey(row) : null;
    const index = key == null ? -1 : this.messages.findIndex(item => {
      const current = this._orderKey(item);
      return current != null && HomeGroupView._compareKeys(current, key) > 0;
    });
    if (index < 0) { this.messages.push(row); return false; }
    this.messages.splice(index, 0, row);
    this._reanchor();
    return true;
  }

  _publishSnapshot() {
    // One history page can prepend 200 rows; avoid streaming 200 full snapshots.
    if (this._snapshotQueued) return;
    this._snapshotQueued = true;
    setImmediate(() => {
      this._snapshotQueued = false;
      if (this.listenerCount('snapshot')) this.emit('snapshot', this.snapshot());
    });
  }

  // The cap never drops the row the entry names: dropping it would orphan
  // the home-issued cursor. Re-anchor to the newest page boundary first, then
  // hold whatever is left — with or without an entry yet (an empty home has
  // none until a backfill lands) — and fetch for a fresher boundary right
  // away. The hold has a trigger line (HOLD_BOUND): crossing it tells the
  // bridge once per stay above it, and the bridge takes its real
  // disconnect-reconnect path (live stops, the display
  // follows the real connection, a backfill on reconnect collects the
  // hold). Other home kinds page by row id and simply drop.
  _trimToCap() {
    if (this.kind !== 'mousecrew') {
      if (this.messages.length > 500) this.messages.shift();
      return;
    }
    this._reanchor();
    if (this.messages.length <= 500) return;
    if (this.messages.length > HOLD_BOUND) {
      if (!this._overflowNotified) {
        this._overflowNotified = true;
        this.onOverflow();
      }
      return;
    }
    this._healEntry();
  }

  // The hold above must not grow without limit: fetch the newest page so the
  // entry can move to its boundary. Same URL the poll uses; the cursor comes
  // from the home's answer alone. One fetch in flight at a time; a failure
  // pauses fetches until any backfill lands (the poll is the backstop), then
  // the next trip past the cap fetches normally again. An answer that comes
  // back from before a real disconnect is not recovery: it is dropped
  // without touching the view.
  _healEntry() {
    if (this._healing || this._healPaused) return;
    this._healing = true;
    const generation = this._generation;
    this.get('/api/group/history?room=all&limit=200&paged=1')
      .then(payload => {
        this._healing = false;
        if (generation !== this._generation) return;
        this.noteHistoryPage(payload);
      })
      .catch(() => { this._healing = false; this._healPaused = true; });
  }

  // One page of history older than `before`, straight from the server. Pages
  // never join this.messages or emit — the caller (the app route, then the
  // interface) holds and stitches them.
  async pageOlder(before, limit = 200) {
    // The cursor shape is the home's protocol, not this side's choice: a
    // mousecrew home issues opaque base64url cursors, any other home numbers
    // its rows. A malformed one is rejected here, before it leaves the box.
    const shapeOk = this.kind === 'mousecrew' ? CURSOR_SHAPE.test(before) : /^[1-9]\d*$/.test(before);
    if (!shapeOk) throw Object.assign(new Error('invalid_before'), { code: 'invalid_before' });
    const capped = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 200);
    const endpoint = `/api/group/history?room=${encodeURIComponent(this.config.room)}&limit=${capped}&paged=1&before=${encodeURIComponent(before)}`;
    const payload = await this.get(endpoint);
    if (!payload || typeof payload !== 'object' || !('older' in payload)) {
      throw Object.assign(new Error('home_paging_unsupported'), { code: 'home_paging_unsupported' });
    }
    const rows = Array.isArray(payload.messages) ? payload.messages : [];
    const messages = [];
    for (const row of rows) {
      const message = this.normalize(row);
      if (!message || (this.kind !== 'mousecrew' && message.room !== this.config.room)) continue;
      messages.push(this._row(message, 'history', null));
    }
    return { messages, older: payload.older };
  }

  async send(message, clientMessageId, attachments) {
    if (!this.connected()) throw Object.assign(new Error('disconnected'), { code: 'disconnected' });
    this.prune();
    if (this.pending.some(item => item.clientMessageId === clientMessageId)) {
      throw Object.assign(new Error('duplicate_client_message_id'), { code: 'duplicate_client_message_id' });
    }
    if (this.pending.length >= 200) throw Object.assign(new Error('too_many_pending'), { code: 'too_many_pending' });
    const pending = { message, clientMessageId, expires: this.kind === 'mousecrew' ? Infinity : Date.now() + 60000 };
    this.pending.push(pending);
    this.say('info', JSON.stringify({ length: message.length, fingerprint: fingerprint(message) }), { kind: 'home-group-send' });
    try {
      await this.post({ message, room: this.config.room, ...(this.kind === 'mousecrew' && attachments?.length ? { attachments } : {}) });
      return { ok: true, clientMessageId };
    } catch (error) {
      if (error.statusCode) {
        this.pending = this.pending.filter(item => item !== pending);
        if (this.connected()) this.say('warn', JSON.stringify({ statusCode: error.statusCode, length: message.length }), { kind: 'home-group-send' });
      }
      throw error;
    } finally {
      if (this.kind === 'mousecrew') pending.expires = Date.now() + 60000;
    }
  }

  prune() {
    const now = Date.now();
    this.pending = this.pending.filter(item => item.expires > now);
  }
}

module.exports = HomeGroupView;
module.exports.SNAPSHOT_ROWS = SNAPSHOT_ROWS;
