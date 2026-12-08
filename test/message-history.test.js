// message-history.js — one place owns the "read one page backwards" logic that
// /api/agent/:id/history, /api/group/history and GroupHub.history all share.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { open } = require('../src/db');
const { createHistoryPager, historyOptions } = require('../src/lib/message-history');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { GroupHub } = require('../src/lib/group-hub');
const { createArchive } = require('../src/lib/archive');
const { buildIdentity } = require('../src/lib/identity');
const { normalizeAgent } = require('../src/config');

// Golden rows for a fixed seed, produced on 0649898 (the base this feature
// changed) by running that revision's own read paths on a temporary
// database: msg.recent for the dm/group channels and the original
// historyBySession SELECT for dmSession.
const BASELINE_0649898 = require('./fixtures/history-baseline-0649898.json').ref;

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'message-history-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const store = open(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function seed(store, channel, count, { metadata = () => ({}) } = {}) {
  const insert = store.msg.insert;
  for (let i = 0; i < count; i++) {
    // Distinct timestamps with an occasional same-millisecond pair.
    const ts = new Date(Date.UTC(2026, 9, 27, 7, Math.floor(i / 8), (i % 8) * 3, Math.floor(i / 4))).toISOString();
    insert.run(channel, 'user', `${channel}-${i}`, ts, JSON.stringify(metadata(i)));
  }
}

function readAll(pager, channel, { limit = 200, sessionId, sinceId } = {}) {
  const rows = [];
  let before;
  for (let page = 0; page < 100; page++) {
    const result = pager.page({ channel, limit, sessionId, sinceId, before });
    if (!result) return null;
    rows.unshift(...result.messages);
    if (!result.older) return rows;
    before = result.older;
  }
  throw new Error('too many pages');
}

test('paging reaches the oldest row for dm and group channels', (t) => {
  const store = makeStore(t);
  seed(store, 'dm-a', 450);
  seed(store, 'group', 450);
  const pager = createHistoryPager({ db: store.db });
  for (const channel of ['dm-a', 'group']) {
    const sizes = [];
    let before;
    while (true) {
      const page = pager.page({ channel, limit: 200, before });
      sizes.push(page.messages.length);
      if (!page.older) break;
      before = page.older;
    }
    assert.deepEqual(sizes, [200, 200, 50]);
  }
});

test('localSessionId filter only pages rows of that session', (t) => {
  const store = makeStore(t);
  seed(store, 'dm-b', 120, { metadata: () => ({ localSessionId: 's-1' }) });
  seed(store, 'dm-b', 300);
  const pager = createHistoryPager({ db: store.db });
  const rows = readAll(pager, 'dm-b', { sessionId: 's-1' });
  assert.equal(rows.length, 120);
  for (const row of rows) {
    assert.equal(JSON.parse(row.metadata).localSessionId, 's-1');
  }
});

