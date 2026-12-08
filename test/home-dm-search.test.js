'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { connected, insert, seed } = require('./linked-history-fixture.cjs');

async function search(h, query) {
  const result = await h.peer.request('GET', '/api/messages/search?' + new URLSearchParams(query));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function walk(h, query) {
  const pages = [], hits = [];
  let before;
  for (let index = 0; index < 10; index++) {
    const page = await search(h, { ...query, ...(before ? { before } : {}) });
    assert.ok(page.hits.length <= 20);
    pages.push(page);
    hits.push(...page.hits);
    if (!page.more) return { pages, hits };
    assert.ok(page.hits.length);
    before = page.hits.at(-1).cursor;
  }
  assert.fail('search must finish');
}

async function around(h, id) {
  return h.peer.request('GET', '/api/agent/member-window/history?' + new URLSearchParams({ around: String(id), limit: '1' }));
}

test('连接码双后台窗口搜：完整历史按20条续到尾、两种命中id能around、同毫秒同文不误并、查询和窗口绑定', async t => {
  const h = await connected(t), expected = seed(h, 38, [-500, 18100, 38500]);
  const same = insert(h.home, 'home-window', 'assistant', 'needle-local-1', {}, '2026-12-01T00:00:18.100Z');
  expected.push({ id: `home:home-window:${same}`, raw: same, ts: '2026-12-01T00:00:18.100Z', home: true });
  expected.sort((a, b) => a.ts === b.ts ? a.home === b.home ? a.raw - b.raw : a.home ? 1 : -1 : a.ts < b.ts ? -1 : 1);
  const ids = [...expected].reverse().map(row => row.id);
  const all = await walk(h, { q: 'needle', window: 'member-window' });
  assert.deepEqual(all.hits.map(row => row.id), ids);
  assert.deepEqual(all.pages.map(page => page.hits.length), [20, 20, 20, 20]);
  assert.equal(all.pages[0].total, null);
  assert.equal(all.pages.at(-1).more, false);
  assert.ok(all.pages.every(page => page.indexing === false));
  const first = all.pages[0];
  const fromHit = await search(h, { q: 'needle', window: 'member-window', before: first.hits[3].cursor });
  assert.deepEqual(fromHit.hits.map(row => row.id), ids.slice(4, 24));
  for (const id of [ids[0], ids[1], ids[2], `home:home-window:${same}`, expected.find(row => !row.home && row.ts.endsWith('18.100Z')).id]) {
    const page = await around(h, id);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.target, id);
    assert.ok(page.body.messages.some(row => row.id === id));
  }
  for (const query of [{ q: 'other', window: 'member-window', before: first.hits[3].cursor },
    { q: 'needle', window: 'other-window', before: first.hits[3].cursor },
    { q: 'needle', window: 'member-window', before: 'bad' }]) {
    const result = await h.peer.request('GET', '/api/messages/search?' + new URLSearchParams(query));
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'invalid_before');
  }
  for (const row of [expected.find(value => !value.home && value.ts.endsWith('38.500Z')),
    expected.find(value => value.home && value.ts.endsWith('10.000Z'))]) {
    const q = row.home ? 'needle-question-10' : 'needle-local-2';
    assert.deepEqual((await search(h, { q, window: 'member-window' })).hits.map(hit => hit.id), [row.id]);
    new ConversationRepository((row.home ? h.home : h.peer).ctx.store).deleteMessages(row.home ? 'home-window' : 'member-window', [row.raw]);
    assert.deepEqual((await search(h, { q, window: 'member-window' })).hits, []);
    const gone = await around(h, row.id);
    assert.equal(gone.status, 404);
    assert.equal(gone.body.error, 'message_not_found');
  }
});

test('连接码双后台全局搜：只剩本机独有；已记副本断家仍排除；窗口搜旧家缺口和断家均503不回半页', async t => {
  const h = await connected(t, { group: true, beforeBridge: old => seed(old, 38, []) });
  const expected = seed(h, 0, [-500, 18100, 38500]);
  const local = insert(h.peer, 'other-local', 'assistant', 'needle-reply-5', { replyPairId: 'pair-5' }, '2026-12-01T00:00:22.000Z');
  const group = Number(h.peer.ctx.store.msg.insert.run('group', 'assistant', 'needle-reply-5', '2026-12-01T00:00:21.000Z',
    JSON.stringify({ replyPairId: 'pair-5' })).lastInsertRowid);
  const onlyLocal = expected.filter(row => !row.home).map(row => row.id);
  const online = await walk(h, { q: 'needle' });
  assert.deepEqual(new Set(online.hits.map(row => row.id)), new Set([...onlyLocal, local, group]));
  assert.equal(online.pages[0].total, 5);
  assert.ok(online.hits.some(row => row.kind === 'group' && row.id === group));
  h.home.intercept = (req, res) => {
    if (new URL(req.url, 'http://fixture').pathname !== '/api/messages/search') return false;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
    return true;
  };
  const old = await h.peer.request('GET', '/api/messages/search?q=needle&window=member-window');
  assert.equal(old.status, 503);
  assert.deepEqual(old.body, { error: 'search_unavailable' });
  h.home.intercept = null;
  assert.equal((await search(h, { q: 'needle', window: 'member-window' })).hits.length, 20);
  await h.home.close();
  const offline = await walk(h, { q: 'needle' });
  assert.deepEqual(new Set(offline.hits.map(row => row.id)), new Set([...onlyLocal, local, group]),
    '本轮已成功确认家里有的副本断家后仍排除；本机独有不丢');
  const failed = await h.peer.request('GET', '/api/messages/search?q=needle&window=member-window');
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body, { error: 'search_unavailable' });
});
