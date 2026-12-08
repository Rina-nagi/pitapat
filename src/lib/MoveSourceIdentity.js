'use strict';

const { randomUUID } = require('node:crypto');

class MoveSourceIdentity {
  constructor(store, member) {
    this.store = store;
    store.db.exec(`CREATE TABLE IF NOT EXISTS home_move_identity (
      id INTEGER PRIMARY KEY CHECK(id = 1), epoch TEXT NOT NULL, member INTEGER NOT NULL)`);
    store.transaction(() => {
      const previous = store.db.prepare('SELECT epoch, member FROM home_move_identity WHERE id = 1').get();
      const epoch = !previous || (previous.member && !member) ? randomUUID() : previous.epoch;
      store.db.prepare(`INSERT INTO home_move_identity VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET epoch = excluded.epoch, member = excluded.member`).run(epoch, Number(member));
    })();
  }

  epoch() { return this.store.db.prepare('SELECT epoch FROM home_move_identity WHERE id = 1').get().epoch; }

  assert(epoch) {
    if (epoch !== this.epoch()) throw Object.assign(new Error('source_changed'), { code: 'source_changed' });
  }

  static validDevice(device) { return typeof device === 'string' && device.length > 0 && device.length <= 1000; }

  static validEpoch(epoch) {
    return typeof epoch === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(epoch);
  }

  static validOrigin(origin) {
    return !!origin && typeof origin === 'object' && !Array.isArray(origin)
      && Object.keys(origin).sort().join(',') === 'device,epoch'
      && this.validDevice(origin.device) && this.validEpoch(origin.epoch);
  }

  static origin(device, epoch) { return JSON.stringify([device, epoch]); }
}

module.exports = MoveSourceIdentity;
