'use strict';

class ConversationScopeMove {
  constructor({ db, rows, project, backupRow, deleteMessages, markMoved, targetOf }) {
    Object.assign(this, { rows, project, backupRow, deleteMessages, markMoved, targetOf });
    this.listeners = new Set();
    db.exec('CREATE INDEX IF NOT EXISTS conversation_device_target ON conversation_device_imports(message_id)');
    this.update = db.prepare(`UPDATE conversation_message_origins SET partition = ?, workspace_id = ?
      WHERE partition = ? AND workspace_id = ?`);
    this.snapshot = db.prepare('UPDATE conversation_device_imports SET target_message = ? WHERE message_id = ?');
  }

  onChanged(listener) {
    this.listeners.add(listener);
  }

  backup(scope) {
    const groups = new Map();
    let moved = 0;
    for (const row of this.rows(scope)) {
      const entry = this.project(row);
      if (!entry) continue;
      const id = entry.windowId;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push({ row, entry });
    }
    for (const [id, rows] of groups) {
      for (const { row, entry } of rows) this.backupRow(row, scope, entry);
      this.deleteMessages(id, rows.map(({ row }) => row.id));
      moved += rows.length;
    }
    return moved;
  }

  move(from, to) {
    const rows = this.rows(from);
    let moved = 0;
    for (const row of rows) {
      const entry = this.project(row);
      if (!entry) continue;
      this.markMoved(row, from, entry);
      moved += 1;
    }
    this.update.run(to.partition, to.workspaceId, from.partition, from.workspaceId);
    for (const row of rows) this.snapshot.run(this.targetOf(row.id), row.id);
    for (const listener of this.listeners) listener([from, to]);
    return moved;
  }
}

module.exports = ConversationScopeMove;
