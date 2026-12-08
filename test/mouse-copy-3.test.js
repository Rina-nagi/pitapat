'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, fileTree, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('keep_both：另建Companion (1)，原工作区和A不变、没有身份或身体', async t => {
  const f = await copyFixture(t, { clash: true });
  const before = await f.snapshot(), syncStateFile = path.join('.mousecrew', 'home-files-sync.json');
  const source = fileTree(f.memberDir).filter(([file]) => file !== syncStateFile);
  const result = await f.done((await f.start('keep_both')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId);
  assert.equal(workspace.displayName, 'Companion (1)');
  assert.equal(workspace.homeIdentity, undefined);
  assert.equal(workspace.companion, true);
  assert.deepEqual(workspace.windows, []);
  assert.deepEqual(fileTree(f.memberDir).filter(([file]) => file !== syncStateFile), source);
  const after = await f.snapshot();
  assert.deepEqual(after.target, before.target);
  assert.deepEqual(after.sessions, before.sessions);
  const original = (await f.h.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === 'copy-home');
  assert.equal(original.homeIdentity, undefined);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.deepEqual(record, { mouse: MOUSE, origin: { workspaceId: MOUSE, device: f.device }, devices: [] });
});

test('keep_both：Companion (1)已存在则建(2)，既有那间一字不动', async t => {
  const f = await copyFixture(t, { configureSpaces(home) { home[0].displayName = 'Companion (1)'; } });
  const original = fileTree(f.homeDir);
  const result = await f.done((await f.start('keep_both')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal((await f.assertFiles(result.workspaceId)).displayName, 'Companion (2)');
  assert.deepEqual(fileTree(f.homeDir), original);
});

test('keep_both：120单位末尾emoji截短不劈字，后缀(10)重算而A名字不变', async t => {
  const name = '甲'.repeat(115) + '😀乙😀';
  assert.equal(name.length, 120);
  const f = await copyFixture(t, { configureSpaces(home, member) { member[0].displayName = name; } });
  const source = fs.readFileSync(f.member.agentsFile, 'utf8');
  const first = await f.done((await f.start('keep_both')).id);
  assert.equal(first.state, 'done', JSON.stringify(first));
  const created = await f.assertFiles(first.workspaceId);
  assert.equal(created.displayName, '甲'.repeat(115) + ' (1)');
  assert.equal(created.displayName.isWellFormed(), true);
  assert.ok(created.displayName.length <= 120);
  for (let index = 2; index < 10; index++) {
    const workDir = path.join(f.root, `occupied-${index}`);
    fs.mkdirSync(workDir);
    const reply = await f.h.call('POST', '/api/workspaces', { displayName: '甲'.repeat(115) + ` (${index})`, workDir });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
  }
  const tenth = await f.done((await f.start('keep_both')).id);
  assert.equal(tenth.state, 'done', JSON.stringify(tenth));
  const renamed = await f.assertFiles(tenth.workspaceId);
  assert.equal(renamed.displayName, '甲'.repeat(115) + ' (10)');
  assert.ok(renamed.displayName.length <= 120);
  assert.equal(renamed.displayName.isWellFormed(), true);
  assert.equal(fs.readFileSync(f.member.agentsFile, 'utf8'), source);
});
