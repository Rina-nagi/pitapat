'use strict';

const BATCH_SIZE = 256;
const ELIGIBLE = "role IN ('user', 'assistant') AND content != ''";

function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function detach(db) {
  const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name GLOB 'messages_search_*' OR name GLOB 'message_search_*')").all();
  for (const row of triggers) db.exec(`DROP TRIGGER "${row.name.replace(/"/g, '""')}"`);
  db.exec('DROP TABLE IF EXISTS message_search_progress');
}

function clearDetached(db) {
  transaction(db, () => {
    detach(db);
    db.exec('DROP TABLE IF EXISTS message_search');
  });
}

function clearFts(db) {
  try { transaction(db, () => db.exec('DROP TABLE IF EXISTS message_search_fts')); }
  catch (error) {
    transaction(db, () => {
      // 缺模块时影子表是普通表；保留配置和空树结构，才能通过恢复开库的完整性检查。
      const tables = db.prepare(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'
        AND name IN ('message_search_fts_data', 'message_search_fts_idx', 'message_search_fts_docsize')`).all();
      for (const { name } of tables) {
        if (name === 'message_search_fts_data') {
          // FTS5 结构头前四字节为配置 cookie，其后三个零 varint 表示空树。
          db.exec(`DELETE FROM message_search_fts_data WHERE id NOT IN (1, 10);
            UPDATE message_search_fts_data SET block = X'' WHERE id = 1;
            UPDATE message_search_fts_data SET block = CAST(substr(block, 1, 4) || X'000000' AS BLOB) WHERE id = 10;`);
        } else db.exec(`DELETE FROM "${name.replace(/"/g, '""')}"`);
      }
    });
    throw error;
  }
}

function disable(db) {
  const active = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'message_search_progress'").get();
  clearDetached(db);
  try { clearFts(db); }
  catch {
    process.stderr.write('全文索引清理未完成，搜索暂不可用；消息仍保存。\n');
    return;
  }
  if (active) process.stderr.write('搜索索引不可用，消息仍保存；索引恢复后将重新补齐。\n');
}

function prepareSearchWrites(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'message_search_progress'").get()) return false;
  try {
    db.exec('SAVEPOINT message_search_probe');
    try {
      const columns = new Set(db.prepare('PRAGMA table_xinfo(message_search)').all().map(row => row.name));
      if (!columns.has('folded_content') || !columns.has('encoded_channel')) throw new Error('search_schema_unavailable');
      db.exec(`INSERT INTO message_search(channel, role, content, ts) VALUES('dm-index-check', 'user', 'search write check', '');
        DELETE FROM message_search WHERE id = last_insert_rowid();`);
    } finally { db.exec('ROLLBACK TO message_search_probe; RELEASE message_search_probe'); }
  } catch (error) {
    const SQLITE_BUSY = 5;
    if ((error.errcode & 0xff) !== SQLITE_BUSY) disable(db);
    return false;
  }
  return true;
}

function install(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'message_search_progress'").get()) {
    clearDetached(db);
    clearFts(db);
  }
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_search (
        id INTEGER PRIMARY KEY, channel TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, ts TEXT,
        folded_content TEXT GENERATED ALWAYS AS (lower(content)) VIRTUAL,
        encoded_channel TEXT GENERATED ALWAYS AS ('[' || hex(channel) || ']') VIRTUAL
      );
      CREATE INDEX IF NOT EXISTS idx_message_search_time ON message_search(ts, id);
      CREATE INDEX IF NOT EXISTS idx_message_search_channel ON message_search(channel, ts, id);
      CREATE VIRTUAL TABLE IF NOT EXISTS message_search_fts USING fts5(
        folded_content, encoded_channel, content='message_search', content_rowid='id', tokenize='trigram case_sensitive 1'
      );
      INSERT INTO message_search_fts(message_search_fts, rank) VALUES('secure-delete', 1);
      CREATE TABLE IF NOT EXISTS message_search_progress (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), last_id INTEGER NOT NULL, cutoff INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO message_search_progress SELECT 1, 0, COALESCE(MAX(id), 0) FROM messages;
      CREATE TRIGGER IF NOT EXISTS message_search_insert AFTER INSERT ON message_search BEGIN
        INSERT INTO message_search_fts(rowid, folded_content, encoded_channel)
          VALUES(new.id, new.folded_content, new.encoded_channel);
      END;
      CREATE TRIGGER IF NOT EXISTS message_search_delete AFTER DELETE ON message_search BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, folded_content, encoded_channel)
          VALUES('delete', old.id, old.folded_content, old.encoded_channel);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_search_insert AFTER INSERT ON messages
        WHEN new.role IN ('user', 'assistant') AND new.content != ''
        BEGIN
          INSERT INTO message_search(id, channel, role, content, ts) VALUES(new.id, new.channel, new.role, new.content, new.ts);
        END;
      CREATE TRIGGER IF NOT EXISTS messages_search_delete AFTER DELETE ON messages BEGIN
        DELETE FROM message_search WHERE id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS messages_search_update AFTER UPDATE OF content, role, channel, ts ON messages BEGIN
        DELETE FROM message_search WHERE id = old.id;
        INSERT INTO message_search(id, channel, role, content, ts) SELECT new.id, new.channel, new.role, new.content, new.ts
          WHERE new.role IN ('user', 'assistant') AND new.content != '';
      END;
    `);
  });
}

function progress(db) {
  return db.prepare('SELECT last_id, cutoff FROM message_search_progress WHERE singleton = 1').get();
}

function backfillBatch(db) {
  return transaction(db, () => {
    const state = progress(db);
    if (state.last_id >= state.cutoff) return false;
    const rows = db.prepare('SELECT id FROM messages WHERE id > ? AND id <= ? ORDER BY id LIMIT ?')
      .all(state.last_id, state.cutoff, BATCH_SIZE);
    const edge = rows.length === BATCH_SIZE ? rows.at(-1).id : state.cutoff;
    db.prepare(`INSERT INTO message_search(id, channel, role, content, ts) SELECT id, channel, role, content, ts FROM messages
      WHERE id > ? AND id <= ? AND ${ELIGIBLE} ON CONFLICT(id) DO NOTHING`).run(state.last_id, edge);
    db.prepare('UPDATE message_search_progress SET last_id = ? WHERE singleton = 1').run(edge);
    return edge < state.cutoff;
  });
}

module.exports = { install, progress, backfillBatch, disable, prepareSearchWrites };
