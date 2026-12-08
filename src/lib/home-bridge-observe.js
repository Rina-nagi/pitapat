const bus = require('./event-bus');

class HomeObservation {
  constructor({ delivery, group, manager, say }) {
    this.delivery = delivery;
    this.group = group;
    this.manager = manager;
    this.say = say;
    this.received = 0;
    this.lastReceivedAt = null;
    this.pending = new Map();
  }

  receive(record, acknowledge) {
    const bridge = this.manager.deps?.getHomeBridge?.();
    const mice = bridge?.config?.kind === 'mousecrew' ? [...new Set(record.mouseTargets
      .map(id => this.manager.get(id)?.workspaceIdentity?.id).filter(mouse => bridge.rosterPush.relayFor(mouse)))] : [];
    const refreshed = mice.length ? Promise.resolve().then(() => bridge.rosterPush.refresh()).then(result => {
      if (!result) throw Object.assign(new Error('家里接力目标暂时读不了，消息未记已见。'), { code: 'home_relay_unavailable' });
    }).catch(() => {
      for (const mouse of mice) this.say('warn', `鼠「${mouse}」的接力目标刷新失败，消息暂缓投递，未记已见。`, { kind: 'home-receive' });
      return false;
    }) : null;
    const received = this.split(record).map(part => this.enqueue(part, acknowledge,
      mice.includes(this.recipient(part.targets[0])) ? refreshed : null));
    return received.some(result => result?.then)
      ? Promise.all(received).then(results => results.every(result => result !== false)) : undefined;
  }

  recipient(id) {
    return this.manager.get(id)?.workspaceIdentity?.id || id;
  }

  split(record) {
    const parts = new Map();
    for (const field of ['targets', 'mouseTargets', 'windowTargets']) {
      for (const id of record[field]) {
        const mouse = this.recipient(id);
        if (!parts.has(mouse)) parts.set(mouse, { ...record, targets: [], mouseTargets: [], windowTargets: [] });
        parts.get(mouse)[field].push(id);
      }
    }
    return parts.size ? [...parts.values()] : [record];
  }

  enqueue(record, acknowledge, refreshed) {
    const mouse = this.recipient(record.targets[0]), previous = this.pending.get(mouse);
    if (!previous && !refreshed) return this.land(record, acknowledge);
    const delivered = Promise.all([previous, refreshed]).then(([, ready]) => ready === false ? false : this.land(record, acknowledge));
    const tail = delivered.then(() => {}, () => {});
    this.pending.set(mouse, tail);
    tail.then(() => { if (this.pending.get(mouse) === tail) this.pending.delete(mouse); });
    return delivered;
  }

  land(record, acknowledge) {
    this.delivery.receive(record);
    if (acknowledge(record)) {
      if (record.kind === 'group') this.group?.append(record.message, record.source, record.receivedAt);
      this.received += 1;
      this.lastReceivedAt = new Date().toISOString();
    }
    for (const target of record.targets.length ? record.targets : [null]) {
      const text = JSON.stringify({ kind: record.kind, room: record.room.slice(0, 64),
        sender: record.sender.slice(0, 64), length: record.length, fingerprint: record.fingerprint,
        target: target || '没有' });
      this.say('info', text, { agent: target, kind: 'home-receive' });
    }
  }

  orderCard(event) {
    if (event?.type !== 'order_card' || typeof event.order_id !== 'string' || !event.order_id) return;
    bus.emit('group:broadcast', { type: 'order_update', order_id: event.order_id, what: 'home' });
    this.manager.emit('order-card', event);
  }

  status() {
    return { received: this.received, lastReceivedAt: this.lastReceivedAt };
  }
}

module.exports = HomeObservation;
