'use strict';

// 记忆条目的两张表。范围永远是 { partition, workspaceId }——条目按工作区挂，不按窗口。
// source / status 的取值只在代码里（memory-library.js），不写进 CHECK：多一处名单就多一处会
// 跟代码 disagree 的地方。编号用 AUTOINCREMENT：删掉一条再写，新条目不能拿到旧 ID——界面上的
// 旧列表、迟到的重试、similar:<id> 都只带 ID，复用就会改错、删错。
// 六个加成字段（topics、valence、arousal、tension、confidence、links）可以不填：老库里没有这
// 几列，起来时照 MemoryRecallLog 那份的样子补，旧行一行不动、读出来是空的。
const { createHash } = require('node:crypto');
const contentHash = require('../../kit/core/memory/contentHash');
const { LIMIT, fail } = require('../../kit/core/memory/MemoryMoveTransfer');
const { REQUEST_BYTES } = require('./dm-attachments');
const JSON_COLUMNS = ['topics', 'links'];
const BONUS_COLUMNS = [
  ['topics', 'TEXT'],
  ['valence', 'REAL'],
  ['arousal', 'REAL'],
  ['tension', 'REAL'],
  ['confidence', 'REAL'],
  ['links', 'TEXT'],
];

const SCOPE_SQL = 'm.partition = ? AND m.workspace_id = ?';
const IDS_SQL = 'm.id IN (SELECT value FROM json_each(?))';

function memorySearch(query) {
  if (!query) return { sql: '1', params: [] };
  return {
    sql: `(instr(memory_fold(m.title), ?) > 0 OR instr(memory_fold(m.content), ?) > 0
      OR instr(memory_fold(m.focus), ?) > 0 OR EXISTS (
        SELECT 1 FROM memory_keys k WHERE k.entry_id = m.id AND instr(memory_fold(k.word), ?) > 0
      ))`,
    params: [query, query, query, query],
  };
}

function memoryFilter(query, status) {
  const search = memorySearch(query);
  return status ? { sql: `m.status = ? AND ${search.sql}`, params: [status, ...search.params] } : search;
}

class MemoryRepository {
  constructor(store) {
    this.store = store;
    const db = store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS memory_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      partition TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      title TEXT,
      focus TEXT,
      happened_at TEXT,
      type TEXT,
      quote TEXT,
      quote_checked INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      review_reason TEXT,
      topics TEXT,
      valence REAL,
      arousal REAL,
      tension REAL,
      confidence REAL,
      links TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_entries_scope
      ON memory_entries(partition, workspace_id, updated_at);
    CREATE INDEX IF NOT EXISTS memory_entries_hash
      ON memory_entries(partition, workspace_id, content_hash);
    CREATE INDEX IF NOT EXISTS memory_entries_move_page
      ON memory_entries(partition, workspace_id, id);
    CREATE TABLE IF NOT EXISTS memory_keys (
      entry_id INTEGER NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      word TEXT NOT NULL,
      PRIMARY KEY (entry_id, kind, word)
    )`);
    // 老库没有这几列；补列要在下面那批 prepare 之前——先准备出来的语句拿的是旧列名。
    const existing = db.prepare('PRAGMA table_info(memory_entries)').all().map((column) => column.name);
    for (const [name, type] of BONUS_COLUMNS) {
      if (!existing.includes(name)) db.exec(`ALTER TABLE memory_entries ADD COLUMN ${name} ${type}`);
    }
    db.function('memory_fold', { deterministic: true }, value => value?.toLocaleLowerCase() ?? null);
    this.q = {
      scope: db.prepare(`SELECT * FROM memory_entries WHERE partition = ? AND workspace_id = ?
        ORDER BY updated_at DESC, id DESC`),
      get: db.prepare('SELECT * FROM memory_entries WHERE id = ?'),
      // 连线只能连同一个工作区库里的条目：别的工作区、不存在的都算连不上。
      inScope: db.prepare(`SELECT id FROM memory_entries
        WHERE id = ? AND partition = ? AND workspace_id = ?`),
      keys: db.prepare('SELECT kind, word FROM memory_keys WHERE entry_id = ? ORDER BY kind, word'),
      insert: db.prepare(`INSERT INTO memory_entries
        (partition, workspace_id, content, content_hash, title, focus, happened_at, type, quote,
         quote_checked, source, status, review_reason, topics, valence, arousal, tension, confidence,
         links, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      insertKey: db.prepare('INSERT INTO memory_keys (entry_id, kind, word) VALUES (?, ?, ?)'),
      clearKeys: db.prepare('DELETE FROM memory_keys WHERE entry_id = ?'),
      update: db.prepare(`UPDATE memory_entries SET content = ?, content_hash = ?, title = ?, focus = ?,
        happened_at = ?, type = ?, quote = ?, quote_checked = ?, topics = ?, valence = ?, arousal = ?,
        tension = ?, confidence = ?, links = ?, updated_at = ? WHERE id = ?`),
      approve: db.prepare(`UPDATE memory_entries SET status = 'current', review_reason = NULL,
        updated_at = ? WHERE id = ?`),
      remove: db.prepare('DELETE FROM memory_entries WHERE id = ?'),
    };
  }

