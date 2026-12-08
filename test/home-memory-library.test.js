'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { pair, addSide, until, ITEM } = require('./home-memory-fixture.cjs');
const { LIST, SWITCHES, LOCAL, library, imported, THREE, writes, seedLocal, localReadGuard, conversationScope } = require('./home-memory-library-fixture.cjs');

test('真实双后台：列表搜索分页ids计数、改删批导入、召回记录全走家，成员旧库不动，开关只在成员', async t => {
  const { home, peer, scope } = await pair(t);
  const localBefore = seedLocal(peer);
  const rows = library(home).write(scope, Array.from({ length: 54 }, (_, i) => ({
    content: `家中编号${i}的沙漠观测记录，夜晚看见了远处的流星。`, title: `家条目${i}`,
  })), { source: 'import' });
  assert.equal(rows.every(row => row.inserted), true);
  const noLocalReads = localReadGuard(t, peer);
  const first = await peer.request('GET', LIST);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, library(home).listPage(scope, {}));
  assert.equal(first.body.entries.length, 50);
  const next = await peer.request('GET', `${LIST}?cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.equal(next.status, 200);
  assert.equal(next.body.entries.length, 4);
  assert.equal(new Set([...first.body.entries, ...next.body.entries].map(row => row.id)).size, 54);
  for (const query of [{ q: '编号17' }, { status: 'review' }, { limit: '1' }, { ids: `${rows[0].id},${rows[2].id}` }]) {
    const got = await peer.request('GET', `${LIST}?${new URLSearchParams(query)}`);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, library(home).listPage(scope, query));
  }
  const patched = await peer.request(...writes(rows[0].id)[0]);
  assert.equal(patched.status, 200);
  assert.equal(library(home).list(scope).find(row => row.id === rows[0].id).title, '改后的家条目');
  assert.equal((await peer.request(...writes(rows[1].id)[1])).status, 200);
  assert.equal(library(home).list(scope).some(row => row.id === rows[1].id), false);
  assert.equal((await peer.request(...writes(rows[2].id)[2])).status, 200);
  assert.equal(library(home).list(scope).find(row => row.id === rows[2].id).status, 'current');
  const beforeImport = library(home).list(scope);
  const dry = await peer.request('POST', `${LIST}/import`, { ...imported(THREE), dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.counts.inserted, 3);
  assert.deepEqual(library(home).list(scope), beforeImport);
  const added = await peer.request('POST', `${LIST}/import`, imported(THREE));
  assert.equal(added.status, 200);
  assert.equal(added.body.counts.inserted, 3);
  assert.equal(library(home).list(scope).length, beforeImport.length + 3);
  assert.equal(library(home).list(scope).filter(row => added.body.results.some(result => result.id === row.id))
    .every(row => row.source === 'import'), true);
  const client = await peer.client('member');
  assert.equal((await client.callTool({ name: 'memory_add', arguments: ITEM })).isError, undefined);
  const message = '鲸鱼风铃后来还会响吗？';
  assert.equal((await home.request('POST', '/api/agent/seat/chat', { message })).status, 200);
  await until(() => peer.prompts.some(prompt => prompt.includes(message)), 'home recall reaches member');
  const logs = await peer.request('GET', `${LIST}/recall-log?limit=1`);
  assert.equal(logs.status, 200);
  assert.equal(logs.body.rounds.length, 1);
  assert.equal(logs.body.rounds[0].messageExcerpt, message);
  const homeLogs = await home.request('POST', '/api/agent/seat/memory/recall-log', { limit: 1 });
  assert.equal(homeLogs.status, 200);
  assert.deepEqual(logs.body, homeLogs.body);
  const broken = structuredClone(homeLogs.body);
  assert.ok(broken.rounds[0].surfaced[0].hits.length);
  delete broken.rounds[0].surfaced[0].hits;
  home.intercept = (req, res) => {
    if (!req.url.endsWith('/memory/recall-log')) return false;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(broken));
    return true;
  };
  const unreadable = await peer.request('GET', `${LIST}/recall-log`);
  assert.equal(unreadable.status, 503);
  assert.equal(unreadable.body.code, 'home_unreachable');
  home.intercept = null;
  assert.equal((await peer.request('PUT', SWITCHES, { library: false })).status, 200);
  assert.equal((await peer.request('GET', SWITCHES)).body.library, false);
  assert.equal(JSON.parse(fs.readFileSync(peer.agentsFile, 'utf8')).workspaces.find(row => row.id === 'seat').memory.library, false);
  assert.equal(peer.ctx.manager.get('member').memory.library, false);
  const off = await client.callTool({ name: 'memory_add', arguments: ITEM });
  assert.equal(off.structuredContent.code, 'memory_off');
  assert.equal(home.ctx.manager.get('seat').memory?.library === false, false);
  noLocalReads();
  assert.deepEqual(library(peer).list(LOCAL), localBefore);
});

test('工作区取家窗主窗优先，不由界面传窗口；副窗排前也不抢主窗', async t => {
  const { home, peer } = await pair(t);
  const side = await addSide(home, peer);
  const original = peer.ctx.manager.list.bind(peer.ctx.manager);
  t.mock.method(peer.ctx.manager, 'list', () => [...original()].sort((a, b) => Number(b.id === side) - Number(a.id === side)));
  assert.equal(peer.ctx.manager.list()[0].id, side);
  const reply = await peer.request('GET', LIST);
  assert.equal(reply.status, 200);
  assert.equal(home.requests.findLast(request => request.url.endsWith('/memory/list')).url,
    '/api/agent/seat/memory/list');
});

test('家本机、别的设备、同分区别的工作区和不存在的id：三写都404，成员照转，所属范围仍能改', async t => {
  const { home, peer, scope } = await pair(t);
  for (const foreignScope of [LOCAL, { ...scope, partition: 'other-device' }, { ...scope, workspaceId: 'other' }]) {
    const [row] = library(home).write(foreignScope, [{ content: '这个范围里的待审条目，不属于成员的家分区。' }], { source: 'import' });
    assert.equal(row.inserted, true);
    const before = library(home).list(foreignScope);
    for (const request of writes(row.id)) {
      const got = await peer.request(...request);
      assert.equal(got.status, 404);
      assert.equal(got.body.code, 'unknown_memory');
    }
    assert.deepEqual(library(home).list(foreignScope), before);
    assert.equal(library(home).update(foreignScope, row.id, { title: '所属范围可改' }).entry.title, '所属范围可改');
    assert.equal(library(home).approve(foreignScope, row.id).status, 'current');
    assert.equal(library(home).remove(foreignScope, row.id), true);
  }
  for (const request of writes(999999)) {
    const got = await peer.request(...request);
    assert.equal(got.status, 404);
    assert.equal(got.body.code, 'unknown_memory');
  }
});

test('家六个新口独立钉入站名单、bridged、deviceKeyMay、正文白名单与禁查询串', async t => {
  const { home, key, scope } = await pair(t);
  const issued = await home.request('POST', '/api/device-keys', { name: '别的设备', issueId: randomUUID() });
  const otherKey = issued.body.key;
  const registered = await home.request('POST', '/api/group/roster', { device: 'other-device',
    entries: [{ id: 'other-mouse', name: '另一鼠', mouse: 'other-mouse', kind: 'main' }] }, otherKey);
  assert.equal(registered.status, 200);
  assert.notEqual(conversationScope(home.ctx.manager.get('other-mouse')).partition, scope.partition);
  const rows = library(home).write(scope, ['改的', '删的', '批的'].map(content => ({ content })), { source: 'import' });
  assert.equal(rows.every(row => row.inserted), true);
  const bodies = { list: {}, 'recall-log': { limit: 1 }, update: { id: rows[0].id, patch: { title: '修改' } },
    remove: { id: rows[1].id }, approve: { id: rows[2].id }, import: { items: [], dryRun: true } };
  for (const [action, body] of Object.entries(bodies)) {
    const path = `/api/agent/seat/memory/${action}`;
    assert.equal((await home.request('POST', path, body, otherKey)).status, 403, action);
    assert.equal((await home.request('POST', path, body, home.ctx.scopedTokens.create('seat'))).status, 403, action);
    assert.equal((await home.request('POST', path, body, null)).status, 401, action);
    assert.equal((await home.request('POST', path, { ...body, partition: scope.partition }, key)).status, 400, action);
    assert.equal((await home.request('POST', path, { ...body, workspaceId: scope.workspaceId }, key)).status, 400, action);
    assert.equal((await home.request('POST', path + '?partition=forged', body, key)).status, 400, action);
    const local = await home.request('POST', `/api/agent/local-home/memory/${action}`, body);
    assert.equal(local.status, 409, action);
    assert.equal(local.body.error, 'not_a_bridged_window', action);
    assert.equal((await home.request('POST', path, body, key)).status, 200, action);
  }
});

