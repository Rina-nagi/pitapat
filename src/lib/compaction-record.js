// compaction-record.js — one compaction's shared identity and its window-record row.
//
// The runtime emits a 'compaction' signal twice per pass (phase 'start' then
// 'end'). The two broadcast events need one id between them, and the window
// record keeps a single row stamped at the moment the compaction began.

const crypto = require('node:crypto');

function createCompactionTracker() {
  const pending = new Map(); // agent -> { id, ts, localSessionId, turnId }

  return {
    // phase 'start': remembers this pass and returns the broadcast fields.
    // A second start replaces an unfinished one (its end never arrived, so it
    // leaves nothing behind).
    begin(agent, localSessionId = null, turnId = null) {
      const record = { id: crypto.randomUUID(), ts: new Date().toISOString(), localSessionId, turnId };
      pending.set(agent, record);
      return { id: record.id, ts: record.ts, ...(turnId ? { turnId } : {}) };
    },

    // phase 'end': pairs with the remembered start. `event` is the payload the
    // runtime emitted (ok, count, reason, tokensBefore, tokensAfter). Returns
    // the broadcast fields and the window-record row (record = null for an
    // end with no remembered start — nothing to anchor the row to).
    finish(agent, event) {
      const start = pending.get(agent) || null;
      pending.delete(agent);
      const endedAt = new Date().toISOString();
      const broadcast = {
        id: start ? start.id : crypto.randomUUID(),
        ts: endedAt,
        ...(start ? { startedAt: start.ts } : {}),
        ...(start?.turnId ? { turnId: start.turnId } : {}),
      };
      if (!start) return { broadcast, record: null };
      const ok = !!event.ok;
      const count = event.count;
      const record = {
        ts: start.ts,
        content: ok ? `压缩完 · 第 ${count} 次` : '压缩没成',
        metadata: {
          sender: 'system',
          type: 'compaction',
          id: start.id,
          ok,
          count,
          reason: event.reason ?? null,
          tokensBefore: event.tokensBefore ?? null,
          tokensAfter: event.tokensAfter ?? null,
          startedAt: start.ts,
          endedAt,
          localSessionId: start.localSessionId,
          ...(start.turnId ? { executionTurnId: start.turnId } : {}),
        },
      };
      return { broadcast, record };
    },
  };
}

module.exports = { createCompactionTracker };
