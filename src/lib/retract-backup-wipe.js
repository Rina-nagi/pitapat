'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { listDailyBackups } = require('./db-backup');
const { prepareSearchWrites } = require('./message-search-index');

function cleanBackup(file, windowId, manifest) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA secure_delete = ON');
    db.exec('PRAGMA foreign_keys = ON');
    prepareSearchWrites(db);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    const find = db.prepare('SELECT id FROM messages WHERE id = ? AND channel = ? AND julianday(ts) BETWEEN julianday(?) AND julianday(?)');
    const remove = db.prepare('DELETE FROM messages WHERE id = ?');
    const origin = tables.has('conversation_message_origins') ? db.prepare('DELETE FROM conversation_message_origins WHERE message_id = ?') : null;
    const imports = tables.has('conversation_archive_imports') ? db.prepare('DELETE FROM conversation_archive_imports WHERE message_id = ?') : null;
    db.exec('BEGIN');
    try {
      for (const id of manifest.messageIds) {
        if (!find.get(id, `dm-${windowId}`, manifest.startedAt, manifest.endedAt)) continue;
        imports?.run(id);
        origin?.run(id);
        remove.run(id);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

function wipeBackups(dbPath, item, removeAll = false) {
  const dir = path.dirname(dbPath), base = path.basename(dbPath);
  const warnings = [];
  try { fs.readdirSync(dir); }
  catch (error) { return [{ code: error.code }]; }
  const backups = listDailyBackups(dir, base);
  if (!backups.length) return [{ code: 'NO_BACKUPS' }];
  for (const backup of backups) {
    try {
      if (removeAll) fs.unlinkSync(backup.path);
      else cleanBackup(backup.path, item.windowId, item);
    } catch (error) {
      if (!removeAll) {
        try { fs.unlinkSync(backup.path); }
        catch (removeError) { warnings.push({ code: removeError.code }); continue; }
      }
      warnings.push({ code: error.code });
    }
  }
  return warnings;
}

module.exports = wipeBackups;
