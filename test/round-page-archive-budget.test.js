'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { StatementSync } = require('node:sqlite');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const RetractService = require('../src/lib/retract-service');

function scenario(t, history) {
  const { root } = temporaryRoot(t);
  const store = open(path.join(root, 'store.db'));
  const repository = new ConversationRepository(store);
  t.after(() => store.close());
  const directory = path.join(root, 'archive');
  fs.mkdirSync(directory);
  const insert = store.msg.insert;
  const map = store.db.prepare('INSERT INTO conversation_archive_imports VALUES (?, ?, ?, ?)');
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT source_id, message_id FROM conversation_archive_imports
    WHERE message_id IN (?) AND partition = ? AND workspace_id = ?`).all(1, '', 'seat');
  assert.match(plan.map(row => row.detail).join(' '), /SEARCH .*conversation_archive_imports_message/);
  const entries = [];
  store.transaction(() => {
    for (let i = 0; i < history; i++) {
      const id = Number(insert.run('dm-window', 'user', `old ${i}`, '2025-01-01T00:00:00.000Z', '{}').lastInsertRowid);
      map.run('', 'seat', id, id);
      entries.push({ windowId: 'window', messageId: id });
    }
  })();
  fs.writeFileSync(path.join(directory, 'seat.jsonl'), entries.map(entry => JSON.stringify(entry)).join('\n'));
  const target = 10001;
  store.db.prepare('INSERT INTO messages (id, channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?, ?)')
    .run(target, 'dm-window', 'user', 'current', '2026-01-01T00:00:01.000Z', JSON.stringify({
      dm: true, localSessionId: 'current', retractBoundary: { runner: 'pi', sessionId: 'pi-session',
        boundary: { sessionId: 'pi-session', entryId: null }, turnId: 'turn', startedAfterMessageId: target - 1, queuedMessageIds: [], preceding: [] },
    }));
  const runtime = { localSessionId: 'current', sessionId: 'pi-session', currentSessionFile: () => path.join(root, 'session.jsonl'), retractionBlocked: () => null };
  const manager = { get: () => ({ id: 'window', transport: 'local', runner: 'pi' }), runtime: () => runtime };
  return { service: new RetractService({ manager, store, archive: { ready: true, directory, repository } }), target };
}

function measure(action) {
  const originalAll = StatementSync.prototype.all;
  const originalGet = StatementSync.prototype.get;
  const originalParse = JSON.parse;
  let count = 0;
  let parses = 0;
  StatementSync.prototype.all = function (...args) {
    const rows = originalAll.apply(this, args);
    if (/^\s*SELECT\b/i.test(this.sourceSQL)) count += rows.length;
    return rows;
  };
  StatementSync.prototype.get = function (...args) {
    const row = originalGet.apply(this, args);
    if (/^\s*SELECT\b/i.test(this.sourceSQL) && row !== undefined) count++;
    return row;
  };
  JSON.parse = function (...args) { parses++; return originalParse.apply(this, args); };
  try { action(); return [count, parses]; }
  finally {
    StatementSync.prototype.all = originalAll;
    StatementSync.prototype.get = originalGet;
    JSON.parse = originalParse;
  }
}

test('page database rows stay bounded when the old archive has 0, 2000 or 8000 imported entries', t => {
  const counts = [];
  for (const n of [0, 2000, 8000]) {
    const h = scenario(t, n);
    assert.equal(h.service.page('window', h.target, 1).rounds.length, 1);
    const count = measure(() => {
      const page = h.service.page('window', h.target, 1);
      assert.equal(page.rounds.length, 1);
    });
    assert.ok(count[0] > 0);
    assert.ok(count[1] > 0);
    counts.push(count);
  }
  assert.deepEqual(counts.slice(1), [counts[0], counts[0]], `database rows and JSON parses: ${JSON.stringify(counts)}`);
});
