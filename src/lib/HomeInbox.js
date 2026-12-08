const normalizeHomeGroup = require('./normalizeHomeGroup');
const homeOrderReference = require('./homeOrderReference');
const homeTargets = require('./homeTargets');
const HomeInboxReceipts = require('./HomeInboxReceipts');
const { fingerprint } = require('./sidecar-core');

// 待拍板回复带着「第几号、那条线」；形状不对就当平常私聊（不带 ask）。
function askOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!Number.isInteger(value.id)) return null;
  if (typeof value.thread !== 'string' || !value.thread.trim()) return null;
  return { id: value.id, thread: value.thread };
}

class HomeInbox {
  constructor({ getWindows, observe, baselineMessage, senderNames = {}, orderPrefixes = [], say = null,
    refreshPrefixes = null, onFailure = null }) {
    this.getWindows = getWindows;
    this.observe = observe;
    this.baselineMessage = baselineMessage;
    this.senderNames = senderNames;
    this.orderPrefixes = orderPrefixes;
    this.say = say;
    this.refreshPrefixes = refreshPrefixes;
    this.onFailure = onFailure;
    this.baselineCount = null;
    this.groupSeen = new Set();
    this.dmSeen = new Set();
    this.receipts = new HomeInboxReceipts(getWindows, say);
    this.unpaired = { sse: [], history: [] };
    // History keys handed to the queue but not yet landed: the home sends the same row
    // again on the next poll, and a copy that lands while the first one is still waiting
    // must not be taken twice. Cleared when it lands or fails, so a failed line can still
    // be recovered from a later copy.
    this.inFlight = new Set();
    this.liveSequence = 0;
    this.queue = Promise.resolve();
    this.naming = null;
    this.queued = 0;
    this.reading = null;
    this.readSeq = 0;
  }

  history(rows) {
    if (!Array.isArray(rows)) throw Object.assign(new Error('invalid_history'), { code: 'invalid_history' });
    const baseline = this.baselineCount === null;
    for (const row of rows) {
      const message = normalizeHomeGroup(row, 'history', this.orderPrefixes);
      if (!message) continue;
      if (baseline) {
        if (!this.groupSeen.has(message.key)) this.baselineMessage(message);
        this._remember(this.groupSeen, message.key);
      } else this._group(row, message, 'history');
    }
    if (baseline) this.baselineCount = rows.length;
    return baseline;
  }

  group(event) {
    const message = normalizeHomeGroup(event, 'sse', this.orderPrefixes);
    if (message) this._group(event, message, 'sse');
  }

  dm(event) {
    if (event?.type !== 'dm' || typeof event.dmId !== 'string' || !event.dmId
        || typeof event.content !== 'string') return;
    const { windowTargets, mouseTargets } = homeTargets.resolve(this.getWindows(), event, 'dm');
    const targets = [...new Set([...mouseTargets, ...windowTargets])];
    const inFlightKey = `dm:${event.dmId}`;
    if (!targets.length || this.dmSeen.has(event.dmId) || this.inFlight.has(inFlightKey)) return;
    const configuredName = Object.hasOwn(this.senderNames, event.sender) ? this.senderNames[event.sender] : null;
    const ask = askOf(event.ask);
    this.inFlight.add(inFlightKey);
    let observing;
    try { observing = this.receipts.receive(inFlightKey, { kind: 'dm', sender: String(event.sender || ''), room: 'dm',
      length: event.content.length, fingerprint: fingerprint(event.dmId), targets,
      windowTargets, mouseTargets,
      message: { dmId: event.dmId, sender: String(configuredName || event.displayName || event.sender || '?'),
        target: event.target, content: event.content, attachments: event.attachments,
        ...(Number.isSafeInteger(event.homeMessageId) && event.homeMessageId > 0 ? { homeMessageId: event.homeMessageId } : {}),
        ...(typeof event.homeScope === 'string' && /^[a-f0-9]{32}$/.test(event.homeScope) ? { homeScope: event.homeScope } : {}),
        ...(ask ? { ask } : {}) } }, (record, acknowledge) => this.observe(record, part => {
      const first = acknowledge(part);
      this.onDmReceived?.(event, part.targets);
      return first;
    })); }
    catch (error) { this.inFlight.delete(inFlightKey); throw error; }
    const landed = complete => {
      this.inFlight.delete(inFlightKey);
      if (complete !== false) this._remember(this.dmSeen, event.dmId);
    };
    if (!observing?.then) return landed(observing);
    return observing.then(landed).catch(error => { this.inFlight.delete(inFlightKey); this._fail(error); });
  }

