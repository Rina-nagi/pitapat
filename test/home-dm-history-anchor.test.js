'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, seed } = require('./linked-history-fixture.cjs');
const { useMainHistory } = require('./archive-move-main.cjs');
const ROUTE = '/api/agent/member-window/history';

async function read(h, query) {
  const result = await h.peer.request('GET', ROUTE + '?' + new URLSearchParams(query));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function walk(h, first, mode, limit) {
  const rows = [...first.messages];
  let cursor = first[mode === 'before' ? 'older' : 'newer'];
  for (let index = 0; cursor !== null && index < 100; index++) {
    const page = await read(h, { [mode]: cursor, limit: String(limit) });
    if (mode === 'before') rows.unshift(...page.messages);
    else rows.push(...page.messages);
    cursor = page[mode === 'before' ? 'older' : 'newer'];
  }
  assert.equal(cursor, null, `${mode} must finish`);
  return rows;
}

test('连接码双后台：成员around的两种id、同毫秒同文、首中尾，正反续页都与可见历史同一串', async t => {
  const h = await connected(t);
  const expected = seed(h, 70, [-500, 35100, 35100, 70500]);
  const same = insert(h.home, 'home-window', 'user', 'needle-local-1', {}, '2026-12-01T00:00:35.100Z');
  expected.push({ id: `home:home-window:${same}`, raw: same, ts: '2026-12-01T00:00:35.100Z', home: true });
  expected.sort((a, b) => a.ts === b.ts ? a.home === b.home ? a.raw - b.raw : a.home ? 1 : -1 : a.ts < b.ts ? -1 : 1);
  const allIds = expected.map(row => row.id);
  const latest = await read(h, { limit: '200' });
  assert.deepEqual(latest.messages.map(row => row.id), allIds);
  assert.equal(latest.older, null);
  for (const at of [0, expected.findIndex(row => !row.home && row.ts === '2026-12-01T00:00:35.100Z'), 40, expected.length - 1]) {
    const id = allIds[at], page = await read(h, { around: String(id), limit: '7' });
    assert.equal(page.target, id);
    assert.deepEqual(page.messages.map(row => row.id), allIds.slice(Math.max(0, at - 7), at + 8));
    const older = await walk(h, { messages: page.messages.slice(0, page.messages.findIndex(row => row.id === id)), older: page.older }, 'before', 7);
    const newer = await walk(h, { messages: page.messages.slice(page.messages.findIndex(row => row.id === id) + 1), newer: page.newer }, 'after', 7);
    assert.deepEqual(older.map(row => row.id), allIds.slice(0, at));
    assert.deepEqual(newer.map(row => row.id), allIds.slice(at + 1));
  }
});

test('C002已知挤法只验正确性：千条家历史挤在200ms副本区间，before、around、after仍同一串', async t => {
  const h = await connected(t), expected = seed(h, 500, [100]);
  const ts = '2026-12-01T00:00:00.000Z';
  h.home.ctx.store.db.prepare('UPDATE messages SET ts = ? WHERE channel = ?').run(ts, 'dm-home-window');
  h.peer.ctx.store.db.prepare('UPDATE messages SET ts = ? WHERE channel = ? AND json_extract(metadata, ?) IS NOT NULL')
    .run('2026-12-01T00:00:00.200Z', 'dm-member-window', '$.replyPairId');
  for (const row of expected) if (row.home) row.ts = ts;
  expected.sort((a, b) => a.ts === b.ts ? a.raw - b.raw : a.ts < b.ts ? -1 : 1);
  const allIds = expected.map(row => row.id);
  const requestData = h.peer.ctx.homeBridge.requestData.bind(h.peer.ctx.homeBridge);
  let requests = 0;
  t.mock.method(h.peer.ctx.homeBridge, 'requestData', (...args) => { requests++; return requestData(...args); });
  const latest = await read(h, { limit: '20' });
  t.diagnostic(`C002已知挤法首页问家 ${requests} 次；只验不重不漏，不冒充正常排布预算`);
  assert.deepEqual((await walk(h, latest, 'before', 20)).map(row => row.id), allIds);
  const at = 500, id = allIds[at];
  const center = await read(h, { around: id, limit: '7' });
  assert.deepEqual(center.messages.map(row => row.id), allIds.slice(at - 7, at + 8));
  const newer = await walk(h, { messages: center.messages.slice(8), newer: center.newer }, 'after', 20);
  assert.deepEqual(newer.map(row => row.id), allIds.slice(at + 1));
});

test('连接码双后台：合并锚点删了、越窗、坏游标、参数冲突；旧家409与断家502不冒半份成功', async t => {
  const h = await connected(t), expected = seed(h, 40, [15100]);
  const target = expected[30].id;
  const page = await read(h, { around: String(target), limit: '2' });
  assert.ok(page.newer);
  const anchor = page.messages.at(-1).id;
  const backend = typeof anchor === 'number' ? h.peer : h.home;
  backend.ctx.store.db.prepare('DELETE FROM messages WHERE id = ?').run(Number(String(anchor).split(':').at(-1)));
  const gone = await h.peer.request('GET', ROUTE + '?' + new URLSearchParams({ after: page.newer }));
  assert.equal(gone.status, 400);
  assert.equal(gone.body.error, 'invalid_after');
  const missing = await h.peer.request('GET', ROUTE + '?' + new URLSearchParams({ around: String(anchor) }));
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'message_not_found');
  const foreign = insert(h.peer, 'other-window', 'user', 'foreign', {}, '2026-12-01T00:00:00.000Z');
  for (const id of [String(foreign), 'home:other-window:1', 'not-an-id']) {
    const result = await h.peer.request('GET', ROUTE + '?' + new URLSearchParams({ around: id }));
    assert.equal(result.status, 404);
    assert.equal(result.body.error, 'message_not_found');
  }
  for (const query of [{ around: String(target), after: 'bad' }, { around: String(target), before: 'bad' },
    { after: 'bad', before: 'bad' }, { around: String(target), localSessionId: '' }, { after: 'bad', localSessionId: 's1' }]) {
    const result = await h.peer.request('GET', ROUTE + '?' + new URLSearchParams(query));
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'invalid_query');
  }
  const current = await read(h, { around: String(target), limit: '2' });
  const restore = useMainHistory(h.home);
  for (const query of [{ around: String(target) }, { after: current.newer }]) {
    const result = await h.peer.request('GET', ROUTE + '?' + new URLSearchParams(query));
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'around_unsupported');
  }
  restore();
  await h.home.close();
  for (const query of [{ around: String(target) }, { after: current.newer }]) {
    const result = await h.peer.request('GET', ROUTE + '?' + new URLSearchParams(query));
    assert.equal(result.status, 502);
    assert.equal(result.body.error, 'home_history_unavailable');
  }
});
