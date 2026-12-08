'use strict';

const { createHash } = require('node:crypto');

class BoardMoveRows {
  constructor(store, ledger) { Object.assign(this, { store, ledger }); }

  fingerprint(row) { return createHash('sha256').update(JSON.stringify(row)).digest('hex'); }

  current(table, target) {
    return this.store.db.prepare(`SELECT * FROM ${table} WHERE rowid = ?`).get(target);
  }

  remember(device, table, source, target) {
    const current = this.current(table, target);
    this.store.db.prepare(`UPDATE board_device_imports SET fingerprint = ?, target_json = ?
      WHERE device = ? AND entity = ? AND source = ?`)
      .run(this.fingerprint(source), JSON.stringify(current), device, `row:${table}`, String(source.__move_id));
  }

  update(table, claim, source, row) {
    const current = this.current(table, claim.target);
    if (JSON.stringify(current) !== claim.target_json) this.fail('import_conflict');
    if (table === 'thread_log') this.fail('import_conflict');
    const columns = Object.keys(row);
    this.store.db.prepare(`UPDATE ${table} SET ${columns.map(key => `${key} = ?`).join(',')} WHERE rowid = ?`)
      .run(...columns.map(key => row[key]), claim.target);
    return claim.target;
  }

  insert(table, row) {
    const db = this.store.db, columns = Object.keys(row);
    if (table === 'work_orders') {
      this.store.order.create.run(Object.fromEntries(['id', 'project_id', 'title', 'description', 'status', 'assignee', 'repo', 'created_by', 'timeline'].map(key => [key, row[key]])));
      db.prepare(`UPDATE work_orders SET ${columns.filter(key => key !== 'id').map(key => `${key} = ?`).join(',')} WHERE id = ?`)
        .run(...columns.filter(key => key !== 'id').map(key => row[key]), row.id);
      return db.prepare('SELECT rowid AS rid FROM work_orders WHERE id = ?').get(row.id).rid;
    }
    return db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(...columns.map(key => row[key])).lastInsertRowid;
  }

  write(device, table, source, row) {
    const claim = this.ledger.get(device, `row:${table}`, source.__move_id);
    if (claim?.fingerprint === this.fingerprint(source)) {
      if (JSON.stringify(this.current(table, claim.target)) !== claim.target_json) this.fail('import_conflict');
      return 'duplicate';
    }
    if (table === 'projects') return this.project(device, source, row, claim);
    if (table === 'project_repos' && !claim && this.store.db.prepare('SELECT 1 FROM project_repos WHERE machine = ? AND path = ?').get(row.machine, row.path)) return 'duplicate';
    const target = claim ? this.update(table, claim, source, row) : this.insert(table, row);
    if (!claim) this.ledger.put(device, `row:${table}`, source.__move_id, target);
    this.remember(device, table, source, target);
    return claim ? 'duplicate' : 'imported';
  }

  project(device, source, row, claim) {
    const mapping = this.ledger.get(device, 'projects', source.id);
    if (!mapping.owned) return 'duplicate';
    const current = this.store.db.prepare('SELECT rowid AS rid, prefix, folder FROM projects WHERE id = ?').get(row.id);
    row.prefix = current.prefix;
    row.folder = current.folder;
    const target = claim ? this.update('projects', claim, source, row)
      : this.update('projects', { target: current.rid, target_json: JSON.stringify(this.current('projects', current.rid)) }, source, row);
    if (!claim) this.ledger.put(device, 'row:projects', source.__move_id, target);
    this.remember(device, 'projects', source, target);
    return claim ? 'duplicate' : 'imported';
  }

  fail(code) { throw Object.assign(new Error(code), { code }); }
}

module.exports = BoardMoveRows;