  // Which order a message is about decides where it goes, so this part has to keep
  // its order. The seen sets and the sse/history pairing below stay synchronous —
  // they are what keeps one home message from being taken twice; only handing the
  // message on is queued, because an unread prefix first has to read the table again.
  _group(row, message, source) {
    if (source === 'history' && (this.groupSeen.has(message.key) || this.inFlight.has(message.key))) return;
    const now = Date.now();
    for (const side of ['sse', 'history']) {
      this.unpaired[side] = this.unpaired[side].filter(item => item.expires > now);
    }
    const opposite = this.unpaired[source === 'sse' ? 'history' : 'sse'];
    const sameContent = item => item.key === message.matchKey;
    const exact = message.homeMessageId === null ? -1
      : opposite.findIndex(item => sameContent(item) && item.homeMessageId === message.homeMessageId);
    const match = exact >= 0 ? exact : opposite.findIndex(item => sameContent(item)
      && (message.homeMessageId === null || item.homeMessageId === null));
    if (match >= 0) {
      // The copy that got here first may still be sitting in the queue: this one is not
      // seen until that hand-over really lands, or a line that failed is lost for good.
      const paired = opposite.splice(match, 1)[0];
      if (source === 'history') this._seen(paired, message.key);
      return;
    }
    const key = source === 'history' ? message.key : fingerprint('sse', ++this.liveSequence, message.matchKey);
    this._hand(row, message, source, key, now);
  }

  _hand(row, message, source, key, now) {
    // The read this line waits on: its own (asked only when nothing is reading yet), or
    // the one already running — one table read serves every line waiting behind it.
    const read = this._read(row, message);
    const pair = this._pair(source, message, now, true);
    if (source === 'history') this.inFlight.add(message.key);
    let work;
    try {
      const name = () => this._handNow(row, message, source, key, read, read ? 1 : 0);
      const named = this.naming ? this.naming.then(name) : name();
      if (named?.then) {
        const tail = named.then(() => {}, () => {});
        this.naming = tail;
        tail.then(() => {
          if (this.naming === tail) { this.naming = null; this.reading = null; }
        });
        work = named.then(ready => ready && this._land(ready, source, key, now, pair));
      } else work = named && this._land(named, source, key, now, pair);
    } catch (error) {
      this._drop(pair);
      this._unpair(source, pair);
      this.inFlight.delete(message.key);
      throw error;
    }
    if (!work?.then) return;
    this.queued += 1;
    const pending = work
      // A throw here used to surface inside the socket callback: report it and keep
      // taking messages; a line that never landed stays unseen for history to recover.
      .catch(error => {
        this._drop(pair);
        this._unpair(source, pair);
        this.inFlight.delete(message.key);
        this._fail(error);
      })
      .then(() => { this.queued -= 1; if (!this.queued) this.reading = null; });
    this.queue = Promise.all([this.queue, pending]).then(() => {});
  }

  // The read the queue is waiting on: the one already running, or a fresh ask if this
  // line needs one. Whole table per read, so a newer read carries the newer prefixes.
  _read(row, message) {
    if (this.reading) return this.reading;
    return this._start(this._rereadPrefixes(row, message));
  }

  // One more read for the whole queue, asked without a prefix: it is the same table, it
  // is not the twenty-second ask for one order number, and it is what lets every line
  // still waiting be named again after the first read came back useless to them.
  _readAgain(seq) {
    if (this.reading && this.reading.seq > seq) return this.reading;
    return this._start(this.refreshPrefixes ? this.refreshPrefixes(null) : null);
  }

  _start(promise) {
    if (!promise) return null;
    const read = { seq: ++this.readSeq, promise };
    this.reading = read;
    return read;
  }

  // A queued line looks at the table again when its turn comes even if it did not ask
  // for the read itself: the line that did may have brought the prefix in by now.
  _handNow(row, message, source, key, read, waited) {
    if (!read) return message;
    return read.promise.then(landed => this._name(row, source, key, landed !== false, read.seq, waited));
  }

  // The table just changed under this line: name it again. A line may wait on two reads
  // in all: the one it queued behind, plus one more that serves every line still waiting
  // (the whole table comes back at once, so read two carries prefixes read one did not).
  // After that, unrecognized means it is handed over like any other.
  _name(row, source, key, again, seq, waited) {
    const ready = normalizeHomeGroup(row, source === 'sse' ? 'sse' : 'history', this.orderPrefixes);
    if (!ready) { this.inFlight.delete(key); return; }
    if (ready.orderRef?.id || !again || waited >= 2) return ready;
    // Nothing in the line names an order number the table could know: hand it on.
    if (!homeOrderReference.rawOrderId(row)) return ready;
    const next = this._readAgain(seq);
    if (!next) return ready;
    return next.promise.then(() => this._name(row, source, key, true, next.seq, waited + 1));
  }

