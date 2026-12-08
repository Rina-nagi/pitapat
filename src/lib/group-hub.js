// group-hub.js — the single entry point for anything that becomes a group message.
//
// Every path that puts words in the group goes through post(). Not "should"; there is no
// other function that writes to the messages table for this channel.
//
// The version of this that had seven scattered write sites ended up with three different
// spellings of the same sender, which made one agent look like three participants. The
// cost was not noise — someone read the log and concluded the system had agents running
// that had been retired months earlier. Wrong beliefs about your own topology are
// expensive.

const bus = require('./event-bus');
const { createHistoryPager, historyOptions } = require('./message-history');
const ROOM_HUB = Symbol('room-hub');

class GroupHub {
  constructor({ store, archive, identity, getManager, channel = 'group' }, mode) {
    this.store = store;
    this._historyPager = createHistoryPager({ db: store.db });
    this.archive = archive;
    this.identity = identity;
    this.channel = channel;
    this.clients = new Set();

    // Kept as fields so they can be removed again. A module that subscribes to a global
    // bus with no way to unsubscribe cannot be instantiated twice — the second instance
    // does not replace the first, it joins it, and every emit then also reaches the hub
    // whose database is already closed. Long-lived servers never notice; anything that
    // builds the app more than once (tests, an embedded instance) hits it immediately.
    if (mode !== ROOM_HUB) {
      this._onPost = payload => {
        const meta = payload.extraMeta;
        if (!Array.isArray(meta?.to)) return this.post(payload);
        const recipient = id => identity.recipientIdOf(id, getManager(), null, null) || id;
        return this.post({ ...payload, extraMeta: { ...meta, to: meta.to.map(recipient),
          ...(Array.isArray(meta.mentions) ? { mentions: meta.mentions.map(row => ({ ...row, id: recipient(row.id) })) } : {}) } });
      };
      this._onBroadcast = (data) => this.broadcast(data);
      bus.on('group:post', this._onPost);
      bus.on('group:broadcast', this._onBroadcast);
    }
  }

  static room(options) {
    return new GroupHub(options, ROOM_HUB);
  }

  /** Unsubscribe from the bus and drop stream clients. Safe to call twice. */
  detach() {
    if (this._onPost) bus.off('group:post', this._onPost);
    if (this._onBroadcast) bus.off('group:broadcast', this._onBroadcast);
    this.clients.clear();
  }

  broadcast(data) {
    const json = JSON.stringify(data);
    for (const res of this.clients) {
      try { res.write(`data: ${json}\n\n`); } catch { /* client is gone; close handler cleans up */ }
    }
  }

  addClient(res) {
    this.clients.add(res);
    return () => this.clients.delete(res);
  }

  broadcastRecord(record) {
    const cursor = this._rowCursor(record);
    this.broadcast({
      type: 'message', sender: record.sender, displayName: record.displayName, model: record.model,
      content: record.content, role: record.role, ts: record.ts,
      messageId: record.id,
      ...(cursor ? { before: cursor } : {}),
      ...(record.meta.to ? { to: record.meta.to } : {}),
      ...(record.meta.order_id ? { order_id: record.meta.order_id } : {}),
      ...(record.meta.noDispatch ? { noDispatch: true } : {}),
      ...(record.meta.error ? { error: true } : {}),
      ...(record.meta.attachments ? { attachments: record.meta.attachments } : {}),
      ...(record.meta.mentions ? { mentions: record.meta.mentions } : {}),
    });
  }

  // One row's own cursor: passed as `before` it reads the page strictly older
  // than this row. historyPage() stamps it on every row and the live frame
  // carries the same string for the same row. A record without a stored row
  // number has none — the home never stored that line, so nothing can anchor
  // a page on it.
  _rowCursor(row) {
    return Number.isInteger(row?.id) && row.id >= 1 && typeof row?.ts === 'string'
      ? this._historyPager.cursorFor(row, this.channel) : null;
  }

  /** Write one message and return its stored form. Pass broadcast:false to publish after commit. */
  postRecord({ role = 'assistant', content, sender: rawSender, error = false, ts = new Date().toISOString(),
               archive: doArchive = true, archiveType = 'message', extraMeta = null, broadcast = null }) {
    const sender = this.identity.normalizeAgentId(rawSender);
    const displayName = this.identity.displayNameOf(sender) || rawSender;
    const model = this.identity.modelOf(sender);
    const meta = { sender, displayName, model, ...(extraMeta || {}) };
    if (error) meta.error = true;

    const inserted = this.store.msg.insert.run(this.channel, role, String(content), ts, JSON.stringify(meta));
    if (doArchive) this.archive.append(sender, content, archiveType);
    const record = {
      id: Number(inserted.lastInsertRowid), sender, displayName, model,
      content: String(content), role, ts, meta,
    };
    if (broadcast !== false) {
      if (broadcast) this.broadcast(broadcast);
      else this.broadcastRecord(record);
    }
    return record;
  }

  post(message) {
    return this.postRecord(message).sender;
  }

  history(limit = 50) {
    return this._historyPager.page({ channel: this.channel, limit }).messages;
  }

  /** Same rows as history(), plus each row's own cursor and the cursor for the page before. null ⇒ bad cursor (400). */
  historyPage(limit, before, query = {}) {
    const page = this._historyPager.page({ channel: this.channel, ...historyOptions({ ...query, limit, before }) });
    if (!page) return null;
    return { ...page, messages: page.messages.map(row => ({ ...row, before: this._rowCursor(row) })) };
  }
}

module.exports = { GroupHub };
