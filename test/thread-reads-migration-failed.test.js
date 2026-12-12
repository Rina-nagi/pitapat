'use strict';

// test/thread-reads-migration-failed.test.js — 验收「迁移失败的库」:
// threads without a space column, thread_log without a phase column, the five
// old status words. open() must stay up, and every NEW read answers a 200 with
// correct rows — allowed to be slow, never a 500.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { open } = require('../src/db');
const { makeOldDb } = require('./old-threads-fixture');
const { createThreadReads } = require('../src/lib/thread-reads');
const { isCancelClose } = require('../src/lib/order-state-machine');

function failedStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reads-migration-failed-'));
  let store = null;
  // Windows refuses to delete a database file that is still open (EBUSY)
  t.after(() => {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // rows in the five old states, including a branch and a would-be-private one
  const dbPath = makeOldDb(dir, {
    rows: [
      { name: 'old-doing', owner: 'mouse-a', status: 'doing', kind: 'main', project: 'proj-a' },
      { name: 'old-idea', owner: 'mouse-a', status: 'idea', kind: 'main', project: 'proj-a' },
      { name: 'old-done', owner: 'mouse-b', status: 'done', kind: 'main', project: 'proj-b' },
      { name: 'old-branch', owner: 'mouse-a', status: 'doing', kind: 'branch', parent: 'old-doing', project: 'proj-a' },
      { name: 'old-blocked', owner: 'mouse-a', status: 'blocked', kind: 'main', project: 'proj-a', map_item: 7 },
    ],
    plans: [['old-doing', 1, 1, 'done item'], ['old-doing', 2, 0, 'open item']],
    logs: [['old-doing', 'a log line']],
    asks: false,
  });
  // force the migration to fail: rename thread_plan so the rebuild's INSERT
  // dies mid-transaction (same trick as thread-two-kinds-local.test.js)
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE thread_plan RENAME TO thread_plan_gone');
  db.close();
  store = open(dbPath);
  assert.equal(store.threadsMigrationFailed, true, 'the migration must have failed for this fixture');
  return store;
}

test('the failed-migration database opens and every new read answers correct rows', (t) => {
  const store = failedStore(t);
  const reads = createThreadReads({ store, isCancelClose, askFlow: null });

  // paged list: everything reads public, the five old words pass through
  const page = reads.listThreadsPage({ limit: '50' });
  assert.equal(page.threads.length, 5, 'every old row answers');
  assert.equal(page.nextCursor, null);
  const names = page.threads.map((r) => r.name).sort();
  assert.deepEqual(names, ['old-blocked', 'old-branch', 'old-doing', 'old-done', 'old-idea']);
  // rows carry the old-shape tolerances: space defaults public, no crash on missing columns
  for (const row of page.threads) assert.equal(row.space, 'public');

  // filters that match the old columns still work in the scan fallback
  const byProject = reads.listThreadsPage({ limit: '50', project: 'proj-a' });
  assert.deepEqual(new Set(byProject.threads.map((r) => r.name)), new Set(['old-doing', 'old-idea', 'old-branch', 'old-blocked']));
  const byParent = reads.listThreadsPage({ limit: '50', parent: 'old-doing' });
  assert.deepEqual(byParent.threads.map((r) => r.name), ['old-branch']);
  const byMapped = reads.listThreadsPage({ limit: '50', mapped: '1' });
  assert.deepEqual(byMapped.threads.map((r) => r.name), ['old-blocked']);
  // old status words pass through the word list (they are the private words
  // too: idea/doing overlap; blocked is neither — it stays visible unfiltered)
  const byStatus = reads.listThreadsPage({ limit: '50', status: 'doing' });
  assert.deepEqual(new Set(byStatus.threads.map((r) => r.name)), new Set(['old-doing', 'old-branch']));

  // private visibility: nothing is private here (no space column ⇒ all rows
  // read public), so a missing verdict changes nothing
  assert.equal(reads.listThreadsPage({ limit: '50' }).threads.length, 5);
  assert.equal(reads.listThreadsPage({ limit: '50', space: 'private' }).threads.length, 0, 'no row reads private');

  // by-name
  const byName = reads.threadsByName({ names: ['old-branch', 'old-doing', 'no-such'] });
  assert.deepEqual(byName.threads.map((r) => r.name), ['old-branch', 'old-doing']);

  // counts
  const counts = reads.threadCounts({ space: 'public' });
  const byProj = new Map(counts.map((c) => [c.project, c]));
  assert.equal(byProj.get('proj-a').lines, 4);
  assert.equal(byProj.get('proj-b').lines, 1);

  // continuation: cursor walking still terminates in the scan fallback
  const first = reads.listThreadsPage({ limit: '2' });
  assert.equal(first.threads.length, 2);
  assert.ok(first.nextCursor, 'two pages of five rows');
  const rest = [];
  let cursor = first.nextCursor;
  for (let i = 0; i < 10 && cursor; i += 1) {
    const next = reads.listThreadsPage({ cursor });
    rest.push(...next.threads);
    cursor = next.nextCursor;
  }
  assert.equal(cursor, null, 'the scan fallback terminates');
  assert.deepEqual(new Set([...first.threads, ...rest].map((r) => r.name)).size, 5, 'no repeats, nothing lost');
});

test('unassigned filters pages and names on a failed-migration database', t => {
  const store = failedStore(t);
  store.db.prepare("UPDATE threads SET project = '' WHERE name IN ('old-doing', 'old-idea')").run();
  const reads = createThreadReads({ store, isCancelClose, askFlow: null });
  const first = reads.listThreadsPage({ unassigned: '1', limit: '1' });
  assert.equal(first.threads.length, 1);
  assert.ok(first.nextCursor);
  const last = reads.listThreadsPage({ unassigned: '1', cursor: first.nextCursor });
  assert.equal(last.nextCursor, null);
  assert.deepEqual(new Set([...first.threads, ...last.threads].map(row => row.name)), new Set(['old-doing', 'old-idea']));
  const named = reads.threadsByName({ unassigned: '1', names: ['old-doing', 'old-done'] });
  assert.deepEqual(named.threads.map(row => row.name), ['old-doing']);
});

test('the failed-migration database answers the discussion reads as empty, never a throw', (t) => {
  const store = failedStore(t);
  // thread_log has no phase: discussion reads are empty (an old line is "not
  // folded"), current reads fall back to the whole log
  const discussing = store.threadLog.discussionLatest.all('old-doing', 50);
  assert.deepEqual(discussing, [], 'no discussion period on an old database');
  const current = store.threadLog.currentLatest.all('old-doing', 50);
  assert.equal(current.length, 1, 'current phase falls back to the whole log');
  assert.equal(store.threadLog.discussionCount.get('old-doing').n, 0);
});
