'use strict';

class ArchiveMessageMapping {
  constructor(db, { chunks, marks, messageRow, projection, same }) {
    this.db = db;
    this.chunks = chunks;
    this.marks = marks;
    this.messageRow = messageRow;
    this.projection = projection;
    this.same = same;
  }

  related(sourceIds, scope, imported) {
    const moved = new Set();
    for (const batch of this.chunks(sourceIds)) {
      for (const row of this.db.prepare(`SELECT source_id, projection FROM conversation_moved_sources
        WHERE partition = ? AND workspace_id = ? AND source_id IN (${this.marks(batch.length)})`)
        .all(scope.partition, scope.workspaceId, ...batch)) moved.add(`${row.source_id}:${row.projection}`);
      for (const row of this.db.prepare(`SELECT source_id, message_id FROM conversation_archive_imports
        WHERE partition = ? AND workspace_id = ? AND source_id IN (${this.marks(batch.length)})`)
        .all(scope.partition, scope.workspaceId, ...batch)) imported.set(row.source_id, row.message_id);
    }
    return moved;
  }

  rows(ids, parseMetadata) {
    const rows = new Map();
    for (const batch of this.chunks(ids)) {
      for (const row of this.db.prepare(`${this.messageRow} WHERE m.id IN (${this.marks(batch.length)})`).all(...batch)) {
        if (parseMetadata) {
          let metadata = {};
          try { metadata = JSON.parse(row.metadata); } catch {}
          row.metadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
        }
        rows.set(row.id, row);
      }
    }
    return rows;
  }

  resolve(entry, scope, imported, moved, rows) {
    if (moved.has(`${entry.messageId}:${this.projection(entry)}`)) return null;
    const mapped = imported.get(entry.messageId);
    if (mapped !== undefined) return mapped;
    const window = { id: entry.windowId, displayName: entry.speaker, workspace: scope.workspaceId,
      runner: entry.brain, model: entry.model, pi: { model: entry.model } };
    return this.same(rows.get(entry.messageId), entry, window, scope) ? entry.messageId : null;
  }

  all(entries, scope) {
    const sourceIds = [...new Set(entries.map(entry => entry.messageId))];
    const imported = new Map();
    const moved = this.related(sourceIds, scope, imported);
    const rows = this.rows(sourceIds.filter(id => !imported.has(id)), false);
    return entries.map(entry => this.resolve(entry, scope, imported, moved, rows));
  }

  targets(entries, scope, messageIds) {
    const wanted = new Set(messageIds);
    const sources = new Set(entries.map(entry => entry.messageId));
    const imported = new Map();
    for (const batch of this.chunks([...wanted])) {
      for (const row of this.db.prepare(`SELECT source_id, message_id FROM conversation_archive_imports
        WHERE message_id IN (${this.marks(batch.length)}) AND partition = ? AND workspace_id = ?`)
        .all(...batch, scope.partition, scope.workspaceId)) {
        if (sources.has(row.source_id)) imported.set(row.source_id, row.message_id);
      }
    }
    const candidates = new Set([...wanted].filter(id => sources.has(id)));
    for (const id of imported.keys()) candidates.add(id);
    const moved = this.related([...candidates], scope, imported);
    const rows = this.rows([...candidates].filter(id => wanted.has(id) && !imported.has(id)), true);
    const result = new Set();
    for (const entry of entries) {
      if (!candidates.has(entry.messageId)) continue;
      const mapped = this.resolve(entry, scope, imported, moved, rows);
      if (wanted.has(mapped)) result.add(mapped);
    }
    return [...result];
  }
}

module.exports = ArchiveMessageMapping;
