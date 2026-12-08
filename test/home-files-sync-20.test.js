'use strict';

const { test, assert, bootMember, crypto, untilDone } = require('./routes-helpers.cjs');
const { syncFixture, fileChange, ORIGIN } = require('./mouse-bodies-fixture.cjs');

test('同工作区真重启换鼠：旧B与旧冲突作废，新鼠按没有B对', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('USER.md', '旧鼠共同USER');
  await f.conflicted('AGENTS.md');
  assert.deepEqual((await f.status()).conflicts.map(value => value.path), ['AGENTS.md']);
  const origin = (await f.h.call('POST', '/api/device-keys', { name: '新鼠原点', issueId: crypto.randomUUID() })).body;
  const mouse = 'mouse-next';
  const entry = { ...ORIGIN, id: 'next-origin', mouse, name: '新鼠', mouseName: '新鼠', mouseAliases: [] };
  assert.equal((await f.h.call('POST', '/api/group/roster', { device: 'next-origin-device', entries: [entry] }, { token: origin.key })).status, 200);
  const spawn = f.target.ctx.manager.deps.spawn;
  await f.target.close();
  const key = (await f.h.call('POST', '/api/device-keys', { name: '换鼠成员', issueId: crypto.randomUUID() })).body;
  const spaces = [{ id: 'sync-space', displayName: '换鼠工作区', workDir: f.targetDir,
    homeIdentity: { id: mouse, name: '新鼠', aliases: [] } }];
  const next = await bootMember(t, { homeUrl: f.h.base, homeKey: key.key, workspaces: spaces,
    windows: [{ id: 'sync-member-0', workspace: 'sync-space', displayName: '换鼠后的窗', transport: 'local', runner: 'pi',
      workDir: f.targetDir, pi: { provider: 'fixture', model: 'fixture', args: [], extensions: [] } }] });
  next.ctx.manager.deps.spawn = spawn;
  const device = next.ctx.homeBridge.rosterDevice();
  assert.equal((await f.h.call('POST', '/api/group/roster', { device, entries: [] }, { token: key.key })).status, 200);
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse, device })).status, 200);
  const route = `/api/mouse-files/${mouse}`;
  assert.equal((await f.h.call('POST', `${route}/write`, { changes: [fileChange('USER.md', '新鼠家里USER', null)] })).status, 200);
  next.ctx.homeBridge.start();
  await untilDone(() => next.ctx.homeBridge.connected, '换鼠成员没连到家');
  const before = f.snapshots.length;
  next.ctx.manager.runtime('sync-member-0').start();
  await untilDone(() => f.snapshots.length > before, '换鼠后的窗没有起');
  assert.equal(f.snapshots.at(-1).agents, '本机这份');
  assert.equal(f.read('USER.md'), '旧鼠共同USER');
  const status = (await next.call('GET', '/api/workspaces/sync-space/docs-sync')).body;
  assert.equal(status.error, null);
  assert.deepEqual(status.conflicts.map(value => value.path), ['USER.md']);
  const home = await f.h.call('POST', `${route}/read`, { paths: ['AGENTS.md', 'USER.md'] });
  assert.deepEqual(home.body.files.map(value => Buffer.from(value.content, 'base64').toString()), ['本机这份', '新鼠家里USER']);
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家里这份');
});
