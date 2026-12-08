'use strict';

const MoveTablePages = require('./MoveTablePages');
const GroupMoveAttachments = require('./GroupMoveAttachments');

const fail = code => { throw Object.assign(new Error(code), { code }); };

class GroupMove {
  constructor(store, directory) {
    this.store = store;
    this.pages = new MoveTablePages(store, { messages: "channel = 'group'" });
    this.attachments = new GroupMoveAttachments(store, directory);
    store.db.exec(`CREATE TABLE IF NOT EXISTS group_device_imports (
      device TEXT NOT NULL, source INTEGER NOT NULL, target INTEGER NOT NULL,
      source_json TEXT NOT NULL, target_json TEXT NOT NULL,
      PRIMARY KEY(device, source));
    CREATE TABLE IF NOT EXISTS group_moved_messages (
      backup_id INTEGER PRIMARY KEY, source INTEGER NOT NULL, message_json TEXT NOT NULL, moved_at TEXT NOT NULL)`);
  }

  target(id) { return this.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(id); }

  timestamp(value) {
    const utc = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
    return new Date(utc).toISOString();
  }

  receive({ device, items }, transform) {
    if (!Array.isArray(items) || items.length > 200) fail('invalid_request');
    const batches = [];
    try {
      return this.store.transaction(() => {
        const totals = { imported: 0, duplicate: 0 };
        for (const item of items) {
          if (!item || Object.keys(item).sort().join(',') !== 'files,row') fail('invalid_request');
          totals[this.write(device, item, transform, batches)] += 1;
        }
        return totals;
      })();
    } catch (error) {
      for (const directory of batches) this.attachments.files.removeBatch(directory);
      throw error;
    }
  }

  validate(row) {
    if (!row || Object.keys(row).sort().join(',') !== '__move_id,channel,content,id,metadata,role,ts'
      || !Number.isSafeInteger(row.id) || row.id < 1 || row.__move_id !== row.id || row.channel !== 'group'
      || typeof row.content !== 'string' || typeof row.role !== 'string' || typeof row.ts !== 'string'
      || !Number.isFinite(Date.parse(row.ts)) || !(row.metadata === null || typeof row.metadata === 'string')) fail('invalid_request');
    if (row.metadata !== null) JSON.parse(row.metadata);
  }

  write(device, { row, files }, transform, batches) {
    this.validate(row);
    const records = (row.metadata === null ? null : JSON.parse(row.metadata))?.attachments ?? [];
    if (!Array.isArray(files) || !Array.isArray(records) || records.length !== files.length) fail('invalid_request');
    const claim = this.store.db.prepare('SELECT * FROM group_device_imports WHERE device = ? AND source = ?').get(device, row.id);
    if (claim) {
      if (claim.source_json !== JSON.stringify(row) || claim.target_json !== JSON.stringify(this.target(claim.target))) fail('import_conflict');
      this.store.db.prepare('DELETE FROM group_move_files WHERE device = ? AND source = ?').run(device, row.id);
      return 'duplicate';
    }
    const metadata = transform.metadata(row.metadata === null ? {} : JSON.parse(row.metadata));
    if (metadata.attachments?.length) metadata.attachments = this.attachments.save(device, row.id, records, files, batches);
    const inserted = this.store.msg.insert.run('group', row.role, transform.text(row.content), this.timestamp(row.ts), JSON.stringify(metadata));
    const target = Number(inserted.lastInsertRowid);
    this.store.db.prepare('INSERT INTO group_device_imports VALUES (?, ?, ?, ?, ?)')
      .run(device, row.id, target, JSON.stringify(row), JSON.stringify(this.target(target)));
    this.store.db.prepare('DELETE FROM group_move_files WHERE device = ? AND source = ?').run(device, row.id);
    return 'imported';
  }

  rewrite(device, transform) {
    const rows = this.store.db.prepare('SELECT * FROM group_device_imports WHERE device = ?');
    for (const claim of rows.iterate(device)) {
      const target = this.target(claim.target);
      if (claim.target_json !== JSON.stringify(target)) fail('import_conflict');
      const source = JSON.parse(claim.source_json);
      const metadata = transform.metadata(source.metadata === null ? {} : JSON.parse(source.metadata));
      if (metadata.attachments) metadata.attachments = JSON.parse(target.metadata).attachments;
      this.store.db.prepare('UPDATE messages SET content = ?, metadata = ? WHERE id = ?')
        .run(transform.text(source.content), JSON.stringify(metadata), target.id);
      this.store.db.prepare('UPDATE group_device_imports SET target_json = ? WHERE device = ? AND source = ?')
        .run(JSON.stringify(this.target(target.id)), device, claim.source);
    }
  }

  commit(expected) {
    return this.store.transaction(() => {
      const actual = this.pages.assertManifest(expected);
      this.store.db.prepare(`INSERT INTO group_moved_messages(source, message_json, moved_at)
        SELECT id, json_object('id', id, 'channel', channel, 'role', role, 'content', content, 'ts', ts, 'metadata', metadata), ?
        FROM messages WHERE channel = 'group'`).run(new Date().toISOString());
      this.store.db.prepare("DELETE FROM messages WHERE channel = 'group'").run();
      return { moved: actual.messages.count };
    })();
  }
}

module.exports = GroupMove;