test('pages stitch to exactly one full read: same-ts, mixed ts formats, live inserts', (t) => {
  const store = makeStore(t);
  const insert = store.msg.insert;
  const sameTs = '2026-10-27T07:00:00.000Z';
  for (let i = 0; i < 15; i++) {
    insert.run('dm-c', 'user', `same-${i}`, sameTs, '{}');
  }
  // Mixed ts spellings: ISO with millis vs SQLite datetime('now') default.
  insert.run('dm-c', 'user', 'sqlite-ts', '2026-10-26 23:00:00', '{}');
  // 195 newer rows: with limit=200 the same-ts run is split across the page
  // boundary — 5 ids land on the latest page, the other 10 must be reached
  // via (ts = ? AND id < ?). If the cursor condition dropped the id
  // comparison those 10 rows would be skipped and the stitch would break.
  for (let i = 0; i < 195; i++) {
    insert.run('dm-c', 'user', `tail-${i}`, new Date(Date.UTC(2026, 9, 27, 8, Math.floor(i / 60), i % 60)).toISOString(), '{}');
  }
  const pager = createHistoryPager({ db: store.db });

  // Reference: one full read of what exists now.
  const reference = store.db
    .prepare('SELECT id FROM messages WHERE channel = ? ORDER BY ts ASC, id ASC')
    .all('dm-c')
    .map((row) => row.id);

  const stitched = [];
  let page = pager.page({ channel: 'dm-c', limit: 200 });
  const splitRun = page.messages.filter((row) => row.ts === sameTs);
  assert.equal(splitRun.length, 5, 'latest page holds the newest 5 of the 15 same-ts rows');
  stitched.unshift(...page.messages);
  // Insert while mid-pagination: new rows must land on the latest page only,
  // and the cursor handed out earlier must still chain through them.
  const lateIds = [];
  for (let i = 0; i < 30; i++) {
    insert.run('dm-c', 'user', `late-${i}`, `2026-10-27T09:00:${String(i).padStart(2, '0')}.000Z`, '{}');
    lateIds.push(store.msg.latestId.get('dm-c').id);
  }
  const refetchLatest = pager.page({ channel: 'dm-c', limit: 200 });
  assert.deepEqual(refetchLatest.messages.slice(-30).map((row) => row.id), lateIds);

  let before = page.older;
  while (before) {
    page = pager.page({ channel: 'dm-c', limit: 200, before });
    stitched.unshift(...page.messages);
    before = page.older;
  }
  assert.deepEqual(stitched.map((row) => row.id), reference);
  assert.equal(new Set(stitched.map((row) => row.id)).size, stitched.length);
  // Every same-ts row is present even though the run crossed the boundary.
  assert.equal(stitched.filter((row) => row.ts === sameTs).length, 15);
});

test('without before, each row is the old msg.recent row plus id (0649898 baseline)', (t) => {
  const store = makeStore(t);
  // Identical seed to the one that produced BASELINE_0649898 on 0649898:
  // dm-keeper 60 rows (first 20 tagged localSessionId s-1), group 40 rows
  // with SQLite-style timestamps.
  const insert = store.msg.insert;
  for (let i = 0; i < 60; i++) {
    const meta = i < 20 ? { localSessionId: 's-1', n: i } : { n: i };
    insert.run('dm-keeper', 'user', `ref-dm-${i}`, `2026-10-27T07:00:${String(i).padStart(2, '0')}.000Z`, JSON.stringify(meta));
  }
  for (let i = 0; i < 40; i++) {
    insert.run('group', 'user', `ref-g-${i}`, `2026-10-27 07:00:${String(i).padStart(2, '0')}`, '{}');
  }
  const pager = createHistoryPager({ db: store.db });
  const stripId = ({ id, ...rest }) => rest;
  assert.deepEqual(
    pager.page({ channel: 'dm-keeper', limit: 200 }).messages.map(stripId),
    BASELINE_0649898.dm,
  );
  assert.deepEqual(
    pager.page({ channel: 'dm-keeper', limit: 200, sessionId: 's-1' }).messages.map(stripId),
    BASELINE_0649898.dmSession,
  );
  assert.deepEqual(
    pager.page({ channel: 'group', limit: 200 }).messages.map(stripId),
    BASELINE_0649898.group,
  );
});

