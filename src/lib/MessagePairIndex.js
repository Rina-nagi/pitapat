'use strict';

class MessagePairIndex {
  constructor(db, fields) {
    this.install(db, fields);
    this.db = db;
    this.matched = db.prepare(`SELECT k.key AS slot, EXISTS (
      SELECT 1 FROM message_pairs p WHERE p.channel = ? AND p.pair_key = k.value AND p.generation <= ?
    ) AS found FROM json_each(?) k ORDER BY CAST(k.key AS INTEGER)`);
    this.local = db.prepare(`SELECT k.key AS slot, m.metadata FROM json_each(?) k JOIN messages m ON m.id = (
      SELECT p.message_id FROM message_pairs p WHERE p.channel = ? AND p.pair_key = k.value
      ORDER BY p.message_id DESC LIMIT 1)`);
  }

  expression(fields, prefix) {
    const metadata = `${prefix}metadata`;
    const cases = Object.entries(fields).map(([field, role]) => `WHEN '${role}' THEN
      CASE WHEN json_type(${metadata}, '$.${field}') = 'text' AND json_extract(${metadata}, '$.${field}') != ''
      THEN '${field}:' || json_extract(${metadata}, '$.${field}') END`).join('\n');
    return `CASE WHEN json_valid(${metadata}) THEN CASE ${prefix}role ${cases} END END`;
  }

  install(db, fields) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message_pairs'").get()) return;
    const value = this.expression(fields, ''), next = this.expression(fields, 'NEW.'), prior = this.expression(fields, 'OLD.');
    db.exec('SAVEPOINT message_pairs_install');
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS message_pairs (
        generation INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL UNIQUE, channel TEXT NOT NULL, pair_key TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_pairs_at ON message_pairs(channel, pair_key, generation);
      CREATE INDEX IF NOT EXISTS message_pairs_latest ON message_pairs(channel, pair_key, message_id DESC);
      INSERT OR IGNORE INTO message_pairs(message_id, channel, pair_key)
        SELECT id, channel, ${value} FROM messages WHERE ${value} IS NOT NULL ORDER BY id;
      CREATE TRIGGER IF NOT EXISTS message_pairs_insert AFTER INSERT ON messages BEGIN
        INSERT INTO message_pairs(message_id, channel, pair_key)
          SELECT NEW.id, NEW.channel, ${next} WHERE ${next} IS NOT NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS message_pairs_delete AFTER DELETE ON messages BEGIN
        DELETE FROM message_pairs WHERE message_id = OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS message_pairs_update AFTER UPDATE OF id, channel, role, metadata ON messages
      WHEN OLD.id IS NOT NEW.id OR OLD.channel IS NOT NEW.channel OR (${prior}) IS NOT (${next}) BEGIN
        DELETE FROM message_pairs WHERE message_id = OLD.id;
        INSERT INTO message_pairs(message_id, channel, pair_key)
          SELECT NEW.id, NEW.channel, ${next} WHERE ${next} IS NOT NULL;
      END;`);
      db.exec('RELEASE message_pairs_install');
    } catch (error) {
      db.exec('ROLLBACK TO message_pairs_install; RELEASE message_pairs_install');
      throw error;
    }
  }

  static watermark(db) {
    return db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'message_pairs'").get()?.seq ?? 0;
  }

  static references(db, ids) {
    const rows = db.prepare(`SELECT p.message_id, p.pair_key, p.generation FROM message_pairs p
      JOIN json_each(?) k ON p.message_id = k.value`).all(JSON.stringify(ids));
    return new Map(rows.map(row => [row.message_id, { key: row.pair_key, generation: row.generation }]));
  }

  watermark() {
    return MessagePairIndex.watermark(this.db);
  }

  matches(channel, keys, at) {
    return this.matched.all(channel, at === null ? Number.MAX_SAFE_INTEGER : at, JSON.stringify(keys))
      .map(row => !!row.found);
  }

  latest(channel, keys) {
    return new Map(this.local.all(JSON.stringify(keys), channel).map(row => [keys[row.slot], row.metadata]));
  }

  generations(ids) {
    return new Map([...MessagePairIndex.references(this.db, ids)].map(([id, row]) => [id, row.generation]));
  }
}

MessagePairIndex.HEADER = 'x-mousecrew-pair-watermark';

module.exports = MessagePairIndex;
