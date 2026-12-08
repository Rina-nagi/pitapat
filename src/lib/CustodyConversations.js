'use strict';

const { createHash } = require('node:crypto');
const { REQUEST_BYTES } = require('./dm-attachments');

class CustodyConversations {
  constructor({ store, line, backup, remove }) { Object.assign(this, { store, line, backup, remove }); }

  groups() {
    return this.store.db.prepare(`SELECT o.partition, o.workspace_id AS workspaceId,
      json_extract(o.window_json, '$.id') AS windowId, COUNT(*) AS count
      FROM conversation_message_origins o JOIN messages m ON m.id = o.message_id
      WHERE o.partition <> '' AND m.channel LIKE 'dm-%'
      GROUP BY o.partition, o.workspace_id, json_extract(o.window_json, '$.id')`).all();
  }

  page(scope, after = 0) {
    const query = this.store.db.prepare(`SELECT m.*, o.partition, o.workspace_id, o.window_json
      FROM conversation_message_origins o JOIN messages m ON m.id = o.message_id
      WHERE o.partition = ? AND o.workspace_id = ? AND json_extract(o.window_json, '$.id') = ?
      AND o.message_id > ? ORDER BY o.message_id LIMIT 200`);
    const rows = [], originals = [];
    let used = 4096, cursor = after, scanned = 0;
    for (const row of query.iterate(scope.partition, scope.workspaceId, scope.windowId, after)) {
      const window = { ...JSON.parse(row.window_json), homeIdentity: { id: scope.windowId },
        conversationScope: { partition: scope.partition, workspaceId: scope.workspaceId } };
      const line = this.line(row, window), size = Buffer.byteLength(JSON.stringify(line));
      if (!line) throw Object.assign(new Error('invalid_export'), { code: 'invalid_export' });
      if (used + size > REQUEST_BYTES) {
        if (!rows.length) throw Object.assign(new Error('row_too_large'), { code: 'row_too_large' });
        return { rows, originals, after: cursor, done: false };
      }
      rows.push(line);
      originals.push(row);
      used += size;
      cursor = row.id;
      scanned += 1;
    }
    return { rows, originals, after: cursor, done: scanned < 200 };
  }

  manifest(scope) {
    const hash = createHash('sha256');
    let after = 0, count = 0;
    for (;;) {
      const page = this.page(scope, after);
      for (const row of page.rows) hash.update(JSON.stringify(row) + '\n');
      count += page.rows.length;
      if (page.done) return { count, digest: hash.digest('hex') };
      after = page.after;
    }
  }

  commit(scope, expected) {
    return this.store.transaction(() => {
      const actual = this.manifest(scope);
      if (actual.count !== expected.count || actual.digest !== expected.digest)
        throw Object.assign(new Error('count_changed'), { code: 'count_changed' });
      let after = 0;
      for (;;) {
        const page = this.page(scope, after);
        for (const [index, row] of page.originals.entries()) this.backup(row, scope, page.rows[index].entry);
        this.remove(scope.windowId, page.originals.map(row => row.id));
        if (page.done) return { moved: actual.count };
        after = page.after;
      }
    })();
  }
}

module.exports = CustodyConversations;
