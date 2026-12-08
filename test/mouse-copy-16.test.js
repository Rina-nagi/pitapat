'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, copyPeer, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member new：出厂Companion认领M、B为身体、空目录与文件开关正确、W说明书不变', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  const source = (await f.listed()).body.candidates.find(space => space.workspaceId === 'copy-home');
  assert.equal(source.state, 'new');
  assert.equal(source.mouse, null);
  const windows = (await f.member.call('GET', '/api/roster?group=app')).body.roster.length;
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.direction, 'to_member');
  assert.equal(result.workspace, 'copy-home');
  const workspace = await f.assertFiles(result.workspaceId, result.mouse);
  assert.equal(workspace.displayName, 'Companion');
  assert.equal(workspace.homeIdentity.id, result.mouse);
  assert.equal(workspace.companion, true);
  assert.deepEqual(workspace.conversationRelay, { enabled: false, content: 'messages_and_tools' });
  assert.equal(workspace.workDir, path.join(f.member.ctx.config.workspaceRoot, result.mouse));
  assert.equal(fs.existsSync(path.join(workspace.workDir, '.agents/skills/mousecrew-factory/SKILL.md')), false);
  assert.equal((await f.member.call('GET', '/api/roster?group=app')).body.roster.length, windows);
  const original = (await f.h.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === 'copy-home');
  assert.equal(original.homeIdentity.id, result.mouse);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === result.mouse);
  assert.deepEqual(record, { mouse: result.mouse, origin: { workspaceId: 'copy-home', device: null }, devices: [f.device] });
  assert.equal(fs.readFileSync(path.join(f.homeDir, 'source-project.js'), 'utf8'), '家项目代码不能拷');
});

test('to_member new：W已有M原身和身体C，追加B不丢C', async t => {
  const f = await copyToMemberFixture(t, { noClash: true, configureSpaces(home) { home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] }; } });
  await copyPeer(f, 'existing-body-c', []);
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'existing-body-c' })).status, 200);
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.mouse, MOUSE);
  await f.assertFiles(result.workspaceId, result.mouse);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.deepEqual(record.origin, { workspaceId: 'copy-home', device: null });
  assert.deepEqual(record.devices, ['existing-body-c', f.device]);
});

test('to_member new：已有root/M和SYSTEM不读不写，创建M-2且家文件仍是W', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  const occupied = path.join(f.member.ctx.config.workspaceRoot, 'companion');
  fs.mkdirSync(occupied, { recursive: true });
  fs.writeFileSync(path.join(occupied, 'SYSTEM.md'), '这是别的目录，不能同步进家');
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.mouse, 'companion');
  const workspace = await f.assertFiles(result.workspaceId, result.mouse);
  assert.equal(workspace.workDir, `${occupied}-2`);
  assert.equal(fs.readFileSync(path.join(occupied, 'SYSTEM.md'), 'utf8'), '这是别的目录，不能同步进家');
});
