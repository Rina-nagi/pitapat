'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, copyPeer, MOUSE, ORIGIN } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('成员清掉家里身份：候选blocked，no_identity且目标全部不变', async t => {
  const f = await copyFixture(t);
  const cleared = await f.member.call('PATCH', '/api/agents/copy-member-main/settings', { homeIdentity: null });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  const listed = await f.listed();
  assert.equal(listed.status, 200);
  assert.equal(listed.body.candidates[0].state, 'blocked');
  assert.equal(typeof listed.body.candidates[0].reason, 'string');
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'no_identity');
  assert.deepEqual(await f.snapshot(), before);
});

test('A已登记为C原身的身体：already_body，不能再拿它换原身', async t => {
  const f = await copyFixture(t, { async beforeConnect(setup) {
    await copyPeer(setup, 'copy-peer', [{ ...ORIGIN, id: 'copy-origin-on-peer', name: '另一台原身窗', mouseName: '另一台原身鼠', mouseAliases: [] }]);
    assert.equal((await setup.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: setup.device })).status, 200);
  } });
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'already_body');
  assert.deepEqual(await f.snapshot(), before);
});

test('new：手写超120单位的A名在前提阶段截短不劈emoji，A保持原名', async t => {
  const name = '长'.repeat(119) + '😀';
  const f = await copyFixture(t, { configureSpaces(home, member) { member[0].displayName = name; } });
  const source = fs.readFileSync(f.member.agentsFile, 'utf8');
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId);
  assert.equal(workspace.displayName, '长'.repeat(119));
  assert.equal(workspace.displayName.isWellFormed(), true);
  assert.ok(workspace.displayName.length <= 120);
  assert.equal(fs.readFileSync(f.member.agentsFile, 'utf8'), source);
});
