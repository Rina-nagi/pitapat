'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pair, backend, ITEM } = require('./home-memory-fixture.cjs');
const { LIST, LOCAL, library, imported, THREE, writes, seedLocal, localReadGuard } = require('./home-memory-library-fixture.cjs');

test('家在线同条批准两次：与本机同回409 not_in_review和人话，已批准条目不变', async t => {
  const { home, peer, scope } = await pair(t);
  const comparison = await backend(t);
  comparison.backfill();
  const items = [{ content: '博物馆在星期三收到了那幅失而复得的油画。' }];
  const [row] = library(home).write(scope, items, { source: 'import' });
  const [localRow] = library(comparison).write(LOCAL, items, { source: 'import' });
  assert.equal(row.inserted && localRow.inserted, true);
  const localPath = `${LIST}/${localRow.id}/approve`;
  const remotePath = `${LIST}/${row.id}/approve`;
  assert.equal((await comparison.request('POST', localPath)).status, 200);
  assert.equal((await peer.request('POST', remotePath)).status, 200);
  const local = await comparison.request('POST', localPath);
  assert.equal(local.status, 409);
  assert.equal(local.body.code, 'not_in_review');
  const before = library(home).list(scope);
  const remote = await peer.request('POST', remotePath);
  assert.deepEqual(library(home).list(scope), before);
  assert.equal(remote.status, local.status, '家通着时业务拒绝不能报家没连上');
  assert.deepEqual(remote.body, local.body);
});

test('列表同一查询串的拒绝与本机同码同话，家直连仍拒绝非字符串正文', async t => {
  const { home, peer, key, scope } = await pair(t);
  const comparison = await backend(t);
  comparison.backfill();
  const localBefore = seedLocal(peer);
  const [row] = library(home).write(scope, [ITEM], { source: 'import' });
  assert.equal(row.inserted, true);
  const noLocalReads = localReadGuard(t, peer);
  const positive = await peer.request('GET', `${LIST}?q=鲸鱼`);
  assert.equal(positive.status, 200);
  assert.deepEqual(positive.body, library(home).listPage(scope, { q: '鲸鱼' }));
  assert.equal(positive.body.entries.length, 1);
  await t.test('200个原始字的Unicode搜索仍与本机同为200', async () => {
    const q = `${'A'.repeat(199)}İ`;
    assert.equal([...q].length, 200);
    const route = `${LIST}?q=${encodeURIComponent(q)}`;
    const local = await comparison.request('GET', route);
    assert.equal(local.status, 200);
    const remote = await peer.request('GET', route);
    assert.equal(remote.status, local.status);
    assert.deepEqual(remote.body, library(home).listPage(scope, { q }));
  });
  for (const [query, code] of [
    ['q=风铃&q=蓝灯', 'invalid_request'],
    ['status=review&status=review', 'invalid_request'],
    ['cursor=first&cursor=second', 'invalid_cursor'],
    ['ids=1&ids=2', 'invalid_request'],
    [`q=${'长'.repeat(201)}&cursor=broken`, 'invalid_request'],
  ]) await t.test(query, async () => {
    const local = await comparison.request('GET', `${LIST}?${query}`);
    assert.equal(local.status, 400);
    assert.equal(local.body.code, code);
    const remote = await peer.request('GET', `${LIST}?${query}`);
    assert.equal(remote.status, local.status);
    assert.deepEqual(remote.body, local.body);
  });
  const direct = '/api/agent/seat/memory/list';
  assert.equal((await home.request('POST', direct, { q: '鲸鱼' }, key)).status, 200);
  for (const field of ['q', 'status', 'cursor', 'ids']) {
    assert.equal((await home.request('POST', direct, { [field]: ['first', 'second'] }, key)).status, 400);
  }
  noLocalReads();
  assert.deepEqual(library(peer).list(LOCAL), localBefore);
});

test('只有导入传60秒，列表和修改沿原默认限时', async t => {
  const { home, peer, scope } = await pair(t);
  const [row] = library(home).write(scope, [ITEM], { source: 'import' });
  const calls = t.mock.method(peer.ctx.homeBridge, 'requestData');
  assert.equal((await peer.request('GET', LIST)).status, 200);
  assert.equal((await peer.request(...writes(row.id)[0])).status, 200);
  assert.equal((await peer.request('POST', `${LIST}/import`, imported(THREE))).status, 200);
  assert.deepEqual(calls.mock.calls.map(call => [call.arguments[1].split('/').at(-1), call.arguments[4]]), [
    ['list', undefined], ['update', undefined], ['import', { timeoutMs: 60_000 }],
  ]);
});
