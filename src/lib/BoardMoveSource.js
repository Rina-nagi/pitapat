'use strict';

const { randomUUID } = require('node:crypto');
const BoardMoveTables = require('./BoardMoveTables');
const BoardMoveLedger = require('./BoardMoveLedger');
const MoveTablePages = require('./MoveTablePages');
const MoveTableArchive = require('./MoveTableArchive');
const { orderIdOfText } = require('./worktree-sweep-orders');

class BoardMoveSource {
  constructor(store) {
    Object.assign(this, { store, pages: new MoveTablePages(store, BoardMoveTables, ['thread_asks']), ledger: new BoardMoveLedger(store) });
  }

  stage({ batch, items }) {
    if (!Array.isArray(items) || items.length > 200 || items.some(row => !row || !['work_orders', 'threads'].includes(row.entity)
      || typeof row.source !== 'string' || typeof row.target !== 'string')) throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' });
    return this.store.transaction(() => {
      const insert = this.store.db.prepare(`INSERT INTO board_local_maps VALUES (?, ?, ?, ?)
        ON CONFLICT(batch, entity, source) DO UPDATE SET target = excluded.target`);
      for (const row of items) insert.run(batch, row.entity, row.source, row.target);
      return { imported: items.length, duplicate: 0 };
    })();
  }

  maps(batch) {
    const result = Object.create(null);
    for (const row of this.store.db.prepare('SELECT * FROM board_local_maps WHERE batch = ?').iterate(batch))
      (result[row.entity] ??= Object.create(null))[row.source] = row.target;
    return result;
  }

  commit({ manifest, batch }, prepareRoster) {
    return this.store.transaction(() => {
      const prior = this.store.db.prepare('SELECT complete FROM board_local_moves WHERE batch = ?').get(batch);
      if (prior?.complete) return { moved: manifest };
      this.pages.assertManifest(manifest);
      const maps = this.maps(batch);
      for (const table of ['work_orders', 'threads']) {
        const column = table === 'threads' ? 'name' : 'id';
        for (const row of this.store.db.prepare(`SELECT ${column} AS source FROM ${table}`).iterate()) {
          if (!maps[table]?.[row.source]) throw Object.assign(new Error('count_mismatch'), { code: 'count_mismatch' });
        }
      }
      for (const [source, target] of Object.entries(maps.work_orders ?? {})) {
        this.store.db.prepare('INSERT INTO board_moved_orders VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET target = excluded.target').run(orderIdOfText(source) ?? source, target);
      }
      const names = maps.threads ?? Object.create(null);
      prepareRoster?.(names);
      this.renameWatches(names);
      const backup = new MoveTableArchive(this.store).replace(Object.keys(BoardMoveTables).filter(table => this.pages.present(table)));
      this.store.db.prepare('INSERT INTO board_local_moves VALUES (?, 1)').run(batch);
      return { moved: manifest, backup };
    })();
  }

  renameWatches(names) {
    const exists = this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_watches'").get();
    if (!exists) return;
    const rows = this.store.db.prepare('SELECT id, thread FROM thread_watches').all();
    const update = this.store.db.prepare('UPDATE thread_watches SET thread = ? WHERE id = ?');
    const moving = rows.filter(row => names[row.thread] && names[row.thread] !== row.thread);
    const temporary = randomUUID();
    for (const row of moving) update.run(`${temporary}:${row.id}`, row.id);
    for (const row of moving) update.run(names[row.thread], row.id);
  }
}

module.exports = BoardMoveSource;
