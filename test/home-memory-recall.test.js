'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pair, ITEM } = require('./home-memory-fixture.cjs');
const { PREFIX, ASK, library, calls, rounds } = require('./home-memory-recall-fixture.cjs');

for (const [label, patch, message] of [
  ['召回关着', { memory: { library: true, recall: false } }, ASK],
  ['工作模式', { compactKind: 'work' }, ASK],
  ['原话太短', {}, '鲸鱼'],
]) test(`${label}：成员原门拒绝召回，不问家也不拼块`, async t => {
  const { home, peer, scope } = await pair(t);
  const client = await peer.client('member');
  assert.equal((await client.callTool({ name: 'memory_add', arguments: ITEM })).isError, undefined);
  const runtime = peer.ctx.manager.runtime('member');
  const row = home.ctx.store.msg.all.all('dm-seat').find(row => row.role === 'user');
  const recall = peer.ctx.homeBridge.delivery.getMemoryRecall();
  const input = { runtime, caller: 'dm:home', message: ASK, homeDmId: JSON.parse(row.metadata).dmId };
  const positive = await recall.prepare(input);
  assert.ok(recall.prefix(input, positive).includes(PREFIX));
  assert.equal(calls(home), 1);
  assert.equal(rounds(home, scope).length, 1);
  Object.assign(runtime.cfg, patch);
  const gated = { ...input, message };
  assert.equal(recall.prefix(gated, await recall.prepare(gated)), '');
  assert.equal(calls(home), 1);
  assert.equal(rounds(home, scope).length, 1);
});

test('ACP窗口：成员原门照样召回、拼块', async t => {
  const { home, peer, scope } = await pair(t);
  const client = await peer.client('member');
  assert.equal((await client.callTool({ name: 'memory_add', arguments: ITEM })).isError, undefined);
  const runtime = peer.ctx.manager.runtime('member');
  Object.assign(runtime.cfg, { runner: 'acp', acp: { provider: 'kiro', command: 'not-spawned' } });
  const row = home.ctx.store.msg.all.all('dm-seat').find(row => row.role === 'user');
  const recall = peer.ctx.homeBridge.delivery.getMemoryRecall();
  const input = { runtime, caller: 'dm:home', message: ASK, homeDmId: JSON.parse(row.metadata).dmId };
  assert.ok(recall.prefix(input, await recall.prepare(input)).includes(PREFIX));
  assert.equal(calls(home), 1);
  assert.equal(rounds(home, scope).length, 1);
});

