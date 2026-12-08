'use strict';

const { randomBytes } = require('node:crypto');
const { NAME_MAX } = require('./thread-rules');

class BoardMoveAllocation {
  constructor({ store, projects, ledger, device, batch }) {
    Object.assign(this, { store, projects, ledger, device, batch, nextOrders: new Map(), nextMap: null });
  }

  rows(entity) { return this.ledger.rows(this.device, this.batch, entity); }

  allocate(entity, source, choose) {
    const prior = this.ledger.get(this.device, entity, source);
    if (prior) return prior.target;
    const target = choose();
    return this.ledger.get(this.device, entity, source)?.target ?? this.ledger.put(this.device, entity, source, target);
  }

  project(row) {
    return this.allocate('projects', row.id, () => {
      const same = this.store.db.prepare('SELECT id FROM projects WHERE name = ? COLLATE NOCASE ORDER BY archived_at IS NULL DESC LIMIT 1').get(row.name);
      if (same) {
        this.ledger.put(this.device, 'projects', row.id, same.id);
        this.store.db.prepare("UPDATE board_device_imports SET owned = 0 WHERE device = ? AND entity = 'projects' AND source = ?").run(this.device, row.id);
        return same.id;
      }
      const prefixUsed = this.store.db.prepare('SELECT 1 FROM projects WHERE prefix = ? AND archived_at IS NULL').get(row.prefix);
      let folder = row.folder || row.name, suffix = 0;
      while (this.store.db.prepare('SELECT 1 FROM projects WHERE folder = ? COLLATE NOCASE').get(folder)) folder = `${row.name} (${++suffix})`;
      const created = this.projects.create({ id: randomBytes(4).toString('hex'), name: row.name, folder,
        prefix: prefixUsed || !row.prefix ? this.projects.suggestPrefix(row.name) : row.prefix });
      this.store.db.prepare('UPDATE projects SET description = ?, created_at = ?, archived_at = ? WHERE id = ?')
        .run(row.description, row.created_at, row.archived_at ?? null, created.id);
      return created.id;
    });
  }

  occupied(entity, column, value) {
    return this.store.db.prepare(`SELECT 1 FROM ${entity} WHERE ${column} = ?`).get(value)
      || this.store.db.prepare('SELECT 1 FROM board_device_imports WHERE entity = ? AND target = ?').get(entity, String(value));
  }

  order(row) {
    return this.allocate('work_orders', row.id, () => {
      if (!this.occupied('work_orders', 'id', row.id)) return row.id;
      const match = /^([A-Z]{2,5})-(\d+)$/.exec(row.id);
      if (!match) throw Object.assign(new Error('invalid_order_id'), { code: 'invalid_request' });
      const prefix = match[1];
      if (!this.nextOrders.has(prefix)) this.nextOrders.set(prefix, this.store.order.maxSeqForPrefix.get(prefix.length + 2, `${prefix}-%`).n ?? 0);
      let next = this.nextOrders.get(prefix), target;
      do { target = `${prefix}-${String(++next).padStart(3, '0')}`; } while (this.occupied('work_orders', 'id', target));
      this.nextOrders.set(prefix, next);
      return target;
    });
  }

  thread(row) {
    return this.allocate('threads', row.name, () => {
      let name = row.name, suffix = 0;
      while (this.occupied('threads', 'name', name)) {
        const tail = ` (${++suffix})`;
        let stem = row.name;
        while (stem.length + tail.length > NAME_MAX) stem = Array.from(stem).slice(0, -1).join('');
        name = stem + tail;
      }
      return name;
    });
  }

  map(row) {
    return this.allocate('map_items', row.id, () => {
      if (this.nextMap === null) {
        const existing = this.store.db.prepare('SELECT MAX(id) n FROM map_items').get().n ?? 0;
        const sequence = this.store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'map_items'").get()?.seq ?? 0;
        const reserved = this.store.db.prepare("SELECT MAX(CAST(target AS INTEGER)) n FROM board_device_imports WHERE entity = 'map_items'").get().n ?? 0;
        this.nextMap = Math.max(existing, sequence, reserved);
      }
      return ++this.nextMap;
    });
  }

  run() {
    for (const row of this.rows('projects')) this.project(row);
    for (const row of this.rows('work_orders')) {
      if (!this.occupied('work_orders', 'id', row.id)) this.allocate('work_orders', row.id, () => row.id);
    }
    for (const row of this.rows('work_orders')) this.order(row);
    for (const row of this.rows('threads')) this.thread(row);
    for (const row of this.rows('map_items')) this.map(row);
    return this.ledger.maps(this.device);
  }
}

module.exports = BoardMoveAllocation;
