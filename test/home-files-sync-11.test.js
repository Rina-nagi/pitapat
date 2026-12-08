'use strict';

const { test, assert, crypto } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

test('家本机L=B而H改：直接函数取下，spawn已读新版且旧件留底', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline('AGENTS.md', '家本机旧的');
  await f.set('AGENTS.md', '家存新版');
  assert.equal((await f.wake(0)).agents, '家存新版');
  assert.ok(f.backups().some(value => value.content === '家本机旧的'));
  assert.deepEqual((await f.status()).conflicts, []);
});

test('家本机H=B而L改：直接函数送家，写入来源是家本机', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline('AGENTS.md', '共同原件');
  f.local('AGENTS.md', '家本机改的新件');
  assert.equal((await f.wake(0)).agents, '家本机改的新件');
  const home = await f.get('AGENTS.md');
  assert.equal(home.entry.sha256, digest('家本机改的新件'));
  assert.equal(home.entry.device, null);
  assert.equal(Buffer.from(home.content, 'base64').toString(), '家本机改的新件');
});

test('家本机三边不同只停这一份，其他份仍直接取送', async t => {
  const f = await syncFixture(t, 'local', 1);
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
  assert.equal(state.conflicts[0].localSha, digest('本机改的'));
  assert.equal(state.conflicts[0].homeSha, digest('家改的'));
  assert.equal(f.flows.filter(value => value.showInConversation && value.text.includes('两台都改过')).length, 1);
});

test('家本机同一冲突再起仍本机且不重复一行', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.conflicted('AGENTS.md');
  const before = f.flows.filter(value => value.showInConversation && value.text.includes('两台都改过')).length;
  assert.equal(before, 1);
  assert.equal((await f.wake(0)).agents, '本机这份');
  assert.equal(f.flows.filter(value => value.showInConversation && value.text.includes('两台都改过')).length, before);
  assert.equal((await f.status()).conflicts[0].path, 'AGENTS.md');
});
