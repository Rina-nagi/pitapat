'use strict';

// pending-dms.js — what a home holds for windows that live elsewhere and pull
// their mail, waiting for that window's bridge to pick it up. Two kinds ride the
// same queue and the same file:
//   dm         — a private message from her; it also lands in the conversation.
//   background — one line pushed into a window without her seeing it (a pending
//                ask's reply). Not a dm: no history, no private-chat stream.
// The set lives in memory and on disk (0600, fsync before the atomic replace), so
// a restart of this backend does not lose what was never delivered. A corrupt
// file is renamed and kept before starting empty. Invalid rows are dropped one
// at a time, with a warning. A failed write
// logs one line and the message is still stored, broadcast, and acknowledged as
// usual: a sender must never read "not sent" from a persistence hiccup.
// Each kind has its own cap and drops its own oldest: a pile of background lines
// must never push out a private message she sent.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_PENDING = 500;
const MAX_BACKGROUND = 200;

function dmValid(event) {
  return !!event && typeof event === 'object' && !Array.isArray(event)
    && event.type === 'dm'
    && typeof event.dmId === 'string' && !!event.dmId
    && typeof event.target === 'string' && !!event.target
    && typeof event.sender === 'string'
    && typeof event.content === 'string'
    && typeof event.ts === 'string' && Number.isFinite(Date.parse(event.ts))
    && (event.clientMessageId === undefined || typeof event.clientMessageId === 'string')
    && (event.homeMessageId === undefined || Number.isSafeInteger(event.homeMessageId) && event.homeMessageId > 0)
    && (event.attachments === undefined || (Array.isArray(event.attachments)
      && event.attachments.every(item => item && typeof item.name === 'string'
        && typeof item.type === 'string' && typeof item.path === 'string'
        && Number.isSafeInteger(item.size) && item.size > 0)));
}

function backgroundValid(event) {
  return !!event && typeof event === 'object' && !Array.isArray(event)
    && event.type === 'background'
    && typeof event.dmId === 'string' && !!event.dmId
    && typeof event.target === 'string' && !!event.target
    && typeof event.content === 'string'
    && typeof event.ts === 'string' && Number.isFinite(Date.parse(event.ts))
    && (event.ask === undefined || (!!event.ask && typeof event.ask === 'object'
      && Number.isInteger(event.ask.id) && typeof event.ask.thread === 'string' && !!event.ask.thread));
}

function eventValid(event) { return dmValid(event) || backgroundValid(event); }

