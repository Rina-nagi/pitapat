'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, seed } = require('./linked-history-fixture.cjs');

test('连接码双后台：after晚到家不重话，途中搬家保持已读边界；新家消息可见，窗口搜索旧页不重不漏', async t => {
  const h = await connected(t), expected = seed(h, 60, [-500, 30100, 60500]);
  const history = async query => {
    const result = await h.peer.request('GET', '/api/agent/member-window/history?' + new URLSearchParams(query));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const search = async query => {
    const result = await h.peer.request('GET', '/api/messages/search?' + new URLSearchParams({ q: 'needle', ...query }));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const firstSearch = await search({ window: 'member-window' });
  assert.equal(firstSearch.hits.length, 20);
  const firstQuestion = insert(h.home, 'home-window', 'user', 'needle-new-question', {}, '2026-12-01T00:01:10.000Z');
  const lateLocal = insert(h.peer, 'member-window', 'assistant', 'needle-late-reply', { caller: 'dm:home', replyPairId: 'late-pair' }, '2026-12-01T00:01:10.100Z');
  const nextQuestion = insert(h.home, 'home-window', 'user', 'needle-next-question', {}, '2026-12-01T00:01:10.200Z');
  const start = await history({ around: expected.findLast(row => row.home).id, limit: '1' });
  assert.ok(start.newer);
  const first = await history({ after: start.newer, limit: '2' });
  assert.deepEqual(first.messages.map(row => row.id), [`home:home-window:${firstQuestion}`, lateLocal]);
  assert.ok(first.newer);
  const lateHome = insert(h.home, 'home-window', 'assistant', 'needle-late-reply', { caller: 'dm', replyPairId: 'late-pair' }, '2026-12-01T00:01:10.300Z');
  const newest = insert(h.home, 'home-window', 'user', 'needle-newest-question', {}, '2026-12-01T00:01:10.400Z');
  const nextIds = [`home:home-window:${nextQuestion}`, `home:home-window:${newest}`];
  const late = await history({ after: first.newer, limit: '2' });
  assert.deepEqual(late.messages.map(row => row.id), nextIds);
  assert.equal(late.newer, null);
  const manifest = await h.peer.request('POST', '/api/archive-move/export', {});
  assert.equal(manifest.status, 200);
  const window = manifest.body.windows.find(row => row.windowId === 'member-window');
  assert.equal(window.count, expected.filter(row => !row.home).length, '住家回话不进原话库，本机旧话必须真走搬家');
  const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
  assert.equal(exported.status, 200);
  assert.equal(exported.body.done, true);
  assert.equal(exported.body.rows.length, window.count);
  const imported = await h.peer.ctx.homeBridge.requestData('post', '/api/archive-move/import', { rows: exported.body.rows });
  assert.equal(imported.imported + imported.duplicate, window.count);
  const committed = await h.peer.request('POST', '/api/archive-move/commit', window);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.equal(committed.body.moved, window.count);
  const resumed = await history({ after: start.newer, limit: '2' });
  assert.deepEqual(resumed.messages.map(row => row.id), first.messages.map(row => row.id), '已显示的本机旧话搬家后不能再出一遍');
  const moved = await history({ after: first.newer, limit: '2' });
  assert.deepEqual(moved.messages.map(row => row.id), nextIds);
  assert.equal(moved.newer, null);
  assert.equal((await search({})).hits.length, 0, '全局不回已搬家的原话');
  const homeHistory = await h.home.request('GET', '/api/agent/home-window/history?limit=200');
  assert.equal(homeHistory.status, 200);
  const aliases = new Map(homeHistory.body.messages.filter(row => row.sourceId).map(row => [row.sourceId, `home:home-window:${row.id}`]));
  assert.equal(aliases.size, window.count, '从家侧权威历史读口读回每条原话的绑定');
  assert.equal(aliases.has(lateLocal), false, '住家回话没有冒充已搬家的原话');
  assert.ok(homeHistory.body.messages.some(row => row.id === lateHome && row.sourceId === null));
  const normalize = id => typeof id === 'number' ? aliases.get(id) : id;
  const hits = [...firstSearch.hits];
  let cursor = firstSearch.hits.at(-1).cursor, more = firstSearch.more;
  for (let index = 0; more && index < 10; index++) {
    const page = await search({ window: 'member-window', before: cursor });
    hits.push(...page.hits);
    more = page.more;
    cursor = page.hits.at(-1)?.cursor;
  }
  assert.equal(more, false);
  assert.deepEqual(hits.map(row => normalize(row.id)), [...expected].reverse().map(row => normalize(row.id)));
  const movedOnly = await search({ window: 'member-window', q: 'needle-local-1' });
  const original = expected.find(row => !row.home && row.ts.endsWith('30.100Z'));
  assert.deepEqual(movedOnly.hits.map(row => row.id), [aliases.get(original.id)]);
  const selected = await history({ around: aliases.get(original.id), limit: '1' });
  assert.equal(selected.target, aliases.get(original.id));
});
