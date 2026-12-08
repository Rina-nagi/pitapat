'use strict';

const MemoryMoveLedger = require('./MemoryMoveLedger');
const { fingerprint } = require('./MemoryMoveShape');
const { fail } = require('../../kit/core/memory/MemoryMoveTransfer');

class MemoryMove {
  constructor(memory) {
    this.memory = memory;
    this.repository = memory.repository;
    this.ledger = new MemoryMoveLedger(this.repository.store);
  }

  claim(device, scope, entry) {
    const claim = this.ledger.get(device, entry.id);
    if (!claim) return null;
    if (claim.source_fingerprint !== fingerprint(entry) || claim.partition !== scope.partition
        || claim.workspace_id !== scope.workspaceId) fail('import_conflict');
    return claim;
  }

  receive(device, scope, entry, batch) {
    const claim = this.claim(device, scope, entry);
    if (claim) {
      this.ledger.touch(device, entry.id, batch);
      return { id: claim.target_id, duplicate: true };
    }
    const existing = this.repository.sameContent(scope, entry.content);
    const id = existing?.id ?? this.repository.insertMoved(scope, entry);
    if (existing) this.repository.mergeMoved(id, entry);
    this.ledger.put(device, entry, scope, { sourceFingerprint: fingerprint(entry), targetId: id, batch });
    return { id, duplicate: !!existing };
  }

  resolve(device, scope, entry, batch) {
    const claim = this.claim(device, scope, entry);
    if (!claim || claim.batch !== batch) fail('import_conflict');
    if (claim.references_resolved) return { id: claim.target_id, duplicate: true };
    this.ledger.markResolved(device, entry.id);
    if (!this.repository.inScope(claim.target_id, scope)) return { id: claim.target_id, duplicate: true };
    const row = this.repository.get(claim.target_id);
    const target = id => {
      const mapped = this.ledger.mapped(device, id, scope, batch);
      return mapped && this.repository.inScope(mapped, scope) ? mapped : null;
    };
    const links = entry.links.flatMap(link => {
      const to = target(link.to);
      return to && to !== claim.target_id ? [{ ...link, to }] : [];
    });
    const similar = /^similar:(\d+)$/.exec(entry.reviewReason);
    const mapped = similar && target(Number(similar[1]));
    const combined = this.repository.bonusValues(row).links ?? [];
    for (const link of links) if (!combined.some(kept => kept.to === link.to)) combined.push(link);
    const reviewReason = row.status === 'review' && !row.review_reason && mapped ? `similar:${mapped}` : row.review_reason;
    this.repository.moveReferences(claim.target_id, combined, reviewReason);
    return { id: claim.target_id, duplicate: true };
  }

  accept(device, scope, body) {
    const result = this.repository.transaction(() => {
      const totals = { imported: 0, duplicate: 0, ids: [] };
      for (const entry of body.items) {
        const received = this[body.phase](device, scope, entry, body.batch);
        totals[received.duplicate ? 'duplicate' : 'imported'] += 1;
        totals.ids.push({ sourceId: entry.id, id: received.id });
      }
      return totals;
    });
    this.memory.vectorIndex?.queue();
    return result;
  }
}

module.exports = MemoryMove;