function createPendingDms({ directory, say = () => {}, insertDirectMessage, dmBroadcast,
  agentBroadcast, displayNameOf, findDmIdByClientMessageId, homeScopeFor, onBackgroundExpired = () => {} }) {
  const file = path.join(directory, 'pending-dms.json');
  let events = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed?.pending)) throw new Error('invalid');
    events = parsed.pending.filter(event => {
      if (eventValid(event)) return true;
      say('warn', '待递私聊一条认不出，已丢弃这一条');
      return false;
    });
  } catch (error) {
    if (error.code !== 'ENOENT' || fs.lstatSync(file, { throwIfNoEntry: false })) {
      fs.renameSync(file, `${file}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
      say('warn', '待递私聊文件读坏，已改名保留，从空的起来');
    }
  }

  function persist() {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = fs.openSync(temporary, 'w', 0o600);
      try {
        fs.writeSync(handle, JSON.stringify({ pending: events }));
        fs.fsyncSync(handle);
      } finally { fs.closeSync(handle); }
      fs.renameSync(temporary, file);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* already gone */ }
      say('warn', `待递私聊写盘失败：${error.code || error.message}`);
    }
  }

  function hold(event, type, max, what) {
    const held = events.filter(item => item.type === type);
    if (held.length >= max) {
      const dropped = held[0];
      events = events.filter(item => item !== dropped);
      say('warn', `${what}超过 ${max} 条，已丢弃最早一条`, { agent: dropped.target });
    }
    events.push(event);
    persist();
  }

  // Nothing is spawned for a pulled window: the message is stored, published,
  // and its sidecar picks it up. A retry with the same clientMessageId is the
  // sender asking twice, not a second message — answer with the first dmId,
  // store nothing, publish nothing.
  function find(id, clientMessageId) {
    if (!clientMessageId) return null;
    const prior = events.find(event => event.target === id && event.clientMessageId === clientMessageId);
    return prior?.dmId || findDmIdByClientMessageId?.(id, clientMessageId) || null;
  }

  function offer({ id, message, ts, metadata = {}, clientMessageId }) {
    const existing = find(id, clientMessageId);
    if (existing) return { dmId: existing, duplicated: true };
    const dmId = randomUUID();
    const inserted = insertDirectMessage(id, 'user', message, ts,
      { ...metadata, dmId, ...(clientMessageId ? { clientMessageId } : {}) });
    const scope = homeScopeFor(id);
    const event = { type: 'dm', dmId, target: id, sender: 'human', content: message, ts,
      homeMessageId: Number(inserted.lastInsertRowid), ...(scope ? { homeScope: scope } : {}),
      ...(metadata.attachments?.length ? { attachments: metadata.attachments } : {}),
      ...(clientMessageId ? { clientMessageId } : {}) };
    hold(event, 'dm', MAX_PENDING, '待递私聊');
    dmBroadcast(event);
    return { dmId, duplicated: false };
  }

  // A line to be pushed into a window without showing her: stored and pulled,
  // never written into the private conversation and never streamed as one.
  // `ask` is what the sender knew about it (which pending ask, which thread) —
  // stored beside the text so an expiry is logged without reading it back.
  function offerBackground({ id, message, ts, ask }) {
    const dmId = randomUUID();
    const event = { type: 'background', dmId, target: id, content: message, ts };
    if (ask) event.ask = ask;
    hold(event, 'background', MAX_BACKGROUND, '待递后台话');
    return { dmId };
  }

  // 家里把这扇经桥窗口从名册上撤掉那一下：给它的后台话照「过期」收掉，走同一条
  // settle（那条线多一行、⛔ 另开一份）。私聊照今天 —— 撤掉的窗口照样留着。
  // `name` is the window's display name as the roster last knew it: after a home
  // restart the manager no longer holds that window, and the line still has to
  // name it (the pushed roster on disk is where the name comes from then).
  function expireBackgroundsFor(id, name) {
    for (const event of events.filter(row => row.target === id && row.type === 'background')) {
      settle(id, event.dmId, 'expired', name);
    }
  }

  function pending(since = null) {
    return events.filter(event => !since || event.ts > since);
  }

  // An `expired` receipt matters: a group message that never lands is still in
  // the group history, but a direct message that never lands looks — from the
  // sender's side — exactly like being ignored. So it comes back as a visible
  // system line in the same thread.
  function settle(id, dmId, status, droppedName) {
    const held = events.find(event => event.dmId === dmId && event.target === id);
    if (!held) return;
    events = events.filter(event => event.dmId !== dmId || event.target !== id);
    persist();
    if (status !== 'expired') return;
    // A background line is never part of the conversation she reads, so its loss
    // is not a system line there either — the thread's own log carries it.
    if (held.type === 'background') {
      try { onBackgroundExpired(held, droppedName); }
      catch (error) { say('warn', `后台话过期没记上日志：${error.code || error.message}`, { agent: id }); }
      return;
    }
    const text = `(not delivered: ${displayNameOf(id)}'s window was not available, so this message expired)`;
    insertDirectMessage(id, 'system', text, new Date().toISOString(),
      { sender: 'system', dmId, dmStatus: 'expired' });
    agentBroadcast(id, { type: 'reply', text });
  }

  /** POST /api/dm/:id/ack — the receipt door; the whole handler lives here. */
  function receipt(req, res) {
    const { dmId, status } = req.body || {};
    if (!dmId || !['delivered', 'expired'].includes(status)) {
      return res.status(400).json({ error: 'dmId and status (delivered|expired) required' });
    }
    settle(req.params.id, dmId, status);
    return res.json({ ok: true });
  }

  return { find, offer, offerBackground, expireBackgroundsFor, pending, settle, receipt, size: () => events.length };
}

module.exports = { createPendingDms, MAX_PENDING, MAX_BACKGROUND };
