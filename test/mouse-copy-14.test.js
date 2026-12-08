'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, MOUSE } = require('./mouse-bodies-fixture.cjs');
const MouseFiles = require('../src/lib/mouse-files');
test.after(() => mock.timers.reset());

test('成员首轮同步限时后下一轮成功：同一拷贝done且文件正确', async t => {
  const f = await copyFixture(t);
  const list = MouseFiles.prototype.list, gate = Promise.withResolvers();
  let held = false, rounds = 0;
  t.after(() => gate.resolve());
  t.mock.method(MouseFiles.prototype, 'list', async function(mouse) {
    if (mouse === MOUSE && !held) { held = true; await gate.promise; }
    return list.call(this, mouse);
  });
  const sync = f.member.ctx.manager.deps.homeFilesSync, original = sync.sync.bind(sync);
  t.mock.method(sync, 'sync', (...args) => { rounds++; return original(...args); });
  const started = await f.start('new');
  const timedOut = await f.wait(() => f.member.call('GET', '/api/workspaces/copy-member/docs-sync'),
    reply => reply.body.error === 'timeout', '成员首轮没有撞到真实单轮限时');
  assert.equal(timedOut.status, 200);
  assert.equal(held, true);
  gate.resolve();
  const result = await f.done(started.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(rounds, 2, '第一轮限时，第二轮必须真实成功，不能把限时那轮记成成功');
  await f.assertFiles(result.workspaceId);
});

test('成员推送同步未登记：第一轮立即failed而不是等命令总限时', async t => {
  const f = await copyFixture(t);
  const unregistered = await f.h.call('GET', `/api/mouse-files/${MOUSE}`);
  assert.equal(unregistered.status, 404);
  assert.equal(unregistered.body.error, 'not_registered');
  const sync = f.member.ctx.manager.deps.homeFilesSync, original = sync.sync.bind(sync);
  let rounds = 0;
  t.mock.method(sync, 'sync', (...args) => { rounds++; return original(...args); });
  const id = f.h.ctx.deviceCommands.issue({ device: f.device, name: 'mouse-copy-push', params: { mouse: MOUSE },
    ttlMs: 600000, timeoutMs: 600000 });
  const command = await f.wait(() => f.h.ctx.deviceCommands.read(id),
    value => value.status === 'failed' || rounds > 1, '未登记同步没有立即结束');
  assert.equal(command.status, 'failed', JSON.stringify(command));
  assert.equal(command.reason, 'files_unavailable');
  assert.equal(rounds, 1);
  const status = await f.member.call('GET', '/api/workspaces/copy-member/docs-sync');
  assert.equal(status.status, 200);
  assert.equal(status.body.enabled, false);
  assert.equal(status.body.error, 'http_404');
});
