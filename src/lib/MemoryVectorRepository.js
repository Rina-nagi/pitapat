'use strict';

// 记忆条目的向量表。一行对一条记忆（entry_id 主键、删条目跟着删），存归一化后的
// float32；模型或正文哈希对不上就算「还没算」。读出来一律复制成对齐的 Float32Array。
//
// 建表挂在 `memory_entries` 后面（外键指过去）。有的调用点只建了一半的库，所以建表和
// 语句都是等真要用的时候再建一次：父表还不在就先答「空」，等它在的那次再建。

const COLUMNS = `entry_id INTEGER PRIMARY KEY REFERENCES memory_entries(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      vector BLOB NOT NULL,
      updated_at TEXT NOT NULL`;

function normalize(values) {
  let sum = 0;
  for (const value of values) sum += value * value;
  const length = Math.sqrt(sum);
  if (!(length > 0)) throw new Error('vector is all zeros');
  const out = new Float32Array(values.length);
  for (let index = 0; index < values.length; index += 1) out[index] = values[index] / length;
  return out;
}

const SNAPSHOT_LIMIT = 5000;
const SNAPSHOT_PAGE = 256;
const VECTOR_SCOPE = `FROM memory_vectors v JOIN memory_entries e ON e.id = v.entry_id
  WHERE e.partition = ? AND e.workspace_id = ? AND v.model = ? AND v.dims = ?
  AND e.status = 'current' AND e.content_hash = v.content_hash`;

function unpack(bytes) {
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

class MemoryVectorRepository {
  constructor(store) {
    this.store = store;
    this.ready = null;
    this.cachedSnapshot = null;
  }

  get db() {
    return this.store.db;
  }

  _queries() {
    if (this.ready) return this.ready;
    const parent = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries'",
    ).get();
    if (!parent) return null;
    this.db.exec(`CREATE TABLE IF NOT EXISTS memory_vectors (${COLUMNS})`);
    this.ready = {
      get: this.db.prepare('SELECT * FROM memory_vectors WHERE entry_id = ?'),
      upsert: this.db.prepare(`INSERT INTO memory_vectors (entry_id, model, dims, content_hash, vector, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(entry_id) DO UPDATE SET model = excluded.model, dims = excluded.dims,
          content_hash = excluded.content_hash, vector = excluded.vector, updated_at = excluded.updated_at`),
      remove: this.db.prepare('DELETE FROM memory_vectors WHERE entry_id = ?'),
      ready: this.db.prepare(`SELECT COUNT(*) AS n FROM memory_vectors v
        JOIN memory_entries e ON e.id = v.entry_id
        WHERE v.model = ? AND v.content_hash = e.content_hash`),
      missing: this.db.prepare(`SELECT COUNT(*) AS n FROM memory_entries e
        LEFT JOIN memory_vectors v ON v.entry_id = e.id
        WHERE v.entry_id IS NULL OR v.model != ? OR v.content_hash != e.content_hash`),
      stale: this.db.prepare(`SELECT e.id FROM memory_entries e
        LEFT JOIN memory_vectors v ON v.entry_id = e.id
        WHERE v.entry_id IS NULL OR v.model != ? OR v.content_hash != e.content_hash
        ORDER BY e.id LIMIT ?`),
      staleAfter: this.db.prepare(`SELECT e.id FROM memory_entries e
        LEFT JOIN memory_vectors v ON v.entry_id = e.id
        WHERE (v.entry_id IS NULL OR v.model != ? OR v.content_hash != e.content_hash) AND e.id > ?
        ORDER BY e.id LIMIT ?`),
      entry: this.db.prepare('SELECT id, partition, workspace_id, content, title, content_hash FROM memory_entries WHERE id = ?'),
      snapshotIds: this.db.prepare(`SELECT v.entry_id, v.content_hash ${VECTOR_SCOPE} ORDER BY v.entry_id LIMIT ?`),
      snapshotRows: this.db.prepare(`SELECT v.entry_id, v.vector ${VECTOR_SCOPE}
        AND v.entry_id > ? ORDER BY v.entry_id LIMIT ?`),
    };
    return this.ready;
  }

  transaction(action) {
    return this.store.transaction(action)();
  }

  get(entryId) {
    const q = this._queries();
    if (!q) return null;
    const row = q.get.get(entryId);
    if (!row) return null;
    return { model: row.model, dims: row.dims, contentHash: row.content_hash,
      vector: unpack(row.vector), updatedAt: row.updated_at };
  }

  *snapshot({ partition, workspaceId, model, dims }) {
    const q = this._queries();
    if (!q) return;
    const args = [partition, workspaceId, model, dims];
    // Approvals, content edits and FK deletes can change eligibility without a vector write.
    const ids = q.snapshotIds.all(...args, SNAPSHOT_LIMIT + 1);
    if (ids.length <= SNAPSHOT_LIMIT) {
      const identity = JSON.stringify([args, ids]);
      if (this.cachedSnapshot?.identity !== identity) {
        const rows = q.snapshotRows.all(...args, 0, SNAPSHOT_LIMIT);
        this.cachedSnapshot = { identity,
          vectors: rows.map(row => ({ entryId: row.entry_id, vector: unpack(row.vector) })) };
      }
      for (const { entryId, vector } of this.cachedSnapshot.vectors) yield { entryId, vector: vector.slice() };
      return;
    }
    this.cachedSnapshot = null;
    let after = 0;
    for (;;) {
      const rows = q.snapshotRows.all(...args, after, SNAPSHOT_PAGE);
      for (const row of rows) yield { entryId: row.entry_id, vector: unpack(row.vector) };
      if (rows.length < SNAPSHOT_PAGE) return;
      after = rows.at(-1).entry_id;
    }
  }

  upsert({ entryId, model, contentHash, vector, updatedAt }) {
    const q = this._queries();
    if (!q) throw new Error('memory_entries is not there yet');
    const normalized = normalize(vector);
    q.upsert.run(entryId, model, normalized.length, contentHash, new Uint8Array(normalized.buffer.slice(0)), updatedAt);
    this.cachedSnapshot = null;
  }

  remove(entryId) {
    const q = this._queries();
    const removed = q ? q.remove.run(entryId).changes > 0 : false;
    if (removed) this.cachedSnapshot = null;
    return removed;
  }

  status({ model }) {
    const q = this._queries();
    if (!q) return { ready: 0, missing: 0 };
    return { ready: q.ready.get(model).n, missing: q.missing.get(model).n };
  }

  stale({ model, limit, after = 0 }) {
    const q = this._queries();
    if (!q) return [];
    const rows = after ? q.staleAfter.all(model, after, limit) : q.stale.all(model, limit);
    return rows.map((row) => row.id);
  }

  entry(entryId) {
    const q = this._queries();
    return q ? q.entry.get(entryId) || null : null;
  }
}

module.exports = MemoryVectorRepository;