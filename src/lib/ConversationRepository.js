'use strict';

const crypto = require('node:crypto');
const archiveMessage = require('../../kit/core/conversationArchive/ArchiveMessage');
const MovedConversationHistory = require('./MovedConversationHistory');
const ArchiveMessageMapping = require('./ArchiveMessageMapping');
const ConversationExportPages = require('./ConversationExportPages');
const ConversationScopeMove = require('./ConversationScopeMove');
const CustodyConversations = require('./CustodyConversations');

const BATCH_LIMIT = 500;
const MOVE_LIMIT = 200;
const BEFORE_LIMIT = 200;
const MESSAGE_ROW = [
  'SELECT m.*, o.workspace_id, o.partition, o.window_json FROM messages m',
  'LEFT JOIN conversation_message_origins o ON o.message_id = m.id',
].join(' ');

function chunks(values) {
  const list = [];
  for (let at = 0; at < values.length; at += BATCH_LIMIT) list.push(values.slice(at, at + BATCH_LIMIT));
  return list;
}

function marks(count) {
  return Array.from({ length: count }, () => '?').join(', ');
}

function originalTime(value) {
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
}

class ConversationRepository {
  constructor(store) {
    this.store = store;
    this.archiveMapping = new ArchiveMessageMapping(store.db, {
      chunks, marks, messageRow: MESSAGE_ROW,
      projection: entry => ConversationRepository.projection(entry),
      same: (row, entry, window, scope) => this._same(row, entry, window, scope),
    });
    this.deleteListeners = new Set();
    const db = store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_message_origins (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id),
      workspace_id TEXT NOT NULL,
      partition TEXT NOT NULL,
      window_json TEXT NOT NULL,
      original_time INTEGER NOT NULL DEFAULT ${Number.MAX_SAFE_INTEGER}
    );
    CREATE INDEX IF NOT EXISTS conversation_origins_scope
      ON conversation_message_origins(partition, workspace_id, message_id);
    CREATE TABLE IF NOT EXISTS conversation_archive_imports (
      partition TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL REFERENCES messages(id),
      PRIMARY KEY (partition, workspace_id, source_id)
    );
    CREATE INDEX IF NOT EXISTS conversation_archive_imports_message ON conversation_archive_imports(message_id)`);
    this._prepareOriginals(db);
    this.exportPages = new ConversationExportPages(db, rows => this._project(rows));
    this.q = {
      one: db.prepare(`${MESSAGE_ROW} WHERE m.id = ?`),
      window: db.prepare(`${MESSAGE_ROW} WHERE m.channel = ? ORDER BY m.ts, m.id`),
      bind: db.prepare(`INSERT OR IGNORE INTO conversation_message_origins
        (message_id, workspace_id, partition, window_json, original_time) VALUES (?, ?, ?, ?, ?)`),
      imported: db.prepare(`SELECT message_id FROM conversation_archive_imports
        WHERE partition = ? AND workspace_id = ? AND source_id = ?`),
      importedMessage: db.prepare('SELECT 1 FROM conversation_archive_imports WHERE message_id = ?'),
      deleteOrigins: db.prepare(`DELETE FROM conversation_message_origins
        WHERE message_id IN (SELECT value FROM json_each(?))`),
      deleteImports: db.prepare(`DELETE FROM conversation_archive_imports
        WHERE message_id IN (SELECT value FROM json_each(?))`),
      deleteWindowMessages: db.prepare(`DELETE FROM messages
        WHERE channel = ? AND id IN (SELECT value FROM json_each(?))`),
      import: db.prepare('INSERT INTO conversation_archive_imports VALUES (?, ?, ?, ?)'),
      recovered: db.prepare(`SELECT m.*, o.workspace_id, o.partition FROM messages m
        JOIN conversation_message_origins o ON o.message_id = m.id
        WHERE o.partition = ? AND o.workspace_id = ?
        AND json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata ELSE '{}' END,
          '$.conversationArchive.messageId') = ? ORDER BY m.id`),
      entries: db.prepare(`SELECT m.*, o.workspace_id, o.partition, o.window_json FROM messages m
        JOIN conversation_message_origins o ON o.message_id = m.id
        WHERE o.partition = ? AND o.workspace_id = ? ORDER BY m.ts, m.id`),
      after: db.prepare(`SELECT m.*, o.workspace_id, o.window_json FROM messages m
        JOIN conversation_message_origins o ON o.message_id = m.id
        WHERE o.partition = ? AND o.workspace_id = ? AND m.id > ? ORDER BY m.id`),
      before: db.prepare(`SELECT m.*, o.workspace_id, o.window_json, o.original_time
        FROM conversation_message_origins o JOIN messages m ON m.id = o.message_id
        WHERE o.partition = ? AND o.workspace_id = ? AND json_extract(o.window_json, '$.id') = ?
        AND (o.original_time, o.message_id) < (?, ?)
        ORDER BY o.original_time DESC, o.message_id DESC LIMIT ${BEFORE_LIMIT}`),
      unassigned: db.prepare(`SELECT m.* FROM messages m
        LEFT JOIN conversation_message_origins o ON o.message_id = m.id
        WHERE m.channel LIKE 'dm-%' AND o.message_id IS NULL`),
    };
    this._prepareMoves(db);
    this.scopeMove = new ConversationScopeMove({ db,
      rows: scope => this.q.entries.all(scope.partition, scope.workspaceId),
      project: row => this._project([row])[0],
      backupRow: this._backupMoved.bind(this), deleteMessages: this.deleteMessages.bind(this),
      markMoved: this._markMoved.bind(this), targetOf: id => this._moveTarget(this.q.one.get(id)) });
  }

  custody(pairKey) {
    return new CustodyConversations({ store: this.store, line: (row, window) => this._moveLine(row, window, pairKey),
      backup: this._backupMoved.bind(this), remove: this.deleteMessages.bind(this) });
  }

  static projection(entry) {
    return JSON.stringify(['at', 'speaker', 'windowId', 'source', 'content', 'brain', 'model', 'truncated']
      .map(key => entry[key] ?? null));
  }

  _prepareOriginals(db) {
    this.transaction(() => {
      const columns = db.prepare('PRAGMA table_info(conversation_message_origins)').all();
      if (!columns.some(column => column.name === 'original_time')) {
        db.exec(`ALTER TABLE conversation_message_origins
          ADD COLUMN original_time INTEGER NOT NULL DEFAULT ${Number.MAX_SAFE_INTEGER}`);
        const update = db.prepare('UPDATE conversation_message_origins SET original_time = ? WHERE message_id = ?');
        const rows = db.prepare(`SELECT o.message_id, m.ts FROM conversation_message_origins o
          JOIN messages m ON m.id = o.message_id`);
        for (const row of rows.iterate()) update.run(originalTime(row.ts), row.message_id);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS conversation_origins_window_time ON conversation_message_origins
        (partition, workspace_id, json_extract(window_json, '$.id'), original_time DESC, message_id DESC)`);
    });
  }

  _prepareMoves(db) {
    db.exec(`CREATE INDEX IF NOT EXISTS conversation_move_channel_id ON messages(channel, id);
    CREATE TABLE IF NOT EXISTS conversation_device_imports (
      source_device TEXT NOT NULL, source_id INTEGER NOT NULL, projection TEXT NOT NULL,
      message_id INTEGER NOT NULL, target_message TEXT NOT NULL,
      PRIMARY KEY (source_device, source_id, projection)
    );
    CREATE TABLE IF NOT EXISTS conversation_moved_messages (
      backup_id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL,
      message_json TEXT NOT NULL, origin_json TEXT, moved_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_moved_sources (
      partition TEXT NOT NULL, workspace_id TEXT NOT NULL, source_id INTEGER NOT NULL,
      projection TEXT NOT NULL, PRIMARY KEY (partition, workspace_id, source_id, projection)
    );
    CREATE INDEX IF NOT EXISTS conversation_moved_history_anchor ON conversation_moved_messages
      (source_id, json_extract(message_json, '$.channel'), json_extract(message_json, '$.ts'));
    CREATE INDEX IF NOT EXISTS conversation_moved_history_version ON conversation_moved_messages
      (json_extract(message_json, '$.channel'), source_id DESC);
    CREATE INDEX IF NOT EXISTS conversation_device_message ON conversation_device_imports
      (source_device, message_id, source_id);
    CREATE INDEX IF NOT EXISTS conversation_device_source_history ON conversation_device_imports
      (source_device, json_extract(projection, '$[2]'), json_extract(projection, '$[0]') DESC,
        source_id DESC, message_id DESC)`);
    Object.assign(this.q, {
      movePage: db.prepare(`${MESSAGE_ROW} WHERE m.channel = ? AND m.id > ? ORDER BY m.id LIMIT ${MOVE_LIMIT}`),
      moveClaim: db.prepare(`SELECT message_id, target_message FROM conversation_device_imports
        WHERE source_device = ? AND source_id = ? AND projection = ?`),
      claimMove: db.prepare('INSERT INTO conversation_device_imports VALUES (?, ?, ?, ?, ?)'),
      moved: db.prepare(`SELECT 1 FROM conversation_moved_sources
        WHERE partition = ? AND workspace_id = ? AND source_id = ? AND projection = ?`),
      movedScope: db.prepare('SELECT 1 FROM conversation_moved_sources WHERE partition = ? AND workspace_id = ? LIMIT 1'),
      markMoved: db.prepare('INSERT OR IGNORE INTO conversation_moved_sources VALUES (?, ?, ?, ?)'),
      backupMove: db.prepare(`INSERT INTO conversation_moved_messages
        (source_id, message_json, origin_json, moved_at) VALUES (?, ?, ?, ?)`),
      legacySources: db.prepare('SELECT partition, workspace_id, source_id FROM conversation_archive_imports WHERE message_id = ?'),
      pair: db.prepare(`SELECT m.* FROM messages m WHERE channel = ? AND role = ? AND json_valid(metadata)
        AND json_type(metadata, ?) = 'text' AND json_extract(metadata, ?) = ? ORDER BY id LIMIT 1`),
    });
  }

  transaction(action) {
    return this.store.transaction(action)();
  }

  bind(row, window, scope) {
    const projected = { id: window.id, displayName: window.displayName, runner: window.runner,
      model: window.model, pi: { model: window.pi?.model } };
    return this.q.bind.run(row.id, scope.workspaceId, scope.partition, JSON.stringify(projected), originalTime(row.ts)).changes;
  }

  remember(window, scope) {
    const rows = this.q.window.all(`dm-${window.id}`);
    if (!scope) return 0;
    let count = 0;
    for (const row of rows) count += this.bind(row, window, scope);
    return count;
  }

  entries(scope) {
    return this._project(this.q.entries.all(scope.partition, scope.workspaceId));
  }

  after(scope, messageId) {
    return this._project(this.q.after.all(scope.partition, scope.workspaceId, messageId));
  }

  before(scope, windowIds, cursor) {
    const rows = windowIds.flatMap(id => this.q.before.all(scope.partition, scope.workspaceId, id, cursor.at, cursor.id))
      .sort((left, right) => right.original_time - left.original_time || right.id - left.id).slice(0, BEFORE_LIMIT);
    const last = rows.at(-1);
    return { entries: this._project(rows), nextBefore: rows.length === BEFORE_LIMIT
      ? { at: last.original_time, id: last.id } : null };
  }

  findUserDm(scope, dmId) {
    return this.store.db.prepare(`SELECT m.id, m.ts FROM messages m
      JOIN conversation_message_origins o ON o.message_id = m.id
      WHERE o.partition = ? AND o.workspace_id = ? AND m.channel LIKE 'dm-%' AND m.role = 'user'
      AND json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata ELSE '{}' END, '$.dmId') = ?
      ORDER BY m.id DESC LIMIT 1`).get(scope.partition, scope.workspaceId, dmId);
  }

  // 删话的唯一口；缓存那类台账在这里作废，删话本身照旧。（回滚了也作废，重读就对。）
  onDelete(listener) {
    this.deleteListeners.add(listener);
  }

  onScopeChange(listener) {
    this.scopeMove.onChanged(listener);
  }

  backupScope(scope) {
    return this.scopeMove.backup(scope);
  }

  moveScope(from, to) {
    return this.scopeMove.move(from, to);
  }

  _project(rows) {
    const entries = [];
    for (const row of rows) {
      const window = { ...JSON.parse(row.window_json), workspace: row.workspace_id };
      const { entry } = archiveMessage(row, window);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  exportPage(scope, filter, page) {
    return this.exportPages.page(scope, filter, page);
  }

  exportBounds(scope, filter) {
    return this.exportPages.bounds(scope, filter);
  }

  wasImported(messageId) {
    return !!this.q.importedMessage.get(messageId);
  }

  archiveMessageId(entry, scope) {
    return this.archiveMessageIds([entry], scope)[0];
  }

  archiveMessageIds(entries, scope) {
    return this.archiveMapping.all(entries, scope);
  }

  archiveMessageIdsFor(entries, scope, messageIds) {
    return this.archiveMapping.targets(entries, scope, messageIds);
  }

  deleteMessages(windowId, messageIds) {
    const channel = `dm-${windowId}`;
    for (const listener of this.deleteListeners) {
      try { listener(messageIds); } catch { /* 通知失败不拦删话 */ }
    }
    const ids = JSON.stringify(messageIds);
    return this.store.transaction(() => {
      this.q.deleteImports.run(ids);
      this.q.deleteOrigins.run(ids);
      if (this.q.deleteWindowMessages.run(channel, ids).changes !== messageIds.length) throw new Error('message deletion failed');
    })();
  }

  _same(row, entry, window, scope) {
    if (!row || row.channel !== `dm-${entry.windowId}`) return false;
    if (row.workspace_id !== null && (row.workspace_id !== scope.workspaceId || row.partition !== scope.partition)) return false;
    const projected = archiveMessage(row, window).entry;
    return projected && ConversationRepository.projection(projected) === ConversationRepository.projection(entry);
  }

  import(entry, scope) {
    if (this.wasMoved(entry, scope)) return 'duplicate';
    const window = { id: entry.windowId, displayName: entry.speaker, workspace: scope.workspaceId,
      runner: entry.brain, model: entry.model, pi: { model: entry.model } };
    const mapped = this.q.imported.get(scope.partition, scope.workspaceId, entry.messageId);
    if (mapped) {
      const row = this.q.one.get(mapped.message_id);
      if (!this._same(row, entry, window, scope)) throw Object.assign(new Error('import conflict'), { code: 'import_conflict' });
      this.bind(row, window, scope);
      return 'duplicate';
    }
    const existing = this.q.one.get(entry.messageId);
    if (this._same(existing, entry, window, scope)) {
      this.bind(existing, window, scope);
      return 'duplicate';
    }
    const recovered = this.q.recovered.all(scope.partition, scope.workspaceId, entry.messageId)
      .find(row => this._same(row, entry, window, scope));
    if (recovered) {
      this.q.import.run(scope.partition, scope.workspaceId, entry.messageId, recovered.id);
      return 'duplicate';
    }
    const row = this._insertEntry(entry, window, scope, this._entryMetadata(entry));
    this.q.import.run(scope.partition, scope.workspaceId, entry.messageId, row.id);
    return existing ? 'collision' : 'imported';
  }

  _entryMetadata(entry) {
    return { source: entry.source === 'TG' ? 'telegram' : 'app',
      caller: entry.source === 'TG' ? 'dm:telegram' : entry.source === '心跳' ? 'heartbeat' : 'dm',
      conversationArchive: { messageId: entry.messageId, truncated: entry.truncated === true } };
  }

  _insertEntry(entry, window, scope, metadata) {
    const inserted = this.store.msg.insert.run(`dm-${window.id}`, Object.hasOwn(entry, 'model') ? 'assistant' : 'user',
      entry.content, entry.at, JSON.stringify(metadata));
    const row = this.q.one.get(Number(inserted.lastInsertRowid));
    this.bind(row, window, scope);
    return this.q.one.get(row.id);
  }

  wasMoved(entry, scope) {
    return !!this.q.moved.get(scope.partition, scope.workspaceId, entry.messageId, ConversationRepository.projection(entry));
  }

  hasMoved(scope) {
    return !!this.q.movedScope.get(scope.partition, scope.workspaceId);
  }

  matchMoved(device, windowId, identities) {
    if (!identities.length) return [];
    const rows = this.store.db.prepare(`SELECT c.source_id, c.projection, c.target_message,
      m.*, o.workspace_id, o.partition, o.window_json FROM conversation_device_imports c
      JOIN messages m ON m.id = c.message_id
      LEFT JOIN conversation_message_origins o ON o.message_id = m.id
      WHERE c.source_device = ? AND m.channel = ? AND c.source_id IN (${marks(identities.length)})`)
      .all(device, `dm-${windowId}`, ...identities.map(item => item.messageId));
    const matches = new Set(rows.filter(row => this._moveTarget(row) === row.target_message)
      .map(row => `${row.source_id}:${row.projection}`));
    return identities.map(item => matches.has(`${item.messageId}:${item.projection}`));
  }

  _moveLine(row, window, pairKey) {
    const entry = MovedConversationHistory.entry(row, window);
    return entry ? { homeIdentityId: window.homeIdentity.id, entry, pairKey: pairKey(row) } : null;
  }

  *_moving(window, pairKey) {
    for (const row of this.q.window.iterate(`dm-${window.id}`)) {
      const line = this._moveLine(row, window, pairKey);
      if (line) yield { row, line };
    }
  }

  moveManifest(window, pairKey) {
    const hash = crypto.createHash('sha256');
    let count = 0;
    for (const { line } of this._moving(window, pairKey)) {
      hash.update(JSON.stringify(line) + '\n');
      count += 1;
    }
    return { count, digest: hash.digest('hex') };
  }

  movePage(window, after, pairKey, bytes) {
    const rows = [];
    let used = 0, cursor = after, scanned = 0;
    for (const row of this.q.movePage.iterate(`dm-${window.id}`, after)) {
      const line = this._moveLine(row, window, pairKey);
      const size = line ? Buffer.byteLength(JSON.stringify(line)) + (rows.length ? 1 : 0) : 0;
      if (used + size > bytes) {
        if (!rows.length) throw Object.assign(new Error('一条原话超过搬迁请求上限'), { code: 'row_too_large' });
        return { rows, after: cursor, done: false };
      }
      if (line) rows.push(line);
      used += size;
      cursor = row.id;
      scanned += 1;
    }
    return { rows, after: cursor, done: scanned < MOVE_LIMIT };
  }

  validMove(line, window) {
    const entry = line.entry;
    const row = { id: entry.messageId, role: Object.hasOwn(entry, 'model') ? 'assistant' : 'user',
      ts: entry.at, content: entry.content, metadata: this._entryMetadata(entry) };
    const projected = archiveMessage(row, { ...window, id: entry.windowId, displayName: entry.speaker,
      runner: entry.brain, model: entry.model, pi: { model: entry.model } }).entry;
    return projected && ConversationRepository.projection(projected) === ConversationRepository.projection(entry);
  }

  importMoved(device, items, pairKey, decodePairKey) {
    return this.transaction(() => {
      const result = { imported: 0, duplicate: 0 };
      for (const item of items) result[this._importMoved(device, item, pairKey, decodePairKey)] += 1;
      return result;
    });
  }

  _importMoved(device, { line, window, scope }, pairKey, decodePairKey) {
    const projection = ConversationRepository.projection(line.entry);
    const claim = this.q.moveClaim.get(device, line.entry.messageId, projection);
    if (claim) {
      const row = this.q.one.get(claim.message_id);
      if (!row || row.channel !== `dm-${window.id}` || this._moveTarget(row) !== claim.target_message)
        throw Object.assign(new Error('家里已收下的原话发生变化，未搬动本机原件'), { code: 'import_conflict' });
      return 'duplicate';
    }
    const pair = decodePairKey(line.pairKey);
    const field = pair && `$.${pair.field}`;
    const existing = pair && this.q.pair.get(`dm-${window.id}`, pair.role, field, field, pair.value);
    let row = existing && pairKey(existing) === line.pairKey ? existing : null;
    const already = !!row;
    const origin = { ...window, displayName: line.entry.speaker, runner: line.entry.brain,
      model: line.entry.model, pi: { model: line.entry.model } };
    if (!row) {
      const metadata = this._entryMetadata(line.entry);
      if (pair) metadata[pair.field] = pair.value;
      if (line.entry.localSessionId) metadata.localSessionId = line.entry.localSessionId;
      row = this._insertEntry(line.entry, origin, scope, metadata);
    } else {
      this.bind(row, origin, scope);
      row = this.q.one.get(row.id);
    }
    this.q.claimMove.run(device, line.entry.messageId, projection, row.id, this._moveTarget(row));
    return already ? 'duplicate' : 'imported';
  }

  _moveTarget(row) {
    return JSON.stringify([row.channel, row.role, row.ts, row.content, row.metadata,
      row.workspace_id, row.partition, row.window_json]);
  }

  moveWindow(window, scope, expected, pairKey) {
    return this.transaction(() => {
      const actual = this.moveManifest(window, pairKey);
      if (actual.count !== expected.count || actual.digest !== expected.digest)
        throw Object.assign(new Error('本机原话数量或内容已变化，未挪动，请重试'), { code: 'count_changed' });
      const rows = [...this._moving(window, pairKey)];
      for (const { row, line } of rows) this._backupMoved(row, scope, line.entry);
      this.deleteMessages(window.id, rows.map(({ row }) => row.id));
      return { moved: rows.length };
    });
  }

  _backupMoved(row, scope, entry) {
    const { workspace_id, partition, window_json, ...message } = row;
    const origin = window_json ? { workspace_id, partition, window_json } : null;
    this.q.backupMove.run(row.id, JSON.stringify(message), origin && JSON.stringify(origin), new Date().toISOString());
    this._markMoved(row, scope, entry);
  }

  _markMoved(row, scope, entry) {
    const { partition, workspace_id } = row;
    const projection = ConversationRepository.projection(entry);
    const sources = this.q.legacySources.all(row.id);
    sources.push({ partition: partition ?? scope.partition, workspace_id: workspace_id ?? scope.workspaceId, source_id: row.id });
    for (const source of sources)
      this.q.markMoved.run(source.partition, source.workspace_id, source.source_id, projection);
  }

  unknownWindows(knownWithoutWorkspace) {
    const unknown = new Map();
    for (const row of this.q.unassigned.all()) {
      const id = row.channel.slice(3);
      if (knownWithoutWorkspace.has(id)) continue;
      if (!archiveMessage(row, { id, displayName: id, workspace: 'unknown' }).entry) continue;
      unknown.set(id, (unknown.get(id) || 0) + 1);
    }
    return unknown;
  }
}

ConversationRepository.MOVE_LIMIT = MOVE_LIMIT;
module.exports = ConversationRepository;
