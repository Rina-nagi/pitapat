'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert, boot, crypto, normalizeAgent, untilDone } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

function notices(flows) { return flows.filter(value => value.showInConversation && value.text.startsWith('家连不上')); }

test('桥断且登记缓存未知：真重启后本机已有B，仍按上次对上时刻说一行', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '重启断桥用本机');
  const previous = await f.status();
  f.target.ctx.homeBridge.destroy();
  await f.wake(0); await f.stop(0);
  assert.equal(notices(f.flows).length, 1, '相同可见行计数先有已知登记的正对照');
  const spawn = f.target.ctx.manager.deps.spawn;
  await f.target.close();
  const key = (await f.h.call('POST', '/api/device-keys', { name: '断桥重启成员', issueId: crypto.randomUUID() })).body;
  const tokenFile = path.join(f.root, 'offline-restart-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: key.key }), { mode: 0o600 });
  const spaces = [{ id: 'sync-space', displayName: '同步测试', workDir: f.targetDir,
    homeIdentity: { id: 'mouse-m', name: '梅', aliases: [] } }];
  const raw = [{ id: 'sync-member-0', workspace: 'sync-space', displayName: '断桥重启窗', transport: 'local', runner: 'pi',
    workDir: f.targetDir, pi: { provider: 'fixture', model: 'fixture', args: [], extensions: [] } }];
  const next = await boot(t, raw.map(value => normalizeAgent(value, spaces)), {
    homeBridge: { kind: 'mousecrew', privateUrl: f.h.base, publicUrl: f.h.base, tokenFile },
  }, { agents: raw, workspaces: spaces });
  next.ctx.manager.deps.spawn = (...args) => { const child = spawn(...args); next.spawned.add(child); return child; };
  const flows = [];
  next.ctx.manager.on('flow', value => flows.push(value));
  assert.notEqual(next.dir, f.target.dir);
  assert.equal(next.ctx.homeBridge.connected, false);
  const before = f.snapshots.length;
  next.ctx.manager.runtime('sync-member-0').start();
  await untilDone(() => f.snapshots.length > before, '有B的断桥重启窗没有按本机起');
  assert.equal(f.snapshots.at(-1).agents, '重启断桥用本机');
  assert.equal(notices(flows).length, 1);
  assert.ok(notices(flows)[0].text.includes(previous.lastSyncedAt));
  assert.equal((await next.call('GET', '/api/workspaces/sync-space/docs-sync')).body.lastSyncedAt, previous.lastSyncedAt);
  await next.close();
});
