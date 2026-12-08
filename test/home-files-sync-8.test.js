'use strict';

const { test, assert, crypto } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

function digest(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

test('冲突列表从真实后台读到路径、双sha、本机时刻及家来源时刻', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  const state = await f.status();
  assert.equal(state.enabled, true);
  assert.equal(state.connected, true);
  assert.ok(Number.isFinite(Date.parse(state.lastSyncedAt)));
  assert.equal(state.total, 1); assert.equal(state.truncated, false);
  const [conflict] = state.conflicts;
  assert.equal(conflict.path, 'AGENTS.md');
  assert.equal(conflict.localSha, digest('本机这份'));
  assert.equal(conflict.homeSha, digest('家里这份'));
  assert.ok(Number.isFinite(Date.parse(conflict.localModifiedAt)));
  assert.ok(Number.isFinite(Date.parse(conflict.homeModifiedAt)));
  assert.equal(conflict.homeDevice, null);
  assert.equal((await f.target.call('GET', '/api/workspaces/sync-space/docs-sync?extra=1')).status, 400);
});

test('看一份冲突实际读到两边内容，不把metadata当内容', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  const reply = await f.target.call('GET', '/api/workspaces/sync-space/docs-sync/conflict?path=AGENTS.md');
  assert.equal(reply.status, 200);
  assert.equal(reply.body.encoding, 'base64');
  assert.equal(Buffer.from(reply.body.local.content, 'base64').toString(), '本机这份');
  assert.equal(Buffer.from(reply.body.home.content, 'base64').toString(), '家里这份');
  assert.equal(reply.body.local.sha256, digest('本机这份'));
  assert.equal(reply.body.home.sha256, digest('家里这份'));
  assert.equal((await f.target.call('GET', '/api/workspaces/sync-space/docs-sync/conflict?path=AGENTS.md&extra=1')).status, 400);
});

test('留本机使用记下的家sha，家权威读口和冲突列表都确认成功', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  assert.equal((await f.status()).conflicts.length, 1);
  assert.equal((await f.target.call('POST', '/api/workspaces/sync-space/docs-sync/resolve', { path: 'AGENTS.md', keep: 'local', extra: 1 })).status, 400);
  const reply = await f.target.call('POST', '/api/workspaces/sync-space/docs-sync/resolve', { path: 'AGENTS.md', keep: 'local' });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.resolved, true);
  const home = await f.get('AGENTS.md');
  assert.equal(home.entry.sha256, digest('本机这份'));
  assert.equal(home.entry.device, f.device);
  assert.equal(Buffer.from(home.content, 'base64').toString(), '本机这份');
  assert.deepEqual((await f.status()).conflicts, []);
});

test('留本机时家又变：CAS不等仍冲突，列表更新成新家sha而不盖它', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  const previous = (await f.status()).conflicts[0].homeSha;
  const fresh = await f.set('AGENTS.md', '家又变过');
  assert.notEqual(fresh, previous);
  const reply = await f.target.call('POST', '/api/workspaces/sync-space/docs-sync/resolve', { path: 'AGENTS.md', keep: 'local' });
  assert.equal(reply.status, 409);
  assert.equal(reply.body.code, 'conflict_changed');
  assert.equal((await f.status()).conflicts[0].homeSha, fresh);
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家又变过');
  assert.equal(f.read('AGENTS.md'), '本机这份');
});
