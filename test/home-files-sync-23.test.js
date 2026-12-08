'use strict';

const { test, assert, bootMember, crypto, untilDone } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

test('同目录换未登记鼠断桥重启：不读旧鼠基线冲突、不提示旧时刻', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  const old = await f.status();
  assert.ok(old.lastSyncedAt);
  assert.deepEqual(old.conflicts.map(value => value.path), ['AGENTS.md']);
  const spawn = f.target.ctx.manager.deps.spawn;
  await f.target.close();
  const key = (await f.h.call('POST', '/api/device-keys', { name: '断桥新鼠', issueId: crypto.randomUUID() })).body;
  const spaces = [{ id: 'sync-space', displayName: '换鼠', workDir: f.targetDir,
    homeIdentity: { id: 'unregistered-new-mouse', name: '未登记新鼠', aliases: [] } }];
  const next = await bootMember(t, { homeUrl: f.h.base, homeKey: key.key, workspaces: spaces,
    windows: [{ id: 'sync-member-0', workspace: 'sync-space', displayName: '断桥换鼠', transport: 'local', runner: 'pi', workDir: f.targetDir,
      pi: { provider: 'fixture', model: 'fixture', args: [], extensions: [] } }] });
  next.ctx.manager.deps.spawn = spawn;
  assert.equal(next.ctx.homeBridge.connected, false);
  const status = await next.call('GET', '/api/workspaces/sync-space/docs-sync');
  assert.equal(status.status, 200);
  assert.equal(status.body.lastSyncedAt, null);
  assert.deepEqual(status.body.conflicts, []);
  const conflict = await next.call('GET', '/api/workspaces/sync-space/docs-sync/conflict?path=AGENTS.md');
  assert.equal(conflict.status, 502);
  assert.equal(conflict.body.code, 'disconnected');
  const rt = next.ctx.manager.runtime('sync-member-0'), flows = [], before = f.snapshots.length;
  rt.on('flow', event => flows.push(event));
  rt.start();
  await untilDone(() => f.snapshots.length > before, '断桥新鼠没有照本机起');
  assert.equal(f.snapshots.at(-1).agents, '本机这份');
  assert.equal(flows.filter(value => /家连不上/.test(value.text || '')).length, 0);
  const after = await next.call('GET', '/api/workspaces/sync-space/docs-sync');
  assert.equal(after.body.lastSyncedAt, null);
  assert.deepEqual(after.body.conflicts, []);
});
