'use strict';

const RETAIN = 1000;

class MemoryRecallLog {
  constructor(store) {
    this.store = store;
    const db = store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS memory_recall_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      partition TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      window_id TEXT NOT NULL,
      local_session_id TEXT,
      message_id INTEGER NOT NULL,
      message_at TEXT NOT NULL,
      message_channel TEXT,
      mode TEXT NOT NULL,
      error_code TEXT,
      surfaced TEXT NOT NULL,
      blocked TEXT NOT NULL,
      raw TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS memory_recall_log_scope
      ON memory_recall_log(partition, workspace_id, at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS memory_recall_window_state (
      window_id TEXT NOT NULL,
      local_session_id TEXT,
      entry_id INTEGER NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY (window_id, entry_id)
    );`);
    const columns = db.prepare('PRAGMA table_info(memory_recall_log)').all().map(col => col.name);
    if (!columns.includes('error_code')) db.exec('ALTER TABLE memory_recall_log ADD COLUMN error_code TEXT');
    if (!columns.includes('raw')) db.exec("ALTER TABLE memory_recall_log ADD COLUMN raw TEXT NOT NULL DEFAULT '[]'");
    if (!columns.includes('message_channel')) db.exec('ALTER TABLE memory_recall_log ADD COLUMN message_channel TEXT');
    this.q = {
      windowState: db.prepare(`SELECT local_session_id, entry_id, at
        FROM memory_recall_window_state WHERE window_id = ?`),
      // 无持久会话的窗口只留最近一次浮现的冷却时刻，不积累本段已浮的条目。
      clearPriorState: db.prepare(`DELETE FROM memory_recall_window_state
        WHERE window_id = ? AND (local_session_id IS NULL OR local_session_id IS NOT ?)`),
      surface: db.prepare(`INSERT INTO memory_recall_window_state (window_id, local_session_id, entry_id, at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (window_id, entry_id) DO UPDATE SET at = excluded.at`),
      insert: db.prepare(`INSERT INTO memory_recall_log
        (at, partition, workspace_id, window_id, local_session_id, message_id, message_at, message_channel, mode, error_code, surfaced, blocked, raw)
        VALUES (?, ?, ?, ?, ?, ?, ?,
          (SELECT channel FROM messages WHERE id = ? AND role = 'user' AND ts = ?), ?, ?, ?, ?, ?)`),
      trim: db.prepare(`DELETE FROM memory_recall_log WHERE id IN (
        SELECT id FROM memory_recall_log WHERE partition = ? AND workspace_id = ?
        ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?)`),
      list: db.prepare(`SELECT r.id, r.at, r.window_id, r.message_id, r.mode, r.error_code, r.surfaced, r.blocked, r.raw,
          m.content AS message
        FROM memory_recall_log r
        LEFT JOIN messages m ON m.id = r.message_id AND m.channel = COALESCE(r.message_channel, 'dm-' || r.window_id)
          AND m.role = 'user' AND m.ts = r.message_at
        WHERE r.partition = ? AND r.workspace_id = ? ORDER BY r.at DESC, r.id DESC LIMIT ?`),
    };
  }

  windowState(windowId, localSessionId) {
    const seen = new Set();
    let lastAt = null;
    for (const row of this.q.windowState.all(windowId)) {
      if (localSessionId != null && row.local_session_id === localSessionId) seen.add(row.entry_id);
      const at = Date.parse(row.at);
      lastAt = lastAt === null ? at : Math.max(lastAt, at);
    }
    return { seen, lastAt };
  }

  record({ at, scope, windowId, localSessionId, messageId, messageAt, surfaced, blocked, raw = [], mode = 'keys', errorCode = null }) {
    const { partition, workspaceId } = scope;
    this.store.transaction(() => {
      this.q.insert.run(at, partition, workspaceId, windowId, localSessionId, messageId, messageAt, messageId, messageAt,
        mode, errorCode, JSON.stringify(surfaced), JSON.stringify(blocked), JSON.stringify(raw));
      this.q.trim.run(partition, workspaceId, RETAIN);
      if (surfaced.length || raw.length) {
        this.q.clearPriorState.run(windowId, localSessionId);
        for (const { entryId } of surfaced) this.q.surface.run(windowId, localSessionId, entryId, at);
        // 原话浮了也把这扇窗的冷却从这一刻算；0 不是记忆条目号（从 1 起），这一行只被 lastAt 用到。
        if (raw.length) this.q.surface.run(windowId, localSessionId, 0, at);
      }
    })();
  }

  list(scope, limit) {
    return this.q.list.all(scope.partition, scope.workspaceId, limit);
  }

  moveScope(from, to) {
    return this.store.db.prepare(`UPDATE memory_recall_log SET partition = ?, workspace_id = ?
      WHERE partition = ? AND workspace_id = ?`)
      .run(to.partition, to.workspaceId, from.partition, from.workspaceId).changes;
  }
}

module.exports = MemoryRecallLog;
