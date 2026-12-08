'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, commandProxy, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member相同POST共用job，别参数409，落盘只一笔和一个B工作区', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  const first = await f.start('new'), second = await f.start('new');
  assert.equal(second.id, first.id);
  const different = await f.h.call('POST', '/api/mouse-copy', { direction: 'to_member', device: f.device, workspace: 'copy-home', mode: 'keep_both', target: null });
  assert.equal(different.status, 409);
  const result = await f.done(first.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  await f.assertFiles(result.workspaceId, result.mouse);
  const ledger = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'mouse-copy.json'), 'utf8'));
  assert.equal(ledger.jobs.length, 1);
  const spaces = (await f.member.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(spaces.filter(space => space.homeIdentity?.id === result.mouse).length, 1);
});

test('to_member W正被to_home覆盖时409，原覆盖仍能完成', async t => {
  const f = await copyToMemberFixture(t);
  const first = await f.h.call('POST', '/api/mouse-copy', { direction: 'to_home', device: f.device, mouse: MOUSE, mode: 'overwrite', target: 'copy-home' });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const denied = await f.h.call('POST', '/api/mouse-copy', { direction: 'to_member', device: f.device, workspace: 'copy-home', mode: 'new', target: null });
  assert.equal(denied.status, 409);
  assert.equal((await f.done(first.body.job.id)).state, 'done');
});

test('to_member B离线到create过期：保留running/member_offline，再POST换命令号、同id只建一个', async t => {
  let offline = false;
  const f = await copyToMemberFixture(t, { noClash: true, bridgeBase: h => commandProxy(t, h, (_req, res) => {
    if (!offline) return false;
    res.writeHead(503); res.end('{"error":"fixture_offline"}'); return true;
  }) });
  assert.equal((await f.listed()).status, 200);
  offline = true; f.member.ctx.homeBridge.retry();
  await f.wait(async () => f.member.ctx.homeBridge.connected, value => !value, '成员没有真断开');
  const first = await f.start('new');
  await f.wait(() => f.job(first.id), job => job.step === 'member', '家没有完成认领登记和W同步');
  f.clock.tick(60001);
  const paused = await f.wait(() => f.job(first.id), job => job.error?.code === 'member_offline', 'create没有真实过期');
  assert.equal(paused.state, 'running', JSON.stringify(paused));
  const commandsFile = path.join(f.h.dir, 'device-commands.json');
  const expired = JSON.parse(fs.readFileSync(commandsFile, 'utf8')).find(row => row.name === 'mouse-copy-create');
  assert.equal(expired.status, 'expired');
  offline = false; f.member.ctx.homeBridge.retry();
  await f.wait(async () => f.member.ctx.homeBridge.connected, Boolean, '成员没有重连');
  const resumed = await f.start('new');
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.workspaceId, paused.workspaceId);
  const result = await f.done(first.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  await f.assertFiles(result.workspaceId, result.mouse);
  const commands = JSON.parse(fs.readFileSync(commandsFile, 'utf8')).filter(row => row.name === 'mouse-copy-create');
  assert.equal(commands.length, 2);
  assert.notEqual(commands[0].id, commands[1].id);
  const spaces = (await f.member.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(spaces.filter(space => space.homeIdentity?.id === result.mouse).length, 1);
});
