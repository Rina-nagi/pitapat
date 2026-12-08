'use strict';

const { test, assert, bootMember, crypto, untilDone } = require('./routes-helpers.cjs');
const { syncFixture, filesHome, fileClient, fileChange, MOUSE } = require('./mouse-bodies-fixture.cjs');

test('同鼠同工作区真重启换家：不沿用旧B或旧冲突，新家按没有B对', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('USER.md', '上一家共同USER');
  await f.conflicted('AGENTS.md');
  const previousHome = (await f.client.list()).homeDevice;
  assert.deepEqual((await f.status()).conflicts.map(value => value.path), ['AGENTS.md']);
  const home = await filesHome(t, 'local'), client = fileClient(home, 'local');
  await client.write([fileChange('USER.md', '新家自己的USER', null)]);
  const listed = await client.list();
  assert.equal(typeof listed.homeDevice, 'string');
  assert.notEqual(listed.homeDevice, previousHome);
  const spawn = f.target.ctx.manager.deps.spawn;
  await f.target.close();
  const key = (await home.call('POST', '/api/device-keys', { name: '换家成员', issueId: crypto.randomUUID() })).body;
  const spaces = [{ id: 'sync-space', displayName: '换家工作区', workDir: f.targetDir,
    homeIdentity: { id: MOUSE, name: '梅', aliases: [] } }];
  const next = await bootMember(t, { homeUrl: home.base, homeKey: key.key, workspaces: spaces,
    windows: [{ id: 'sync-member-0', workspace: 'sync-space', displayName: '换家后的窗', transport: 'local', runner: 'pi',
      workDir: f.targetDir, pi: { provider: 'fixture', model: 'fixture', args: [], extensions: [] } }] });
  next.ctx.manager.deps.spawn = spawn;
  const device = next.ctx.homeBridge.rosterDevice();
  assert.equal((await home.call('POST', '/api/group/roster', { device, entries: [] }, { token: key.key })).status, 200);
  assert.equal((await home.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device })).status, 200);
  next.ctx.homeBridge.start();
  await untilDone(() => next.ctx.homeBridge.connected, '换家成员没连到新家');
  const before = f.snapshots.length;
  next.ctx.manager.runtime('sync-member-0').start();
  await untilDone(() => f.snapshots.length > before, '换家后的窗没有起');
  assert.equal(f.snapshots.at(-1).agents, '本机这份');
  assert.equal(f.read('USER.md'), '上一家共同USER');
  const status = (await next.call('GET', '/api/workspaces/sync-space/docs-sync')).body;
  assert.equal(status.error, null);
  assert.deepEqual(status.conflicts.map(value => value.path), ['USER.md']);
  const read = await client.read(['AGENTS.md', 'USER.md']);
  assert.deepEqual(read.files.map(value => Buffer.from(value.content, 'base64').toString()), ['本机这份', '新家自己的USER']);
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家里这份');
});
