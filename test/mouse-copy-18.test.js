'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, copyPeer, fileTree, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member keep_both：另鼠Companion (1)，避B未推名册身份，W和B原工作区不变', async t => {
  const f = await copyToMemberFixture(t, { configureSpaces(_home, member) {
    const workDir = path.join(path.dirname(member[0].workDir), 'identity-held'); fs.mkdirSync(workDir);
    member.push({ id: 'identity-held', displayName: 'B另一间', workDir, homeIdentity: { id: 'companion', name: 'B独有身份', aliases: [] } });
  } });
  const sourceBefore = fileTree(f.homeDir), targetBefore = fileTree(f.memberDir), rosterBefore = fs.readFileSync(f.h.agentsFile, 'utf8');
  assert.ok(sourceBefore.length); assert.ok(targetBefore.length);
  const result = await f.done((await f.start('keep_both')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.notEqual(result.mouse, 'companion');
  const workspace = await f.assertFiles(result.workspaceId, result.mouse);
  assert.equal(workspace.displayName, 'Companion (1)');
  assert.equal(workspace.homeIdentity.id, result.mouse);
  assert.deepEqual(fileTree(f.homeDir), sourceBefore);
  assert.deepEqual(fileTree(f.memberDir), targetBefore);
  assert.equal(fs.readFileSync(f.h.agentsFile, 'utf8'), rosterBefore);
  const source = (await f.h.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === 'copy-home');
  assert.ok(!source.homeIdentity);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === result.mouse);
  assert.deepEqual(record, { mouse: result.mouse, origin: { workspaceId: result.mouse, device: f.device }, devices: [] });
});

test('to_member keep_both：B已有Companion (1)就建(2)，按B名字而不是家名字算', async t => {
  const f = await copyToMemberFixture(t, { configureSpaces(_home, member) {
    const workDir = path.join(path.dirname(member[0].workDir), 'numbered'); fs.mkdirSync(workDir);
    member.push({ id: 'numbered', displayName: 'Companion (1)', workDir, homeIdentity: { id: 'numbered', aliases: [] } });
  } });
  const before = fileTree(f.homeDir);
  const result = await f.done((await f.start('keep_both')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId, result.mouse);
  assert.equal(workspace.displayName, 'Companion (2)');
  assert.deepEqual(fileTree(f.homeDir), before);
  assert.ok((await f.member.call('GET', '/api/workspaces')).body.workspaces.some(space => space.id === 'numbered' && space.displayName === 'Companion (1)'));
});

test('to_member keep_both：W已有M的B基线时原样保留，不bind为M′也不改M登记', async t => {
  const f = await copyToMemberFixture(t, { noClash: true, configureSpaces(home) { home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] }; } });
  await copyPeer(f, 'baseline-body-c', []);
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'baseline-body-c' })).status, 200);
  const sync = f.h.ctx.manager.deps.homeFilesSync;
  await sync.copySync('copy-home', new AbortController().signal);
  const file = path.join(f.homeDir, '.mousecrew/home-files-sync.json');
  const baseline = fs.readFileSync(file, 'utf8');
  assert.equal(JSON.parse(JSON.parse(baseline).source)[0], MOUSE);
  const registration = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  const before = fileTree(f.homeDir);
  const result = await f.done((await f.start('keep_both')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.notEqual(result.mouse, MOUSE);
  assert.equal(fs.readFileSync(file, 'utf8'), baseline, 'W的B来源和整个基线文件不能被独立副本改写');
  assert.deepEqual(fileTree(f.homeDir), before);
  assert.deepEqual((await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE), registration);
  await f.assertFiles(result.workspaceId, result.mouse);
});
