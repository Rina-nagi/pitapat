'use strict';

const { retainTurnText } = require('./turn-retention');

const BATCH_SIZE = 50;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SCAN_SQL = `SELECT m.id, m.role, m.metadata,
  unixepoch(m.ts, 'subsec') * 1000 AS timestamp,
  EXISTS(SELECT 1 FROM conversation_device_imports i WHERE i.message_id = m.id) AS imported
  FROM messages m WHERE m.id > ? ORDER BY m.id LIMIT ?`;

class MessageRetentionStore {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS message_retention_progress (
      id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS message_retention_import_message
      ON conversation_device_imports(message_id)`);
    this.scan = db.prepare(SCAN_SQL);
    this.readProgress = db.prepare('SELECT state FROM message_retention_progress WHERE id = 1');
    this.saveProgress = db.prepare(`INSERT INTO message_retention_progress VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state`);
    this.update = db.prepare(`UPDATE messages SET metadata = ? WHERE id = ? AND metadata = ?
      AND NOT EXISTS(SELECT 1 FROM conversation_device_imports WHERE message_id = messages.id)`);
  }

  progress() {
    const row = this.readProgress.get();
    if (!row) return { lastId: 0, reset: false };
    let state;
    try { state = JSON.parse(row.state); } catch { return { lastId: 0, reset: true }; }
    if (state?.version !== 1 || !Number.isSafeInteger(state.lastId) || state.lastId < 0) {
      return { lastId: 0, reset: true };
    }
    return { lastId: state.lastId, reset: false };
  }

  readBatch(lastId, size) {
    return this.scan.all(lastId, size);
  }

  prepareBatch(rows, lastId, cutoff) {
    const changes = [];
    let stopped = false;
    for (const row of rows) {
      if (row.timestamp !== null && row.timestamp > cutoff) {
        stopped = true;
        break;
      }
      lastId = row.id;
      if (row.timestamp === null || row.role !== 'assistant' || row.imported) continue;
      const metadata = retainTurnText(row.metadata);
      if (metadata !== row.metadata) changes.push({ id: row.id, original: row.metadata, metadata });
    }
    return { lastId, stopped, changes };
  }

  applyChanges(changes) {
    let changed = 0, bytes = 0;
    for (const row of changes) {
      const result = this.update.run(row.metadata, row.id, row.original);
      if (!result.changes) continue;
      changed += 1;
      bytes += Buffer.byteLength(row.original) - Buffer.byteLength(row.metadata);
    }
    return { changed, bytes };
  }

  commitBatch(batch) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.applyChanges(batch.changes);
      this.saveProgress.run(JSON.stringify({ version: 1, lastId: batch.lastId }));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

module.exports = { MessageRetentionStore, BATCH_SIZE, RETENTION_MS, SCAN_SQL };