  transaction(action) {
    return this.store.transaction(action)();
  }

  all(scope) {
    return this.q.scope.all(scope.partition, scope.workspaceId);
  }

  custodyScopes() {
    return this.store.db.prepare("SELECT partition, workspace_id AS workspaceId, COUNT(*) AS count FROM memory_entries WHERE partition <> '' GROUP BY partition, workspace_id").all();
  }

  movePage(scope, after = 0) {
    const rows = this.store.db.prepare(`SELECT * FROM memory_entries
      WHERE partition = ? AND workspace_id = ? AND id > ? ORDER BY id LIMIT ?`)
      .iterate(scope.partition, scope.workspaceId, after, LIMIT);
    const items = [];
    let used = 1024, cursor = after;
    for (const row of rows) {
      const entry = this.moveEntry(row), size = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (used + size > REQUEST_BYTES) {
        if (!items.length) fail('row_too_large');
        return { items, after: cursor, done: false };
      }
      items.push(entry);
      used += size;
      cursor = row.id;
    }
    return { items, after: cursor, done: items.length < LIMIT };
  }

  moveEntry(row) {
    const links = this.bonusValues(row).links ?? [];
    const { workspaceId, ...entry } = this.entry(row, new Set(links.map(link => link.to)));
    return entry;
  }

  moveManifest(scope) {
    const hash = createHash('sha256').update(JSON.stringify(scope) + '\n');
    let count = 0, after = 0;
    for (;;) {
      const page = this.movePage(scope, after);
      for (const entry of page.items) hash.update(JSON.stringify(entry) + '\n');
      count += page.items.length;
      if (page.done) return { count, digest: hash.digest('hex') };
      after = page.after;
    }
  }

  sameContent(scope, content) {
    return this.store.db.prepare(`SELECT * FROM memory_entries
      WHERE partition = ? AND workspace_id = ? AND content_hash = ? AND content = ? ORDER BY id LIMIT 1`)
      .get(scope.partition, scope.workspaceId, contentHash(content), content);
  }

  insertMoved(scope, entry) {
    const id = this.insert({ ...entry, ...scope,
      ...this.bonusColumns({ ...entry, links: [] }), reviewReason: /^similar:\d+$/.test(entry.reviewReason) ? null : entry.reviewReason,
      contentHash: contentHash(entry.content) });
    this.insertKeys(id, [['trigger', entry.triggers], ['alias', entry.aliases], ['anti', entry.antiTriggers]]);
    return id;
  }

  mergeMoved(id, entry) {
    const insert = this.store.db.prepare('INSERT OR IGNORE INTO memory_keys (entry_id, kind, word) VALUES (?, ?, ?)');
    for (const [kind, words] of [['trigger', entry.triggers], ['alias', entry.aliases], ['anti', entry.antiTriggers]])
      for (const word of words) insert.run(id, kind, word);
    this.store.db.prepare(`UPDATE memory_entries SET status = CASE
      WHEN status = 'review' AND ? = 'current' THEN 'current' ELSE status END WHERE id = ?`)
      .run(entry.status, id);
  }

  moveReferences(id, links, reviewReason) {
    this.store.db.prepare('UPDATE memory_entries SET links = ?, review_reason = ? WHERE id = ?')
      .run(JSON.stringify(links), reviewReason, id);
  }