test('malformed, foreign, and empty cursors are rejected without returning rows', (t) => {
  const store = makeStore(t);
  seed(store, 'dm-a', 60);
  seed(store, 'dm-b', 60);
  const pager = createHistoryPager({ db: store.db });
  const good = pager.page({ channel: 'dm-a', limit: 10 }).older;

  // Characters outside the base64url alphabet are not silently dropped.
  for (const raw of ['!' + good, good + '!', `${good.slice(0, 10)}!${good.slice(10)}`, good + '=']) {
    assert.equal(pager.page({ channel: 'dm-a', limit: 10, before: raw }), null);
  }
  // Trailing alphabet characters that cannot form a complete encoding are
  // rejected too: a valid unpadded base64url length is never ≡ 1 mod 4, and
  // anything the decoder absorbs without reproducing on re-encode is broken.
  // dm-a's cursor is 90 chars (≡ 2 mod 4), so the *specific* defect — a
  // trailing letter swallowed by the tolerant decoder — needs a cursor whose
  // length is ≡ 0 mod 4. The longer channel name exists only to reach that
  // length; the assert below is the real guard.
  const evenChannel = 'dm-mod0-' + 'x'.repeat(21);
  seed(store, evenChannel, 60);
  const even = pager.page({ channel: evenChannel, limit: 10 }).older;
  assert.equal(even.length % 4, 0, `test precondition: cursor length ≡ 0 mod 4, got ${even.length}`);
  const offByOne = even + 'A';
  assert.equal(offByOne.length % 4, 1, 'the suffix reproduces the original swallowed-letter counterexample');
  for (const raw of [offByOne, 'A' + even, even + even]) {
    assert.equal(pager.page({ channel: evenChannel, limit: 10, before: raw }), null);
  }
  // A broken encoding that happens to fit the alphabet is rejected even in
  // its own channel, not only via channel mismatch.
  assert.equal(pager.page({ channel: 'dm-a', limit: 10, before: good + 'A' }), null);
  // A len≡2-mod-4 cursor's final char carries only its top 2 meaningful
  // bits; the decoder ignores the low 4. Swapping to a twin char — same
  // meaningful bits, different padding — decodes to the SAME payload, so
  // only the re-encode check can reject it (the gate that exists precisely
  // to stop non-canonical encodings from passing as cursors).
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const lastIdx = alphabet.indexOf(good.at(-1));
  assert.equal(good.length % 4, 2, `test precondition: dm-a cursor length ≡ 2 mod 4, got ${good.length}`);
  const paddedTwin = good.slice(0, -1) + alphabet[lastIdx ^ 1];
  assert.notEqual(paddedTwin, good);
  assert.equal(pager.page({ channel: 'dm-a', limit: 10, before: paddedTwin }), null);
  // And the real cursor for that channel still pages.
  assert.equal(pager.page({ channel: evenChannel, limit: 10, before: even }).messages.length, 10);
  // Not JSON / not a cursor payload.
  for (const raw of ['bm90LWpzb24', Buffer.from('{"v":9}').toString('base64url'), '']) {
    assert.equal(pager.page({ channel: 'dm-a', limit: 10, before: raw }), null);
  }
  // Foreign channel and foreign session.
  assert.equal(pager.page({ channel: 'dm-b', limit: 10, before: good }), null);
  assert.equal(pager.page({ channel: 'dm-a', limit: 10, sessionId: 's-1', before: good }), null);
  // A cursor pointing at a row that does not exist is rejected.
  const dead = Buffer.from(JSON.stringify({ v: 1, c: 'dm-a', s: null, ts: '2025-01-01T00:00:00.000Z', id: 999999 })).toString('base64url');
  assert.equal(pager.page({ channel: 'dm-a', limit: 10, before: dead }), null);
  // Rejecting must not hand back a page; the good cursor still pages.
  assert.equal(pager.page({ channel: 'dm-a', limit: 10, before: good }).messages.length, 10);
});

