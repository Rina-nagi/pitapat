'use strict';

const { createHash } = require('node:crypto');

class BoardMoveLedger {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_device_imports (
      device TEXT NOT NULL, entity TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
      fingerprint TEXT, target_json TEXT, owned INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(device, entity, source)
    );
    CREATE INDEX IF NOT EXISTS board_import_targets ON board_device_imports(entity, target);
    CREATE TABLE IF NOT EXISTS board_move_inbox (
      device TEXT NOT NULL, batch TEXT NOT NULL, entity TEXT NOT NULL, source INTEGER NOT NULL,
      row_json TEXT NOT NULL, PRIMARY KEY(device, batch, entity, source)
    );
    CREATE TABLE IF NOT EXISTS board_moved_orders (source TEXT PRIMARY KEY, target TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS board_local_moves (batch TEXT PRIMARY KEY, complete INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS board_local_maps (
      batch TEXT NOT NULL, entity TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
      PRIMARY KEY(batch, entity, source));
    CREATE TABLE IF NOT EXISTS board_roster_moves (
      batch TEXT NOT NULL, window TEXT NOT NULL, before_json TEXT NOT NULL, after_json TEXT NOT NULL,
      PRIMARY KEY(batch, window))`);
  }

  static hasLocalMoves(store) {
    return !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_moved_orders'").get();
  }

  static movedOrders(store, ids) {
    if (!this.hasLocalMoves(store)) return false;
    return ids.some(id => !!store.db.prepare('SELECT 1 FROM board_moved_orders WHERE source = ?').get(id));
  }

  static movedPrefixes(store) {
    if (!this.hasLocalMoves(store)) return [];
    return store.db.prepare("SELECT DISTINCT substr(source, 1, instr(source, '-') - 1) AS prefix FROM board_moved_orders").all().map(row => row.prefix);
  }

  stage(device, batch, entity, items) {
    return this.store.transaction(() => {
      const put = this.db.prepare(`INSERT INTO board_move_inbox VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(device, batch, entity, source) DO UPDATE SET row_json = excluded.row_json`);
      for (const row of items) put.run(device, batch, entity, row.__move_id, JSON.stringify(row));
      return { imported: items.length, duplicate: 0 };
    })();
  }

  *rows(device, batch, entity) {
    const query = this.db.prepare(`SELECT row_json FROM board_move_inbox
      WHERE device = ? AND batch = ? AND entity = ? ORDER BY source`);
    for (const row of query.iterate(device, batch, entity)) yield JSON.parse(row.row_json);
  }

  verify(device, batch, manifest) {
    for (const [entity, expected] of Object.entries(manifest)) {
      const hash = createHash('sha256');
      let count = 0;
      for (const row of this.rows(device, batch, entity)) {
        hash.update(JSON.stringify(row) + '\n');
        count += 1;
      }
      if (count !== expected.count || hash.digest('hex') !== expected.digest)
        throw Object.assign(new Error('count_mismatch'), { code: 'count_mismatch' });
    }
  }

  get(device, entity, source) {
    return this.db.prepare('SELECT * FROM board_device_imports WHERE device = ? AND entity = ? AND source = ?')
      .get(device, entity, String(source));
  }

  put(device, entity, source, target) {
    this.db.prepare('INSERT INTO board_device_imports (device, entity, source, target) VALUES (?, ?, ?, ?)')
      .run(device, entity, String(source), String(target));
    return String(target);
  }

  page(device, after = 0) {
    const items = this.db.prepare(`SELECT rowid AS cursor, entity, source, target FROM board_device_imports
      WHERE device = ? AND entity IN ('work_orders', 'threads') AND rowid > ? ORDER BY rowid LIMIT 200`).all(device, after);
    return { items, after: items.at(-1)?.cursor ?? after, done: items.length < 200 };
  }

  maps(device) {
    const result = Object.create(null);
    for (const row of this.db.prepare("SELECT entity, source, target FROM board_device_imports WHERE device = ? AND entity IN ('projects', 'work_orders', 'threads', 'map_items')").iterate(device)) {
      (result[row.entity] ??= Object.create(null))[row.source] = row.target;
    }
    return result;
  }
}

module.exports = BoardMoveLedger;