  moveAway(scope, expected) {
    return this.transaction(() => {
      const actual = this.moveManifest(scope);
      if (actual.count !== expected.count || actual.digest !== expected.digest)
        throw Object.assign(new Error('本机记忆数量或内容已变化'), { code: 'count_changed' });
      this.store.db.exec(`CREATE TABLE IF NOT EXISTS memory_moved_entries (
        backup_id INTEGER PRIMARY KEY, original_id INTEGER NOT NULL,
        entry_json TEXT NOT NULL, keys_json TEXT NOT NULL, moved_at TEXT NOT NULL
      )`);
      this.store.db.prepare(`INSERT INTO memory_moved_entries (original_id, entry_json, keys_json, moved_at)
        SELECT m.id, json_object('partition', m.partition, 'workspace_id', m.workspace_id,
          'content', m.content, 'content_hash', m.content_hash, 'title', m.title, 'focus', m.focus,
          'happened_at', m.happened_at, 'type', m.type, 'quote', m.quote, 'quote_checked', m.quote_checked,
          'source', m.source, 'status', m.status, 'review_reason', m.review_reason, 'topics', m.topics,
          'valence', m.valence, 'arousal', m.arousal, 'tension', m.tension, 'confidence', m.confidence,
          'links', m.links, 'created_at', m.created_at, 'updated_at', m.updated_at),
          (SELECT json_group_array(json_object('kind', k.kind, 'word', k.word))
            FROM memory_keys k WHERE k.entry_id = m.id), ?
        FROM memory_entries m WHERE m.partition = ? AND m.workspace_id = ?`)
        .run(new Date().toISOString(), scope.partition, scope.workspaceId);
      this.store.db.prepare('DELETE FROM memory_entries WHERE partition = ? AND workspace_id = ?')
        .run(scope.partition, scope.workspaceId);
      return { moved: actual.count };
    });
  }

  moveScope(from, to) {
    return this.store.db.prepare(`UPDATE memory_entries SET partition = ?, workspace_id = ?
      WHERE partition = ? AND workspace_id = ?`)
      .run(to.partition, to.workspaceId, from.partition, from.workspaceId).changes;
  }

  page(scope, { query, status, cursor, limit }) {
    const filter = memoryFilter(query, status);
    const after = cursor ? 'AND (m.updated_at, m.id) < (?, ?)' : '';
    const position = cursor ? [cursor.at, cursor.id] : [];
    return this.store.db.prepare(`SELECT m.* FROM memory_entries m WHERE ${SCOPE_SQL}
      AND ${filter.sql} ${after} ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`)
      .all(scope.partition, scope.workspaceId, ...filter.params, ...position, limit);
  }

  pageCounts(scope, { query, status }) {
    const filter = memoryFilter(query, status);
    return this.store.db.prepare(`SELECT COUNT(*) AS total,
      COUNT(*) FILTER (WHERE m.status = 'review') AS reviewCount,
      COUNT(*) FILTER (WHERE ${filter.sql}) AS matched FROM memory_entries m WHERE ${SCOPE_SQL}`)
      .get(...filter.params, scope.partition, scope.workspaceId);
  }

  rowsByIds(scope, ids) {
    if (!ids.length) return [];
    return this.store.db.prepare(`SELECT m.* FROM memory_entries m WHERE ${IDS_SQL} AND ${SCOPE_SQL}`)
      .all(JSON.stringify(ids), scope.partition, scope.workspaceId);
  }

  liveIdsAmong(scope, ids) {
    if (!ids.size) return new Set();
    const found = this.store.db.prepare(`SELECT m.id FROM memory_entries m WHERE ${IDS_SQL} AND ${SCOPE_SQL}`)
      .all(JSON.stringify([...ids]), scope.partition, scope.workspaceId);
    return new Set(found.map(row => row.id));
  }

  entries(rows, liveIds) {
    if (!rows.length) return [];
    const grouped = new Map(rows.map(row => [row.id, { trigger: [], alias: [], anti: [] }]));
    const keys = this.store.db.prepare(`SELECT entry_id, kind, word FROM memory_keys
      WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id, kind, word`)
      .all(JSON.stringify([...grouped.keys()]));
    for (const key of keys) grouped.get(key.entry_id)[key.kind]?.push(key.word);
    return rows.map(row => this.entry(row, liveIds, grouped.get(row.id)));
  }

