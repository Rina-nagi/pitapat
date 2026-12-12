'use strict';

const sessionKey = "(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.localSessionId') END)";
const idBoundary = '(SELECT max(id) FROM messages) AS upTo';
const workspaceIndex = 'conversation_origins_export_time';
const sessionIndex = 'idx_messages_export_session';

class ConversationExportPages {
  constructor(db, project) {
    this.project = project;
    for (const sql of [
      `CREATE INDEX IF NOT EXISTS ${workspaceIndex} ON conversation_message_origins
        (partition, workspace_id, original_time, message_id)`,
      `CREATE INDEX IF NOT EXISTS ${sessionIndex} ON messages
        (channel, ${sessionKey}, ts, id)`,
    ]) {
      try { db.exec(sql); }
      catch (error) {
        if ((error.errcode & 0xff) !== 5) throw error;
        process.stderr.write('原话导出索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n');
      }
    }
    this.workspace = this._workspaceQueries(db);
    this.session = this._sessionQueries(db);
  }

  _indexHint(db, name) {
    // 缺失索引会让 INDEXED BY 连准备语句都失败；建索引 BUSY 时必须仍可读。
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)
      ? `INDEXED BY ${name}` : '';
  }

  _workspaceQueries(db) {
    // SQLite 在这里把行值范围只定位到时间，不能用它跳过同戳前缀；主键上界也须禁掉索引推导。
    const select = `SELECT m.*, o.workspace_id, o.window_json, o.original_time AS export_at, o.message_id AS export_id
      FROM conversation_message_origins o ${this._indexHint(db, workspaceIndex)} JOIN messages m ON m.id = o.message_id
      WHERE o.partition = ? AND o.workspace_id = ? AND +m.id <= ? AND o.original_time <= ?`;
    const order = 'ORDER BY export_at, export_id LIMIT ?';
    return {
      bounds: db.prepare(`SELECT ${idBoundary}, (SELECT max(original_time)
        FROM conversation_message_origins WHERE partition = ? AND workspace_id = ?) AS upToAt`),
      first: db.prepare(`${select} ${order}`),
      after: db.prepare(`${select} AND o.original_time = ? AND o.message_id > ?
        UNION ALL ${select} AND o.original_time > ? ${order}`),
    };
  }

  _sessionQueries(db) {
    const select = `SELECT m.*, o.workspace_id, o.window_json, m.ts AS export_at, m.id AS export_id
      FROM messages m ${this._indexHint(db, sessionIndex)} JOIN conversation_message_origins o ON o.message_id = m.id
      WHERE m.channel = ? AND ${sessionKey} = ?
      AND o.partition = ? AND o.workspace_id = ? AND +m.id <= ? AND m.ts <= ?`;
    const order = 'ORDER BY export_at, export_id LIMIT ?';
    return {
      bounds: db.prepare(`SELECT ${idBoundary}, (SELECT max(ts)
        FROM messages WHERE channel = ? AND ${sessionKey} = ?) AS upToAt`),
      first: db.prepare(`${select} ${order}`),
      after: db.prepare(`${select} AND m.ts = ? AND m.id > ?
        UNION ALL ${select} AND m.ts > ? ${order}`),
    };
  }

  bounds(scope, filter) {
    const queries = filter ? this.session : this.workspace;
    const params = filter ? [`dm-${filter.windowId}`, filter.localSessionId] : [scope.partition, scope.workspaceId];
    const row = queries.bounds.get(...params);
    return { upTo: row.upTo ?? 0, upToAt: row.upToAt };
  }

  page(scope, filter, { limit, upTo, upToAt, after }) {
    const queries = filter ? this.session : this.workspace;
    const params = filter ? [`dm-${filter.windowId}`, filter.localSessionId] : [];
    params.push(scope.partition, scope.workspaceId, upTo, upToAt);
    const bindings = after ? [...params, after.at, after.id, ...params, after.at, limit + 1] : [...params, limit + 1];
    const rows = queries[after ? 'after' : 'first'].all(...bindings);
    const scanned = rows.slice(0, limit);
    const last = scanned.at(-1);
    return { entries: this.project(scanned), nextAfter: rows.length > limit
      ? { at: last.export_at, id: last.id } : null };
  }
}

module.exports = ConversationExportPages;
module.exports.sessionIndex = sessionIndex;
