'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, commandProxy, interruptMemberCreation, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('常规同步未登记后再超时：资格仍false且没有新提示；已登记超时能触发同一观察器', async t => {
  const state = { hold: false, entered: false };
  const f = await copyToMemberFixture(t, { configureSpaces(home) {
    home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] };
  }, bridgeBase: h => commandProxy(t, h, req => {
    if (!state.hold || req.method !== 'GET' || req.url !== `/api/mouse-files/${MOUSE}`) return false;
    state.entered = true; return true;
  }) });
  const sync = f.member.ctx.manager.deps.homeFilesSync;
  const runtime = f.member.ctx.manager.runtime('copy-member-main');
  const flows = []; runtime.on('flow', event => flows.push(event));
  const window = { runtime };
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: f.device })).status, 200);
  assert.equal((await sync.sync('copy-member', window)).enabled, true);
  flows.length = 0;
  state.hold = true;
  const positive = sync.sync('copy-member', window);
  await f.wait(async () => state.entered, Boolean, '已登记超时的正对照没有真正读HTTP');
  f.clock.tick(3001);
  assert.equal((await positive).error, 'timeout');
  assert.ok(flows.some(event => event.text?.includes('家连不上')), '相同观察器必须先能看到真实断网提示');
  state.hold = false;
  assert.equal((await sync.sync('copy-member', window)).enabled, true);
  assert.equal((await f.h.call('DELETE', `/api/mouse-bodies/${MOUSE}/${encodeURIComponent(f.device)}`)).status, 200);
  assert.deepEqual(await sync.sync('copy-member', window), { enabled: false });
  assert.equal((await f.member.call('GET', '/api/workspaces/copy-member/docs-sync')).body.enabled, false);
  flows.length = 0; state.entered = false; state.hold = true;
  const negative = sync.sync('copy-member', window);
  await f.wait(async () => state.entered, Boolean, '未登记后超时没有真正读HTTP');
  f.clock.tick(3001);
  assert.deepEqual(await negative, { enabled: false, error: 'timeout' });
  const status = await f.member.call('GET', '/api/workspaces/copy-member/docs-sync');
  assert.equal(status.body.enabled, false);
  assert.equal(status.body.error, 'timeout');
  assert.deepEqual(flows, []);
});

test('B建空目录后commitEmpty抛错：同笔重发复用身份目录，根下不留M-2或空壳', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  const root = f.member.ctx.config.workspaceRoot;
  const interrupted = await interruptMemberCreation(t, f), paused = interrupted.job;
  assert.equal(interrupted.directory, path.join(root, paused.mouse));
  assert.deepEqual(fs.readdirSync(root), [paused.mouse]);
  assert.deepEqual(fs.readdirSync(path.join(root, paused.mouse)), []);
  const before = (await f.member.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(before.some(space => space.id === paused.workspaceId), false);
  interrupted.release();
  const repeated = await f.start('new'); assert.equal(repeated.id, paused.id);
  const result = await f.done(paused.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId, result.mouse);
  assert.equal(workspace.workDir, path.join(root, result.mouse));
  assert.deepEqual(fs.readdirSync(root), [result.mouse]);
  assert.ok(fs.readdirSync(workspace.workDir).length > 0);
  assert.equal(interrupted.state.readCreation(result.workspaceId), null);
});
