'use strict';

class HomeDeliveryIndex {
  static installed(db) {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'home_delivered_rows_insert'").get();
  }

  static ensure(db) {
    if (this.installed(db)) return;
    db.exec('SAVEPOINT home_delivery_install');
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS home_delivered_pairs (
        home TEXT NOT NULL, target TEXT NOT NULL, pair_key TEXT NOT NULL,
        PRIMARY KEY (home, target, pair_key)
      );
      CREATE INDEX IF NOT EXISTS home_delivered_pairs_key ON home_delivered_pairs(pair_key);
      CREATE TABLE IF NOT EXISTS home_delivered_rows (
        home TEXT NOT NULL, target TEXT NOT NULL, channel TEXT NOT NULL, message_id INTEGER NOT NULL,
        PRIMARY KEY (home, target, channel, message_id)
      );
      CREATE INDEX IF NOT EXISTS home_delivered_rows_message ON home_delivered_rows(message_id);
      CREATE TABLE IF NOT EXISTS home_delivery_progress (
        home TEXT NOT NULL, target TEXT NOT NULL, channel TEXT NOT NULL, last_generation INTEGER NOT NULL,
        cutoff INTEGER NOT NULL, PRIMARY KEY (home, target, channel)
      );
      CREATE TABLE IF NOT EXISTS home_delivery_messages (
        generation INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL UNIQUE,
        channel TEXT NOT NULL, legacy INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS home_delivery_messages_channel ON home_delivery_messages(channel, generation);
      INSERT OR IGNORE INTO home_delivery_messages(message_id, channel, legacy) SELECT id, channel, 1 FROM messages ORDER BY id;
      CREATE TRIGGER IF NOT EXISTS home_delivered_rows_update
        AFTER UPDATE OF id, channel, role, content, ts, metadata ON messages BEGIN
        DELETE FROM home_delivered_rows WHERE message_id = OLD.id;
        DELETE FROM home_delivery_messages WHERE message_id = OLD.id;
        INSERT INTO home_delivery_messages(message_id, channel, legacy) VALUES (NEW.id, NEW.channel, 0);
      END;
      CREATE TRIGGER IF NOT EXISTS home_delivery_messages_delete AFTER DELETE ON messages BEGIN
        DELETE FROM home_delivery_messages WHERE message_id = OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS home_delivered_rows_insert AFTER INSERT ON messages BEGIN
        DELETE FROM home_delivered_rows WHERE message_id = NEW.id;
        INSERT INTO home_delivery_messages(message_id, channel, legacy) VALUES (NEW.id, NEW.channel, 0);
      END;`);
      db.exec('RELEASE home_delivery_install');
    } catch (error) {
      db.exec('ROLLBACK TO home_delivery_install; RELEASE home_delivery_install');
      const SQLITE_BUSY = 5;
      if ((error.errcode & 0xff) !== SQLITE_BUSY) throw error;
      process.stderr.write('搜索送达记录暂未建立：数据库正被另一连接锁住，本机副本保持未知，下次开库重试。\n');
    }
  }

  static exclusion({ home, windows }) {
    return { sql: `NOT EXISTS (SELECT 1 FROM json_each(?) w
      WHERE json_extract(w.value, '$.channel') = s.channel AND (
        EXISTS (SELECT 1 FROM message_pairs p JOIN home_delivered_pairs d
          ON d.pair_key = p.pair_key AND d.home = ? AND d.target = json_extract(w.value, '$.target')
          WHERE p.message_id = s.id)
        OR EXISTS (SELECT 1 FROM home_delivered_rows r
          WHERE r.home = ? AND r.target = json_extract(w.value, '$.target')
            AND r.channel = s.channel AND r.message_id = s.id)))`, params: [JSON.stringify(windows), home, home] };
  }

  constructor(store) {
    this.store = store;
    const db = store.db;
    this.cutoff = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'home_delivery_messages'").get()?.seq ?? 0;
    const legacy = `(g.legacy = 1 OR EXISTS (SELECT 1 FROM message_pairs mp JOIN home_delivered_pairs d
      ON d.pair_key = mp.pair_key WHERE mp.message_id = g.message_id AND d.home <> ?)
      OR EXISTS (SELECT 1 FROM home_delivered_rows r WHERE r.message_id = g.message_id AND r.home <> ?))`;
    this.q = {
      pair: db.prepare('INSERT OR IGNORE INTO home_delivered_pairs VALUES (?, ?, ?)'),
      row: db.prepare(`INSERT OR IGNORE INTO home_delivered_rows
        SELECT ?, ?, ?, m.id FROM messages m WHERE m.id = ? AND m.channel = ? AND m.role = ?
          AND CAST(m.content AS BLOB) = ? AND m.ts = ? AND m.metadata IS ?`),
      begin: db.prepare('INSERT OR IGNORE INTO home_delivery_progress VALUES (?, ?, ?, 0, ?)'),
      progress: db.prepare('SELECT last_generation, cutoff FROM home_delivery_progress WHERE home = ? AND target = ? AND channel = ?'),
      advance: db.prepare(`UPDATE home_delivery_progress SET last_generation = max(last_generation, ?)
        WHERE home = ? AND target = ? AND channel = ?`),
      batch: db.prepare(`SELECT m.id, m.channel, m.role, CAST(m.content AS BLOB) AS content, m.ts, m.metadata, g.generation
        FROM home_delivery_messages g JOIN messages m ON m.id = g.message_id
        WHERE g.channel = ? AND g.generation > ? AND g.generation <= ? ORDER BY g.generation LIMIT ?`),
      snapshot: db.prepare(`SELECT id, channel, role, CAST(content AS BLOB) AS content, ts, metadata
        FROM messages WHERE id IN (SELECT value FROM json_each(?))`),
      legacy: db.prepare(`SELECT message_id FROM home_delivery_messages
        WHERE legacy = 1 AND message_id IN (SELECT value FROM json_each(?))`),
      inspect: db.prepare(`SELECT json_extract(k.value, '$.id') AS id,
        EXISTS (SELECT 1 FROM home_delivered_pairs d
          WHERE d.home = ? AND d.target = ? AND d.pair_key = json_extract(k.value, '$.key'))
        OR EXISTS (SELECT 1 FROM home_delivered_rows r
          WHERE r.home = ? AND r.target = ? AND r.channel = ? AND r.message_id = json_extract(k.value, '$.id')) AS delivered,
        g.generation, ${legacy} AS legacy,
        COALESCE(p.last_generation, 0) AS last_generation, COALESCE(p.cutoff, ?) AS cutoff
        FROM json_each(?) k LEFT JOIN home_delivery_messages g ON g.message_id = json_extract(k.value, '$.id')
        LEFT JOIN home_delivery_progress p ON p.home = ? AND p.target = ? AND p.channel = ?`),
    };
  }

  begin(home, target, channel) {
    this.q.begin.run(home, target, channel, this.cutoff);
  }

  batch(home, target, channel, limit) {
    const progress = this.q.progress.get(home, target, channel);
    return progress ? this.q.batch.all(channel, progress.last_generation, progress.cutoff, limit) : [];
  }

  inspect(home, target, channel, identities) {
    const rows = this.q.inspect.all(home, target, home, target, channel, home, home, this.cutoff,
      JSON.stringify(identities), home, target, channel);
    return { known: new Set(rows.filter(row => row.delivered).map(row => row.id)),
      unknown: new Set(rows.filter(row => !row.delivered && row.legacy && row.generation > row.last_generation && row.generation <= row.cutoff).map(row => row.id)) };
  }

  snapshot(ids) {
    return this.q.snapshot.all(JSON.stringify(ids));
  }

  legacy(ids) {
    return new Set(this.q.legacy.all(JSON.stringify(ids)).map(row => row.message_id));
  }

  confirm(home, target, channel, keys, rows) {
    for (const key of keys) this.q.pair.run(home, target, key);
    for (const row of rows) this.q.row.run(home, target, channel, row.id, channel,
      row.role, Buffer.from(row.content), row.ts, row.metadata);
  }

  record(home, target, channel, keys, rows) {
    return this.store.transaction(() => this.confirm(home, target, channel, keys, rows))();
  }

  finish(home, target, channel, keys, rows, after) {
    return this.store.transaction(() => {
      this.confirm(home, target, channel, keys, rows);
      this.q.advance.run(after, home, target, channel);
    })();
  }
}

module.exports = HomeDeliveryIndex;
