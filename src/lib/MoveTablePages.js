'use strict';

const { createHash } = require('node:crypto');
const { REQUEST_BYTES } = require('./dm-attachments');

class MoveTablePages {
  constructor(store, tables, optional = []) {
    Object.assign(this, { store, tables, optional });
  }

  definition(table) {
    const where = this.tables[table];
    if (where === undefined) throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' });
    return where;
  }

  present(table) {
    return !this.optional.includes(table) || !!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  }

  page(table, after = 0) {
    const where = this.definition(table);
    if (!this.present(table)) return { items: [], after, done: true };
    const rows = this.store.db.prepare(`SELECT rowid AS __move_id, * FROM ${table}
      WHERE (${where}) AND rowid > ? ORDER BY rowid LIMIT 200`).iterate(after);
    const items = [];
    let used = 4096, cursor = after;
    for (const row of rows) {
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (used + size > REQUEST_BYTES) {
        if (!items.length) throw Object.assign(new Error('row_too_large'), { code: 'row_too_large' });
        return { items, after: cursor, done: false };
      }
      items.push(row);
      used += size;
      cursor = row.__move_id;
    }
    return { items, after: cursor, done: items.length < 200 };
  }

  manifest() {
    const result = {};
    for (const table of Object.keys(this.tables)) {
      const hash = createHash('sha256');
      let count = 0, after = 0;
      for (;;) {
        const page = this.page(table, after);
        for (const row of page.items) hash.update(JSON.stringify(row) + '\n');
        count += page.items.length;
        if (page.done) break;
        after = page.after;
      }
      result[table] = { count, digest: hash.digest('hex') };
    }
    return result;
  }

  assertManifest(expected) {
    const actual = this.manifest();
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw Object.assign(new Error('count_changed'), { code: 'count_changed' });
    return actual;
  }
}

module.exports = MoveTablePages;