  _land(message, source, key, now, pair) {
    const delivered = this._deliver(message, source, key, now, true);
    const settle = complete => {
      if (complete !== false) return this._settle(pair);
      this._drop(pair);
      this._unpair(source, pair);
      this.inFlight.delete(message.key);
    };
    return delivered?.then ? delivered.then(settle) : settle(delivered);
  }

  _deliver(message, source, key, now, paired) {
    // 家带的叫谁那一栏坏了 ⇒ 谁也不叫（normalizeHomeGroup 已给空栏），
    // 做投递决策的这一下记一行——排队的、补读后重认的都只在真递的那一下记一回。
    // ⛔ 写正文、⛔ 写那一栏原样，只带消息编号。
    if (message.mentionsMalformed && this.say) {
      this.say('warn', `家带来的叫谁那一栏坏了，这一句谁也没叫（消息编号 ${message.homeMessageId ?? '无'}）`, { kind: 'home-inbox' });
    }
    const { windowTargets, mouseTargets } = homeTargets.resolve(this.getWindows(), message, 'group');
    const targets = [...new Set([...mouseTargets, ...windowTargets])];
    const receiptKey = `group:${message.homeMessageId ?? fingerprint(message.ts || '', message.matchKey)}`;
    const observed = this.receipts.receive(receiptKey, { kind: 'group', sender: message.sender, room: message.room,
      source, receivedAt: now, length: message.content.length, fingerprint: key,
      targets, windowTargets, mouseTargets,
      message: { sender: message.sender, content: message.content, room: message.room,
        attachments: message.attachments, orderRef: message.orderRef,
        role: message.role, displayName: message.displayName, ts: message.ts,
        homeMessageId: message.homeMessageId, before: message.before } }, this.observe.bind(this));
    const landed = complete => {
      if (complete === false) return false;
      if (source === 'history') {
        this.inFlight.delete(message.key);
        this._remember(this.groupSeen, message.key);
      }
      if (!paired) this._pair(source, message, now, false);
    };
    return observed?.then ? observed.then(landed) : landed(observed);
  }

  // A copy that arrived while the other one was still queued waits for that one to land.
  // It is held back as in flight from the pairing on: the home sends the same row again
  // on the next poll, and until that hand-over lands (or fails) this copy is not taken
  // twice. A failed hand-over drops it, so a later copy can still recover the line.
  _seen(paired, key) {
    if (!paired.pending) { this._remember(this.groupSeen, key); return; }
    if (!paired.deferred) paired.deferred = [];
    paired.deferred.push(key);
    this.inFlight.add(key);
  }

  _settle(pair) {
    if (!pair) return;
    pair.pending = false;
    for (const key of pair.deferred || []) {
      this.inFlight.delete(key);
      this._remember(this.groupSeen, key);
    }
  }

  // Reported, never thrown out of the queue: the bridge's callback throws when it is
  // between connections, and the messages behind this one must still be handed over.
  _fail(error) {
    if (!this.onFailure) {
      const timer = setImmediate(() => { throw error; });
      timer.unref?.();
      return;
    }
    try { this.onFailure(error); } catch { /* the callback is what reports; a throw here has nowhere to go */ }
  }

  _pair(source, message, now, pending) {
    const entry = { key: message.matchKey, homeMessageId: message.homeMessageId,
      expires: now + (source === 'sse' ? 24 * 60 * 60 * 1000 : 5000), pending, deferred: null };
    const list = this.unpaired[source];
    list.push(entry);
    if (list.length > 2000) list.shift();
    return entry;
  }

  _unpair(source, pair) {
    this.unpaired[source] = this.unpaired[source].filter(item => item !== pair);
  }

  // A hand-over failed: this line is in flight no more, and neither is the copy that
  // paired to it while it waited — history may hand either of them in again.
  _drop(pair) {
    for (const key of pair?.deferred || []) this.inFlight.delete(key);
  }

  // One read of the prefix table, then this line is recognized again by the caller.
  // Nothing is read for a plain message, nor for one the table already covers; the table
  // itself keeps the twenty-second promise per prefix.
  _rereadPrefixes(row, message) {
    if (!this.refreshPrefixes || message.orderRef?.id) return null;
    const id = homeOrderReference.rawOrderId(row);
    if (!id) return null;
    const read = this.refreshPrefixes(id.slice(0, id.indexOf('-')));
    return read ? Promise.resolve(read).then(landed => landed !== false, () => false) : null;
  }

  _remember(set, key) {
    set.add(key);
    if (set.size > HomeInboxReceipts.CAPACITY) set.delete(set.values().next().value);
  }
}

module.exports = HomeInbox;
