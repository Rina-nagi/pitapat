'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, interruptCopy, copyRestart, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

for (const step of ['create', 'adopt']) test(`家真实重启：${step === 'create' ? '推完未建' : '已建未换原身'}，持久账接着做且只建一个`, async t => {
  const f = await copyFixture(t);
  const paused = await interruptCopy(t, f, step);
  const ledger = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'mouse-copy.json'), 'utf8'));
  assert.equal(ledger.jobs.length, 1);
  assert.equal(ledger.jobs[0].workspaceId, paused.job.workspaceId);
  const spaces = (await f.h.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(spaces.filter(space => space.id === paused.job.workspaceId).length, step === 'create' ? 0 : 1);
  assert.equal((await f.h.call('GET', `/api/mouse-files/${MOUSE}`)).body.files.length, Object.keys(f.files).length);
  paused.release();
  const restarted = await copyRestart(t, f);
  assert.notEqual(restarted.child.pid, process.pid);
  const result = await f.done(paused.job.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.workspaceId, paused.job.workspaceId);
  const workspace = await f.assertFiles(result.workspaceId);
  assert.equal(workspace.workDir, path.join(f.root, 'workspaces', MOUSE));
  const after = (await f.h.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(after.filter(space => space.homeIdentity?.id === MOUSE).length, 1);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.deepEqual(record, { mouse: MOUSE, origin: { workspaceId: result.workspaceId, device: null }, devices: [f.device] });
});

test('相同POST在跑时回同一个job，不同参数409，最后只有一笔账和一个工作区', async t => {
  const f = await copyFixture(t);
  const first = await f.start('new');
  const second = await f.start('new');
  assert.equal(second.id, first.id);
  const different = await f.h.call('POST', '/api/mouse-copy', { direction: 'to_home', device: f.device, mouse: MOUSE, mode: 'keep_both', target: null });
  assert.equal(different.status, 409);
  const result = await f.done(first.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  await f.assertFiles(result.workspaceId);
  const ledger = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'mouse-copy.json'), 'utf8'));
  assert.equal(ledger.jobs.length, 1);
  assert.equal(ledger.jobs[0].id, first.id);
  const spaces = (await f.h.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(spaces.filter(space => space.homeIdentity?.id === MOUSE).length, 1);
});
