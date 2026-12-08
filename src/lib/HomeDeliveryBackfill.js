'use strict';

const { pairKey, MATCH_LIMIT } = require('./home-dm-matches');
const { matchingPairs, importedRows } = require('./home-dm-history-sources');
const MovedHistory = require('./MovedConversationHistory');
const ConversationRepository = require('./ConversationRepository');

class HomeDeliveryBackfill {
  constructor({ bridge, manager, index, current, requestsFor, say }) {
    Object.assign(this, { bridge, manager, index, current, requestsFor, say });
    this.running = null;
    this.timer = null;
    this.epoch = 0;
    this.stopped = false;
    this.requested = false;
    this.connection = ({ connected }) => {
      this.epoch++;
      clearTimeout(this.timer);
      this.timer = null;
      this.requested = connected;
      if (connected) void this.run();
    };
    this.close = () => this.destroy();
    bridge.group.on('connection', this.connection);
    bridge.group.once('close', this.close);
    if (bridge.connected) void this.run();
  }

  destroy() {
    this.stopped = true;
    this.epoch++;
    clearTimeout(this.timer);
    this.bridge.group.off('connection', this.connection);
    this.bridge.group.off('close', this.close);
  }

  valid(home, epoch) {
    return !this.stopped && this.bridge.connected && this.epoch === epoch && this.current() === home;
  }

  async window(home, epoch, window) {
    const target = window.homeIdentity.id, channel = `dm-${window.id}`, source = this.requestsFor(home);
    this.index.begin(home, target, channel);
    while (this.valid(home, epoch)) {
      const batch = this.index.batch(home, target, channel, MATCH_LIMIT);
      if (!batch.length) return;
      const state = this.index.inspect(home, target, channel, batch.map(row => ({ id: row.id, key: pairKey(row) })));
      const unknown = batch.filter(row => state.unknown.has(row.id));
      const keys = [...new Set(unknown.map(pairKey).filter(Boolean))];
      const identities = MovedHistory.originals(this.index.store.db, window, unknown.map(row => row.id))
        .map(entry => ({ messageId: entry.messageId, projection: ConversationRepository.projection(entry) }));
      const [paired, moved] = await Promise.all([matchingPairs(source, target, keys, null),
        importedRows(source, target, identities)]);
      if (!this.valid(home, epoch) || this.manager.get(window.id)?.homeIdentity?.id !== target) return;
      this.index.finish(home, target, channel, paired, unknown.filter(row => moved.matched.has(row.id)), batch.at(-1).generation);
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  async attempt(home, epoch) {
    for (const window of this.manager.list()) {
      if (!this.valid(home, epoch)) return;
      if (window.homeIdentity?.id) await this.window(home, epoch, window);
    }
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || !this.bridge.connected) return;
    this.timer = setTimeout(() => { this.timer = null; void this.run(); }, 60000);
    this.timer.unref?.();
  }

  run() {
    if (this.stopped || !this.bridge.connected) return Promise.resolve();
    if (this.running) return this.running;
    clearTimeout(this.timer);
    this.timer = null;
    const home = this.current(), epoch = this.epoch;
    if (!home || !this.valid(home, epoch)) { this.schedule(); return Promise.resolve(); }
    this.requested = false;
    this.running = Promise.resolve().then(() => this.attempt(home, epoch)).catch(() => {
      if (this.valid(home, epoch)) this.say('warn', '搜索旧副本补记未完成，保留未知；稍后从已提交的批次接着补');
    }).finally(() => {
      this.running = null;
      if (this.stopped) return;
      if (this.requested) { void this.run(); return; }
      this.schedule();
    });
    return this.running;
  }
}

module.exports = HomeDeliveryBackfill;
