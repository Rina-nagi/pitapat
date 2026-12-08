'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pair, backend, ITEM } = require('./home-memory-fixture.cjs');
const { LIST, LOCAL, library, imported, THREE, writes, seedLocal, localReadGuard } = require('./home-memory-library-fixture.cjs');

test('真实导入已提交但响应不结束：成员超时报503，重导按家中已有条目认duplicate', async t => {
  const { home, peer, scope } = await pair(t);
  const before = seedLocal(peer);
  const original = peer.ctx.homeBridge.requestData.bind(peer.ctx.homeBridge);
  const timed = t.mock.method(peer.ctx.homeBridge, 'requestData', (method, path, body, id, options) =>
    original(method, path, body, id, { ...options, timeoutMs: 100 }));
  home.intercept = (req, res) => {
    if (!req.url.endsWith('/memory/import')) return false;
    res.end = () => res;
    return false;
  };
  const first = await peer.request('POST', `${LIST}/import`, imported(THREE));
  assert.equal(first.status, 503);
  assert.equal(first.body.code, 'home_unreachable');
  const committed = library(home).list(scope);
  assert.equal(committed.length, 3);
  home.intercept = null;
  timed.mock.restore();
  const retry = await peer.request('POST', `${LIST}/import`, imported(THREE));
  assert.equal(retry.status, 200);
  assert.equal(retry.body.counts.duplicate, 3);
  assert.equal(retry.body.counts.inserted, 0);
  assert.deepEqual(library(home).list(scope), committed);
  assert.deepEqual(library(peer).list(LOCAL), before);
});

test('外部家工作区仍走成员本机库和新的工作区写路由', async t => {
  const { peer } = await pair(t, 'external');
  const [row] = seedLocal(peer);
  const got = await peer.request('GET', LIST);
  assert.equal(got.status, 200);
  assert.equal(got.body.entries[0].id, row.id);
  const patched = await peer.request(...writes(row.id)[0]);
  assert.equal(patched.status, 200);
  assert.equal(library(peer).list(LOCAL)[0].title, '改后的家条目');
});

test('家在线改成重复原话：与本机同回422 duplicate和人话，家库不变', async t => {
  const { home, peer, scope } = await pair(t);
  const comparison = await backend(t);
  comparison.backfill();
  const items = ['茶馆的木窗旁摆着一盏蓝色台灯。', '登山队在七月十五日测量冰川的厚度。']
    .map(content => ({ content }));
  const rows = library(home).write(scope, items, { source: 'import' });
  const localRows = library(comparison).write(LOCAL, items, { source: 'import' });
  assert.equal([...rows, ...localRows].every(row => row.inserted), true);
  const patch = { content: items[1].content };
  const local = await comparison.request('PATCH', `${LIST}/${localRows[0].id}`, patch);
  assert.equal(local.status, 422);
  assert.equal(local.body.code, 'duplicate');
  const before = library(home).list(scope);
  const remote = await peer.request('PATCH', `${LIST}/${rows[0].id}`, patch);
  assert.deepEqual(library(home).list(scope), before);
  assert.equal(remote.status, local.status, '家通着时业务拒绝不能报家没连上');
  assert.deepEqual(remote.body, local.body);
});

