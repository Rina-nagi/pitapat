'use strict';

class MemoryMoveLedger {
  constructor(store) {
    this.db = store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS memory_device_imports (
      source_device TEXT NOT NULL, source_id INTEGER NOT NULL,
      source_fingerprint TEXT NOT NULL, target_id INTEGER NOT NULL,
      partition TEXT NOT NULL, workspace_id TEXT NOT NULL,
      batch TEXT NOT NULL,
      references_resolved INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (source_device, source_id)
    )`);
  }

  get(device, id) {
    return this.db.prepare('SELECT * FROM memory_device_imports WHERE source_device = ? AND source_id = ?').get(device, id);
  }

  put(device, entry, scope, claim) {
    this.db.prepare(`INSERT INTO memory_device_imports
      (source_device, source_id, source_fingerprint, target_id, partition, workspace_id, batch)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(device, entry.id, claim.sourceFingerprint, claim.targetId,
      scope.partition, scope.workspaceId, claim.batch);
  }

  touch(device, id, batch) {
    this.db.prepare(`UPDATE memory_device_imports SET batch = ?
      WHERE source_device = ? AND source_id = ?`).run(batch, device, id);
  }

  markResolved(device, id) {
    this.db.prepare(`UPDATE memory_device_imports SET references_resolved = 1
      WHERE source_device = ? AND source_id = ?`).run(device, id);
  }

  mapped(device, id, scope, batch) {
    const claim = this.get(device, id);
    return claim && claim.partition === scope.partition && claim.workspace_id === scope.workspaceId
      && claim.batch === batch ? claim.target_id : null;
  }
}

module.exports = MemoryMoveLedger;
