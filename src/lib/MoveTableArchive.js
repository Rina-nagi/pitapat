'use strict';

const { randomUUID } = require('node:crypto');

class MoveTableArchive {
  constructor(store) {
    this.store = store;
  }

  movedProjects(projects) {
    const tables = this.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'moved_*_projects'")
      .all().filter(row => /^moved_[a-f0-9]{32}_projects$/.test(row.name));
    if (!projects.length || !tables.length) return new Set();
    const matches = tables.map(row => `EXISTS (SELECT 1 FROM ${row.name} backup
      WHERE backup.id = json_extract(input.value, '$.id') OR backup.folder = json_extract(input.value, '$.folder') COLLATE NOCASE)`);
    return new Set(this.store.db.prepare(`SELECT input.key AS idx FROM json_each(?) input WHERE ${matches.join(' OR ')}`)
      .all(JSON.stringify(projects)).map(row => row.idx));
  }

  hasProject(project) { return this.movedProjects([project]).has(0); }

  replace(tables) {
    const db = this.store.db, suffix = randomUUID().replaceAll('-', '');
    const schemas = tables.map(name => ({ name,
      table: db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql,
      objects: this.objects(name),
    }));
    if (schemas.some(item => !item.table)) throw new Error('missing_move_table');
    db.exec('PRAGMA defer_foreign_keys = ON');
    for (const item of schemas) db.exec(`ALTER TABLE ${item.name} RENAME TO moved_${suffix}_${item.name}`);
    // RENAME TO carries every index and trigger to the archive under its original name, with
    // the table reference already rewritten; give the archive copies the suffix so the live
    // table gets the original names back.
    for (const item of schemas) {
      for (const object of this.objects(`moved_${suffix}_${item.name}`)) {
        db.exec(`DROP ${object.type.toUpperCase()} "${object.name}"`);
        db.exec(renamed(object, `${object.name}_${suffix}`));
      }
    }
    for (const item of schemas) db.exec(item.table);
    for (const item of schemas) for (const object of item.objects) db.exec(object.sql);
    return suffix;
  }

  objects(table) {
    return this.store.db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL")
      .all(table);
  }
}

function renamed({ type, name, sql }, next) {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const header = new RegExp(`^(\\s*CREATE\\s+(?:UNIQUE\\s+)?${type}\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)"?${literal}"?(?=[\\s(])`, 'i');
  if (!header.test(sql)) throw new Error('unrecognized_move_object');
  return sql.replace(header, `$1"${next}"`);
}

module.exports = MoveTableArchive;
