'use strict';

const { test, assert, crypto } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

test('L=B而家改了：真实spawn已读到家里AGENTS，旧本机确实留底', async t => {
  const f = await syncFixture(t, 'member', 1);
  f.local('AGENTS.md', '本机旧的'); await f.set('AGENTS.md', '本机旧的');
  assert.equal((await f.target.call('PUT', '/api/workspaces/sync-space/docs/agents', { content: '本机旧的' })).status, 200);
  let baseline;
  const deadline = Date.now() + 3000;
  do {
    baseline = await f.status();
    if (baseline.lastSyncedAt) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  assert.ok(baseline.lastSyncedAt, '起进程闸以外的真实UI入口先建立B');
  const history = new Set(f.backups().map(value => value.name));
  await f.set('AGENTS.md', '家里新的');
  assert.equal((await f.wake(0)).agents, '家里新的');
  assert.ok(f.backups().some(value => !history.has(value.name) && value.content === '本机旧的'));
  assert.deepEqual((await f.status()).conflicts, []);
});

test('H=B而本机改了：按本机起，权威读口读回本机sha和真实设备来源', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '原来的');
  f.local('AGENTS.md', '本机新的');
  assert.equal((await f.wake(0)).agents, '本机新的');
  const home = await f.get('AGENTS.md');
  assert.equal(home.entry.sha256, digest('本机新的'));
  assert.equal(home.entry.device, f.device);
  assert.equal(Buffer.from(home.content, 'base64').toString(), '本机新的');
});

test('三边不同只停AGENTS，其他份照常取送，冲突带两边sha和时刻', async t => {
  const f = await syncFixture(t, 'member', 1);
  f.local('AGENTS.md', '共同的'); f.local('USER.md', '旧用户');
  await f.set('AGENTS.md', '共同的'); await f.set('USER.md', '旧用户');
  await f.wake(0); await f.stop(0);
  f.local('AGENTS.md', '本机改的'); await f.set('AGENTS.md', '家改的');
  await f.set('USER.md', '家里新用户'); f.local('SYSTEM.md', '本机新system');
  assert.equal((await f.wake(0)).agents, '本机改的');
  assert.equal(f.read('USER.md'), '家里新用户');
  assert.equal(Buffer.from((await f.get('SYSTEM.md')).content, 'base64').toString(), '本机新system');
  const state = await f.status();
  assert.equal(state.conflicts.length, 1);
  assert.equal(state.conflicts[0].path, 'AGENTS.md');
  assert.equal(state.conflicts[0].localSha, digest('本机改的'));
  assert.equal(state.conflicts[0].homeSha, digest('家改的'));
  assert.ok(Number.isFinite(Date.parse(state.conflicts[0].localModifiedAt)));
  assert.ok(Number.isFinite(Date.parse(state.conflicts[0].homeModifiedAt)));
  assert.equal(f.flows.filter(value => value.showInConversation && value.text.includes('两台都改过')).length, 1);
});

test('同一个冲突再起不重复说，仍用本机且没有偷清冲突', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  const before = f.flows.filter(value => value.showInConversation && value.text.includes('两台都改过')).length;
  assert.equal(before, 1);
  assert.equal((await f.wake(0)).agents, '本机这份');
  assert.equal(f.flows.filter(value => value.showInConversation && value.text.includes('两台都改过')).length, before);
  assert.equal((await f.status()).conflicts[0].path, 'AGENTS.md');
});
