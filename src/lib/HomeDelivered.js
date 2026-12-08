'use strict';

const HomeDeliveryIndex = require('./HomeDeliveryIndex');
const HomeDeliveryBackfill = require('./HomeDeliveryBackfill');
const { pairKey, createPairIndex } = require('./home-dm-matches');
const { createSay } = require('./logbook');
const instances = new WeakMap();

class HomeDelivered {
  constructor({ homeBridge, manager, store, logbook }) {
    Object.assign(this, { bridge: homeBridge, manager });
    this.say = createSay({ logbook, kind: 'home-search-delivery' });
    createPairIndex(store.db);
    this.index = new HomeDeliveryIndex(store);
    this.backfill = new HomeDeliveryBackfill({ bridge: homeBridge, manager, index: this.index,
      current: () => {
        const home = this.current();
        return home === homeBridge.connection.dmStreamIdentity() ? home : null;
      }, requestsFor: home => this.requestsFor(home), say: this.say });
    this.received = (event, targets) => {
      const key = pairKey({ role: 'user', metadata: JSON.stringify({ dmId: event.dmId }) });
      if (!key) return;
      for (const id of targets) {
        const target = this.manager.get(id)?.homeIdentity?.id;
        if (target) this.confirmResponse(event, target, null, [key], []);
      }
    };
    homeBridge.inbox.onDmReceived = this.received;
    homeBridge.group.once('close', () => {
      if (homeBridge.inbox.onDmReceived === this.received) homeBridge.inbox.onDmReceived = null;
      instances.delete(homeBridge);
    });
  }

  current() {
    try { return this.bridge.connection.currentIdentity(); }
    catch { this.say('warn', '搜索送达记录的家钥匙文件读不了，保持未知'); return null; }
  }

  scope() {
    const home = this.current();
    return home ? { home, windows: this.manager.list().filter(window => window.homeIdentity?.id)
      .map(window => ({ channel: `dm-${window.id}`, target: window.homeIdentity.id })) } : null;
  }

  requestsFor(home) {
    return { requestData: async (...args) => {
      const value = await this.bridge.requestData(...args);
      if (this.bridge.connection.identityOf(value) !== home || this.current() !== home) throw new Error('home_changed');
      return value;
    } };
  }

  confirmResponse(value, target, channel, keys, rows) {
    const home = this.bridge.connection.identityOf(value);
    if (!home) {
      this.say('warn', '搜索送达回执没有实际请求来源，这条保持未知');
      return;
    }
    this.confirm(home, target, channel, keys, rows);
  }

  confirm(home, target, channel, keys, rows) {
    if (this.current() !== home) {
      this.say('warn', '家身份已变或暂不可读，刚才的搜索送达收据保持未知');
      return;
    }
    try { this.index.record(home, target, channel, keys, rows); }
    catch { this.say('warn', '家已收下，搜索送达记录暂未写入；本机这条保持未知'); }
  }
}

function attachHomeDelivered(options) {
  const bridge = options.homeBridge;
  if (bridge?.config?.kind !== 'mousecrew' || !bridge.group || instances.has(bridge)) return;
  if (!HomeDeliveryIndex.installed(options.store.db)) return;
  const instance = new HomeDelivered(options);
  instances.set(bridge, instance);
}

function getHomeDelivered(bridge) {
  return bridge ? instances.get(bridge) : undefined;
}

function replyReceipt(bridge, target, replyPairId) {
  const instance = getHomeDelivered(bridge);
  const key = pairKey({ role: 'assistant', metadata: JSON.stringify({ replyPairId }) });
  return instance && key ? value => instance.confirmResponse(value, target, null, [key], []) : null;
}

function archiveReceipt(bridge, lines) {
  const instance = getHomeDelivered(bridge);
  if (!instance) return null;
  let snapshots;
  try { snapshots = instance.index.snapshot(lines.map(line => line.entry.messageId)); }
  catch { instance.say('warn', '搬家搜索收据暂不能准备，这批保持未知，留给补记确认'); return null; }
  const groups = new Map();
  for (const line of lines) {
    const channel = `dm-${line.entry.windowId}`, target = line.homeIdentityId, id = JSON.stringify([channel, target]);
    if (!groups.has(id)) groups.set(id, { channel, target, keys: [], rows: [] });
    const group = groups.get(id);
    if (line.pairKey) group.keys.push(line.pairKey);
    group.rows.push(...snapshots.filter(row => row.id === line.entry.messageId && row.channel === channel));
  }
  return value => {
    for (const group of groups.values()) instance.confirmResponse(value, group.target, group.channel, group.keys, group.rows);
  };
}

module.exports = { attachHomeDelivered, getHomeDelivered, replyReceipt, archiveReceipt };
