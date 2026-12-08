'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member B实判name_taken：列表后改名撞名，真实命令失败透到job且B不变', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  assert.equal((await f.listed()).status, 200);
  assert.equal((await f.member.call('PATCH', '/api/workspaces/copy-member', { displayName: 'Companion' })).status, 200);
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'name_taken');
  await f.assertMemberUnchanged(before);
  const commands = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'device-commands.json'), 'utf8'));
  assert.ok(commands.some(row => row.name === 'mouse-copy-create' && row.status === 'failed' && row.reason === 'name_taken'));
  const source = (await f.h.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === 'copy-home');
  assert.equal(source.homeIdentity.id, result.mouse);
});

test('to_member B实判no_workspace_root：列表后撤根配置，job failed不当成离线重试', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  assert.equal((await f.listed()).status, 200);
  f.member.ctx.config.workspaceRoot = null;
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'no_workspace_root');
  await f.assertMemberUnchanged(before);
  const commands = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'device-commands.json'), 'utf8'));
  assert.ok(commands.some(row => row.name === 'mouse-copy-create' && row.status === 'failed' && row.reason === 'no_workspace_root'));
});

test('to_member B实判bad_target：列表后真实归档目标，job failed且不再碰B', async t => {
  const f = await copyToMemberFixture(t, { configureSpaces(_home, member) {
    const workDir = path.join(path.dirname(member[0].workDir), 'spare'); fs.mkdirSync(workDir);
    member.push({ id: 'spare', displayName: '保留工作区', workDir, homeIdentity: { id: 'spare', aliases: [] } });
  } });
  assert.equal((await f.listed()).status, 200);
  const archived = await f.member.call('POST', '/api/workspaces/copy-member/archive', {});
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  const before = await f.snapshot();
  const result = await f.done((await f.start('overwrite', 'copy-member')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'bad_target');
  await f.assertMemberUnchanged(before);
  const commands = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'device-commands.json'), 'utf8'));
  assert.ok(commands.some(row => row.name === 'mouse-copy-adopt' && row.status === 'failed' && row.reason === 'bad_target'));
});
