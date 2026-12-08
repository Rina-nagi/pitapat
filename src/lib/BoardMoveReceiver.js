'use strict';

const BoardMoveTables = require('./BoardMoveTables');
const BoardMoveLedger = require('./BoardMoveLedger');
const BoardMoveAllocation = require('./BoardMoveAllocation');
const BoardMoveReferences = require('./BoardMoveReferences');
const BoardMoveRows = require('./BoardMoveRows');

class BoardMoveReceiver {
  constructor({ store, projects }) {
    Object.assign(this, { store, projects, ledger: new BoardMoveLedger(store) });
    this.rows = new BoardMoveRows(store, this.ledger);
  }

  validate(table, items) {
    if (!Object.hasOwn(BoardMoveTables, table) || !Array.isArray(items) || items.length > 200) this.fail('invalid_request');
    const columns = this.store.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    const expected = ['__move_id', ...columns].sort().join(',');
    for (const row of items) {
      if (!row || Object.keys(row).sort().join(',') !== expected || !Number.isSafeInteger(row.__move_id)
        || row.__move_id < 1 || Object.values(row).some(value => value !== null && !['string', 'number'].includes(typeof value))) this.fail('invalid_request');
    }
  }

  stage({ device, batch, table, items }) {
    this.validate(table, items);
    return this.ledger.stage(device, batch, table, items);
  }

  originNote(device, source, target) {
    if (source === target || this.ledger.get(device, 'origin', source)) return;
    this.store.log.insert.run(target, 'system', 'moved', `原来是旧家的 ${source}`);
    this.ledger.put(device, 'origin', source, target);
  }

  finish({ device, batch, manifest }) {
    if (Object.keys(manifest).sort().join(',') !== Object.keys(BoardMoveTables).sort().join(',')) this.fail('invalid_request');
    return this.projects.runAtomic(() => {
      this.ledger.verify(device, batch, manifest);
      this.store.db.exec('PRAGMA defer_foreign_keys = ON');
      const maps = new BoardMoveAllocation({ store: this.store, projects: this.projects, ledger: this.ledger, device, batch }).run();
      const references = new BoardMoveReferences(maps), totals = {};
      for (const table of Object.keys(BoardMoveTables)) {
        totals[table] = { imported: 0, duplicate: 0 };
        for (const source of this.ledger.rows(device, batch, table)) {
          const row = references.row(table, source);
          totals[table][this.rows.write(device, table, source, row)] += 1;
          if (table === 'work_orders') this.originNote(device, source.id, row.id);
        }
      }
      this.store.db.prepare('DELETE FROM board_move_inbox WHERE device = ?').run(device);
      return { totals };
    });
  }

  fail(code) { throw Object.assign(new Error(code), { code }); }
}

module.exports = BoardMoveReceiver;