test('a home row lower bound pages by original time without including older ids or losing delayed rows', t => {
  const store = makeStore(t);
  new ConversationRepository(store);
  const channel = 'dm-bound';
  seed(store, channel, 6);
  store.msg.insert.run(channel, 'user', 'old but future timestamp', '2029-01-01', '{}');
  const cut = store.msg.latestId.get(channel).id;
  const times = ['2026-10-25 00:00:00', ...Array(4).fill('2026-10-27T07:00:00.000Z'),
    '2026-10-27 23:00:00', '2026-10-28T00:00:00.000Z'];
  for (const [index, ts] of times.entries()) {
    store.msg.insert.run(channel, 'user', `after-${index}`, ts, JSON.stringify({ localSessionId: `s-${index % 2}` }));
  }
  seed(store, 'dm-other', 3);
  const pager = createHistoryPager({ db: store.db });
  const expected = store.db.prepare('SELECT * FROM messages WHERE channel = ? AND id > ? ORDER BY ts, id').all(channel, cut);
  const ids = rows => rows.map(row => row.id);
  for (const limit of [1, 3]) assert.deepEqual(ids(readAll(pager, channel, { sinceId: cut, limit })), ids(expected));
  assert.deepEqual(ids(readAll(pager, channel, { sinceId: String(cut), sessionId: 's-1', limit: 2 })),
    ids(expected.filter(row => JSON.parse(row.metadata).localSessionId === 's-1')));
  const cursor = pager.cursorFor(expected[2], channel);
  const forward = pager.page({ channel, sinceId: cut, after: cursor, limit: 2 });
  assert.deepEqual(ids(forward.messages), ids(expected.slice(3, 5)));
  assert.deepEqual(ids(pager.page({ channel, sinceId: cut, after: forward.newer, limit: 2 }).messages), ids(expected.slice(5)));
  assert.deepEqual(ids(pager.page({ channel, sinceId: cut, around: expected[2].id, limit: 2 }).messages), ids(expected.slice(0, 5)));
  assert.deepEqual(ids(pager.slice({ channel, sessionId: null, sinceId: cut, forward: true, limit: 2 })), ids(expected.slice(0, 2)));
  assert.throws(() => pager.page({ channel, sinceId: cut, around: cut }), { code: 'message_not_found' });
  assert.deepEqual(readAll(pager, channel, { sinceId: 0 }), readAll(pager, channel));
  assert.deepEqual(pager.page({ channel, sinceId: Number.MAX_SAFE_INTEGER }).messages, []);
});

test('home lower bound rejects invalid ids while leaving omitted options unchanged', t => {
  const store = makeStore(t);
  const pager = createHistoryPager({ db: store.db });
  assert.deepEqual(historyOptions({}), { before: undefined, around: undefined, after: undefined, limit: undefined });
  assert.equal(historyOptions({ sinceId: '0' }).sinceId, 0);
  for (const sinceId of [null, true, {}, [], '', '-1', '1.5', '1e2', ' 1', -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => pager.page({ channel: 'dm-bound', sinceId }), { code: 'invalid_query' });
  }
});

test('home lower bound query plan materializes only the channel id suffix before time pagination', t => {
  const store = makeStore(t);
  new ConversationRepository(store);
  const channel = 'dm-plan';
  seed(store, channel, 1000);
  const cut = store.msg.latestId.get(channel).id;
  seed(store, channel, 3);
  const queries = [];
  const pager = createHistoryPager({ db: { prepare(sql) { queries.push(sql); return store.db.prepare(sql); } } });
  assert.equal(pager.page({ channel, sinceId: cut, limit: 2 }).messages.length, 2);
  const bounded = queries.find(sql => sql.startsWith('WITH eligible'));
  const normal = queries.find(sql => sql.includes('ORDER BY ts DESC, id DESC LIMIT'));
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${bounded}`).all(channel, cut, channel, null, null, 3);
  const originalPlan = store.db.prepare(`EXPLAIN QUERY PLAN ${normal}`).all(channel, null, null, 3);
  const suffixSearch = rows => rows.some(row => /SEARCH messages USING INDEX conversation_move_channel_id \(channel=\? AND id>\?\)/.test(row.detail));
  assert.equal(suffixSearch(plan), true, 'actual query must seek to the id suffix, not scan time history');
  assert.equal(suffixSearch(originalPlan), false, 'the same check distinguishes the original time-index query');
  for (const row of plan) t.diagnostic(`bounded history plan: ${row.detail}`);
});

test('GroupHub.history returns rows only, unchanged for the meeting reader', (t) => {
  const store = makeStore(t);
  seed(store, 'group', 5);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'message-history-hub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = createArchive(path.join(dir, 'archive.jsonl'));
  const identity = buildIdentity([{ id: 'a', displayName: 'a', aliases: [], model: 'm' }].map(normalizeAgent));
  const hub = new GroupHub({ store, archive, identity, channel: 'group' });
  t.after(() => hub.detach());
  const rows = hub.history(3);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(typeof row.id, 'number');
  }
  const page = hub.historyPage(2);
  assert.deepEqual(Object.keys(page).sort(), ['messages', 'older']);
  assert.equal(page.messages.length, 2);
  assert.ok(page.older);
});
