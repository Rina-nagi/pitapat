'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { install, backfillBatch } = require('../src/lib/message-search-index');
const { RECALL_SCAN_ROWS, RECALL_CANDIDATE_ROWS, RECALL_MATCH_ROWS, recall, recallOpen, recallCursor, recallEdge } = require('../src/lib/recall-query');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const ONE = { id: 'one', displayName: '一号鼠', runner: 'claude', model: 'sample-model' };
const DESK = { partition: '', workspaceId: 'desk' };
const START = Date.UTC(2026, 0, 1);

function fixture(t, { indexed = true } = {}) {
  const { root } = temporaryRoot(t);
  const store = open(path.join(root, 'store.db'));
  t.after(() => store.close());
  const repository = new ConversationRepository(store);
  if (indexed) install(store.db);
  let serial = 0;
  const insert = (content, { channel = 'dm-one', role = 'user', metadata = {}, scope = DESK, window = ONE, at } = {}) => {
    serial += 1;
    const ts = new Date(at ?? START + serial * 1000).toISOString();
    const id = Number(store.msg.insert.run(channel, role, content, ts, JSON.stringify(metadata)).lastInsertRowid);
    repository.bind({ id, ts }, window, scope);
    return id;
  };
  const filler = (count, scope = DESK, text = 'unrelated filler') => {
    const from = serial;
    serial += count;
    store.db.exec('BEGIN');
    store.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO messages(channel, role, content, ts, metadata)
      SELECT 'dm-one', 'user', ? || ' ' || i, strftime('%Y-%m-%dT%H:%M:%fZ', (? + ? + i) * 1.0, 'unixepoch'), '{}' FROM n`)
      .run(count, text, START / 1000, from);
    store.db.prepare(`INSERT INTO conversation_message_origins(message_id, workspace_id, partition, window_json, original_time)
      SELECT id, ?, ?, ?, CAST(round((julianday(ts) - 2440587.5) * 86400000) AS INTEGER) FROM messages
      WHERE id NOT IN (SELECT message_id FROM conversation_message_origins)`)
      .run(scope.workspaceId, scope.partition, JSON.stringify(ONE));
    store.db.exec('COMMIT');
  };
  return { store, repository, insert, filler };
}

function probe(db) {
  const counts = { metadata: 0, content: 0, indexed: 0 };
  db.function('probe_metadata', value => { counts.metadata += 1; return value; });
  db.function('probe_content', () => { counts.content += 1; return 1; });
  db.function('probe_indexed', { deterministic: false }, () => { counts.indexed += 1; return 1; });
  const prepare = db.prepare.bind(db);
  db.prepare = sql => prepare(sql.replace('m.metadata,', 'probe_metadata(m.metadata) AS metadata,')
    .replace('instr(lower(m.content)', 'probe_content() AND instr(lower(m.content)')
    .replace('instr(lower(s.content)', 'probe_content() AND instr(lower(s.content)')
    .replaceAll('message_search_fts MATCH ?', 'message_search_fts MATCH ? AND probe_indexed()'));
  return counts;
}

function ask(term, extra = {}) {
  return { term, ...DESK, window: 'one', channel: null, edge: null, indexed: true, ...extra };
}

function walk(db, query) {
  const ids = [];
  let edge = null;
  for (let pages = 0; pages < 100; pages += 1) {
    const page = recall(db, { ...query, edge });
    ids.push(...page.hits.map(hit => hit.id));
    if (!page.next) return ids;
    edge = recallEdge(recallCursor(query, page.next), query);
  }
  throw new Error('paging never ended');
}

for (const unrelated of [1000, 10000, 100000]) {
  test(`recall reads depend on the page and scan caps, not on ${unrelated} unrelated rows`, t => {
    const f = fixture(t), each = Math.floor(unrelated / 30), total = each * 30 + 30;
    for (let index = 0; index < 30; index += 1) {
      f.filler(each);
      f.insert(`needle-word ${index}`);
    }
    const counts = probe(f.store.db);
    const page = recall(f.store.db, ask('needle-word'));
    assert.equal(page.hits.length, 8);
    assert.equal(page.hits[0].text, 'needle-word 29');
    assert.ok(counts.metadata <= RECALL_CANDIDATE_ROWS);
    assert.equal(counts.metadata, 16, 'one judge batch serves a page of originals');
    assert.equal(counts.content, 0, 'the index path never scans message text');
    counts.metadata = 0;
    const short = recall(f.store.db, ask('ne'));
    assert.equal(short.scan.reason, 'short');
    assert.equal(counts.content, Math.min(RECALL_SCAN_ROWS, total));
    assert.equal(short.scan.rows, Math.min(RECALL_SCAN_ROWS, total));
    assert.ok(counts.metadata <= RECALL_CANDIDATE_ROWS);
    if (total > RECALL_SCAN_ROWS) assert.ok(short.next, 'a full scan window hands over a cursor');
  });
}

test('index work before a page is bounded by the match cap, not by 1,000 / 10,000 / 100,000 matching rows', t => {
  const f = fixture(t);
  const counts = probe(f.store.db);
  const walked = new Map();
  for (const [matching, added] of [[1000, 1000], [10000, 9000], [100000, 90000]]) {
    f.filler(added, DESK, `needle-word ${matching}`);
    counts.indexed = 0;
    const page = recall(f.store.db, ask('needle-word'));
    assert.equal(page.hits.length, 8);
    assert.equal(page.hits[0].text, `needle-word ${matching} ${added}`);
    assert.ok(page.next);
    assert.ok(counts.indexed <= RECALL_MATCH_ROWS + 1 + RECALL_SCAN_ROWS, `${counts.indexed} index rows for ${matching}`);
    walked.set(matching, counts.indexed);
  }
  assert.equal(walked.get(100000), walked.get(10000), 'past the match cap the index work stops growing');
});

test('a common indexed phrase whose full term is rare costs the same per page at 1,000 / 10,000 / 40,000 rows', t => {
  const f = fixture(t);
  const term = 'needle-word\0tail';
  const full = [f.insert(`${term} oldest`)];
  const counts = probe(f.store.db);
  const work = new Map();
  for (const [rows, added] of [[1000, 1000], [10000, 9000], [40000, 30000]]) {
    if (rows === 1000) full.unshift(f.insert(`${term} newer`));
    f.filler(added, DESK, 'needle-word');
    Object.assign(counts, { metadata: 0, content: 0, indexed: 0 });
    const page = recall(f.store.db, ask(term));
    assert.equal(counts.content, 0, 'the full term is checked on the page candidates, not across every indexed match');
    assert.ok(counts.metadata <= RECALL_CANDIDATE_ROWS);
    assert.ok(counts.indexed <= RECALL_MATCH_ROWS + 1 + RECALL_SCAN_ROWS, `${counts.indexed} index rows for ${rows}`);
    assert.ok(page.next);
    work.set(rows, counts.indexed + counts.metadata);
    if (rows === 1000) assert.deepEqual(walk(f.store.db, ask(term)), full);
  }
  assert.equal(work.get(40000), work.get(10000), 'past the match cap the work per page stops growing');
});

test('paging to the end returns exactly the old whole-workspace hits, newest first', t => {
  const f = fixture(t);
  const two = { ...ONE, id: 'two', displayName: '二号鼠' };
  f.filler(RECALL_SCAN_ROWS + 1000);
  f.insert('Alpha-Term first');
  f.insert('alpha-term reply', { role: 'assistant', metadata: { caller: 'dm' } });
  f.insert('alpha-term bridged', { role: 'assistant', metadata: { caller: 'group:bridge' } });
  f.insert('alpha-term system', { role: 'system' });
  f.insert('alpha-term other window', { channel: 'dm-two', window: two });
  f.insert('alpha-term other desk', { scope: { partition: '', workspaceId: 'shelf' } });
  f.insert('alpha-term member', { scope: { partition: 'a'.repeat(64), workspaceId: 'desk' } });
  f.insert('alpha-term imported old', { at: START - 86400000 });
  for (let index = 0; index < 260; index += 1) f.insert(`alpha-term ${index}${index % 7 ? '' : ' with ALPHA-TERM twice'}`);
  f.insert(`${'长'.repeat(60000)} alpha-term beyond the cut`);
  const old = f.repository.entries(DESK).filter(entry => entry.content.toLowerCase().includes('alpha-term'))
    .map(entry => entry.messageId).reverse();
  assert.ok(old.length > 260, 'enough hits to span many pages through the hit lookup');
  assert.deepEqual(walk(f.store.db, ask('alpha-term')), old);
  const mine = f.repository.entries(DESK).filter(entry => entry.windowId === 'two' && entry.content.includes('alpha-term'))
    .map(entry => entry.messageId).reverse();
  assert.deepEqual(walk(f.store.db, ask('alpha-term', { channel: 'dm-two' })), mine);
  assert.deepEqual(walk(f.store.db, ask('alpha-term', { indexed: false })), old, 'the scan path agrees with the index path');
  assert.deepEqual(walk(f.store.db, ask('alpha-term', { channel: 'dm-two', indexed: false })), mine);
  f.filler(RECALL_MATCH_ROWS + 1, { partition: '', workspaceId: 'shelf' }, 'alpha-term elsewhere');
  assert.deepEqual(walk(f.store.db, ask('alpha-term')), old, 'past the match cap the time-window walk agrees');
  assert.deepEqual(walk(f.store.db, ask('alpha-term', { channel: 'dm-two' })), mine);
});

test('a page of candidates that are not originals hands over a cursor to the older originals', t => {
  const f = fixture(t);
  const originals = [];
  for (let index = 0; index < 5; index += 1) originals.push(f.insert(`gamma-term original ${index}`));
  for (let index = 0; index < RECALL_CANDIDATE_ROWS + 10; index += 1) {
    f.insert(`gamma-term bridged ${index}`, { role: 'assistant', metadata: { caller: 'group:bridge' } });
  }
  const first = recall(f.store.db, ask('gamma-term'));
  assert.equal(first.hits.length, 0);
  assert.ok(first.next);
  assert.deepEqual(walk(f.store.db, ask('gamma-term')), originals.reverse());
});

test('cursors are bound to the term, scope, window and mine', () => {
  const query = ask('word');
  const cursor = recallCursor(query, { at: 5, id: 9 });
  assert.deepEqual(recallEdge(cursor, query), { at: 5, id: 9 });
  for (const other of [ask('other'), ask('word', { channel: 'dm-one' }), ask('word', { workspaceId: 'shelf' }),
    ask('word', { partition: 'b'.repeat(64) }), ask('word', { window: 'two' })]) assert.equal(recallEdge(cursor, other), null);
  for (const broken of ['', 'not a cursor', `${cursor}x`, Buffer.from('{"v":1}').toString('base64url')]) {
    assert.equal(recallEdge(broken, query), null);
  }
});

test('while the index is still filling, old messages open by id and the page says so', t => {
  const f = fixture(t, { indexed: false });
  const old = f.insert('legacy-word before the index');
  install(f.store.db);
  const page = recall(f.store.db, ask('legacy-word'));
  assert.equal(page.indexing, true);
  assert.equal(page.hits.length, 0);
  const opened = recallOpen(f.store.db, { ...ask('legacy-word'), id: old });
  assert.equal(opened.text, 'legacy-word before the index');
  assert.equal(opened.column, 0);
  while (backfillBatch(f.store.db));
  const filled = recall(f.store.db, ask('legacy-word'));
  assert.equal(filled.indexing, false);
  assert.deepEqual(filled.hits.map(hit => hit.id), [old]);
});