  get(id) {
    return this.q.get.get(id) || null;
  }

  // 六列在库里：topics / links 是 JSON 文本，四个数是 REAL，没填的是 NULL。
  bonusColumns(values) {
    const columns = {};
    for (const [name] of BONUS_COLUMNS) {
      const value = values?.[name] ?? null;
      columns[name] = JSON_COLUMNS.includes(name) && value !== null ? JSON.stringify(value) : value;
    }
    return columns;
  }

  bonusValues(row) {
    const values = {};
    for (const [name] of BONUS_COLUMNS) {
      values[name] = JSON_COLUMNS.includes(name)
        ? (typeof row[name] === 'string' ? JSON.parse(row[name]) : null)
        : row[name] ?? null;
    }
    return values;
  }

  // 这条编号在不在这个工作区的库里（连线只许连同一个工作区库里的条目）。
  inScope(id, scope) {
    return !!this.q.inScope.get(id, scope.partition, scope.workspaceId);
  }

  keys(id) {
    return this.q.keys.all(id);
  }

  // 三栏触发词按条目那头的名字分好（trigger / alias / anti 是库里那三行的 kind）。
  keysByKind(id) {
    const columns = { trigger: [], alias: [], anti: [] };
    for (const key of this.keys(id)) columns[key.kind]?.push(key.word);
    return columns;
  }

  // 这个工作区库里现在还活着的条目编号：读条目时拿来滤掉目标已经删了的连线。
  liveIds(scope) {
    return new Set(this.all(scope).map((row) => row.id));
  }

  // 一行 + 它的钥匙 = 读给界面的那个条目形状。六个加成字段没填的数回 null、topics / links 空数组；
  // 目标已经不在库里的连线不往外给（库里那一格原样留着，等它被改的时候才动）。
  entry(row, liveIds, keys = this.keysByKind(row.id)) {
    const bonus = this.bonusValues(row);
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      content: row.content,
      title: row.title ?? null,
      focus: row.focus ?? null,
      happenedAt: row.happened_at ?? null,
      type: row.type ?? null,
      quote: row.quote ?? null,
      quoteChecked: !!row.quote_checked,
      source: row.source,
      status: row.status,
      reviewReason: row.review_reason ?? null,
      topics: bonus.topics ?? [],
      valence: bonus.valence,
      arousal: bonus.arousal,
      tension: bonus.tension,
      confidence: bonus.confidence,
      links: (bonus.links ?? []).filter((link) => liveIds.has(link.to)),
      triggers: keys.trigger,
      aliases: keys.alias,
      antiTriggers: keys.anti,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  insert(entry) {
    const result = this.q.insert.run(entry.partition, entry.workspaceId, entry.content, entry.contentHash,
      entry.title, entry.focus, entry.happenedAt, entry.type, entry.quote, entry.quoteChecked ? 1 : 0,
      entry.source, entry.status, entry.reviewReason, entry.topics ?? null, entry.valence ?? null,
      entry.arousal ?? null, entry.tension ?? null, entry.confidence ?? null, entry.links ?? null,
      entry.createdAt, entry.updatedAt);
    return Number(result.lastInsertRowid);
  }

  insertKeys(id, columns) {
    for (const [kind, words] of columns) for (const word of words) this.q.insertKey.run(id, kind, word);
  }

  clearKeys(id) {
    this.q.clearKeys.run(id);
  }

  update(id, entry) {
    this.q.update.run(entry.content, entry.contentHash, entry.title, entry.focus, entry.happenedAt,
      entry.type, entry.quote, entry.quoteChecked ? 1 : 0, entry.topics ?? null, entry.valence ?? null,
      entry.arousal ?? null, entry.tension ?? null, entry.confidence ?? null, entry.links ?? null,
      entry.updatedAt, id);
  }

  approve(id, updatedAt) {
    return this.q.approve.run(updatedAt, id).changes;
  }

  remove(id) {
    return this.q.remove.run(id).changes;
  }
}

module.exports = MemoryRepository;