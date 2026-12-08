'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, MOUSE } = require('./mouse-bodies-fixture.cjs');
const exportAll = require('./conversation-export-fixture.cjs');
test.after(() => mock.timers.reset());

test('new：真成员推五份和skill，家建空工作区、换原身并带入已在家的原话', async t => {
  const f = await copyFixture(t);
  const source = await f.wait(async () => f.h.ctx.manager.list().find(window => window.bridged && window.bridgedDevice === f.device),
    Boolean, '真推名册没有收下成员主窗');
  assert.equal(f.h.ctx.conversationArchive.backfill({ created: true }).ready, true);
  const entry = require('../kit/core/conversationArchive/ArchiveMessage')({ id: 501, role: 'user', content: '成员已经搬到家的原话',
    ts: '2026-01-01T00:00:00.000Z', metadata: '{}' }, source).entry;
  assert.equal((await f.h.call('POST', '/api/archive-move/import', { rows: [{ homeIdentityId: source.id, entry, pairKey: null }] }, { token: f.key.key })).status, 200);
  const listed = await f.listed();
  assert.equal(listed.status, 200);
  assert.equal(listed.body.candidates[0].state, 'new');
  const job = await f.start('new');
  const result = await f.done(job.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId);
  assert.equal(workspace.displayName, 'Companion');
  assert.equal(workspace.workDir, path.join(f.root, 'workspaces', MOUSE));
  assert.equal(workspace.homeIdentity.id, MOUSE);
  assert.equal(workspace.companion, true);
  assert.deepEqual(workspace.conversationRelay, { enabled: false, content: 'messages_and_tools' });
  assert.deepEqual(workspace.windows, []);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.deepEqual(record, { mouse: MOUSE, origin: { workspaceId: result.workspaceId, device: null }, devices: [f.device] });
  const exported = await exportAll(f.h.call, `/api/workspaces/${result.workspaceId}/conversation-export`);
  assert.equal(exported.status, 200);
  assert.match(JSON.stringify(exported.body), /成员已经搬到家的原话/);
});

test('new：已有M文件夹一律另建M-2，原SYSTEM不能推入家', async t => {
  const f = await copyFixture(t);
  const old = path.join(f.root, 'workspaces', MOUSE);
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'SYSTEM.md'), '这个目录不是本次新建的');
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId);
  assert.equal(workspace.workDir, `${old}-2`);
  assert.equal(fs.readFileSync(path.join(old, 'SYSTEM.md'), 'utf8'), '这个目录不是本次新建的');
});

test('new：本机同名先拒，名册登记家文件和目标会话都不动', async t => {
  const f = await copyFixture(t, { clash: true });
  assert.equal((await f.listed()).body.candidates[0].state, 'clash');
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'name_taken');
  assert.deepEqual(await f.snapshot(), before);
});
