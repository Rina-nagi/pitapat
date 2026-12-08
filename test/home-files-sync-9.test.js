'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert, boot, crypto, normalizeAgent, untilDone } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');
const RESOLVE = '/api/workspaces/sync-space/docs-sync/resolve';

test('留家里：本机旧件真实留底，换完从本机和状态读回', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  const reply = await f.target.call('POST', RESOLVE, { path: 'AGENTS.md', keep: 'home' });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.resolved, true);
  assert.equal(f.read('AGENTS.md'), '家里这份');
  assert.ok(f.backups().some(value => value.content === '本机这份'));
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家里这份');
  assert.deepEqual((await f.status()).conflicts, []);
});

test('真实手机钥匙可读冲突但不可resolve，同一输入App钥匙能做', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  const issued = await f.target.call('POST', '/api/phone/codes');
  assert.equal(issued.status, 200);
  const phone = await f.target.call('POST', '/api/phone/pair', { code: issued.body.code, name: '同步测试手机' });
  assert.equal(phone.status, 200);
  const auth = { token: phone.body.token }, body = { path: 'AGENTS.md', keep: 'local' };
  assert.equal((await f.target.call('GET', '/api/v1/workspaces/sync-space/docs-sync', undefined, auth)).status, 200);
  assert.equal((await f.target.call('POST', RESOLVE, body, auth)).status, 403);
  assert.equal((await f.status()).conflicts.length, 1);
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家里这份');
  assert.equal((await f.target.call('POST', RESOLVE, body)).status, 200);
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '本机这份');
});

test('真关旧后台再boot新数据目录：同工作区的B和冲突仍在', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('USER.md', 'USER原件');
  await f.conflicted('AGENTS.md');
  const before = await f.status(), spawn = f.target.ctx.manager.deps.spawn;
  await f.target.close();
  const key = (await f.h.call('POST', '/api/device-keys', { name: '重启后的同步成员', issueId: crypto.randomUUID() })).body;
  const tokenFile = path.join(f.root, 'restart-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: key.key }), { mode: 0o600 });
  const spaces = [{ id: 'sync-space', displayName: '同步测试', workDir: f.targetDir,
    homeIdentity: { id: 'mouse-m', name: '梅', aliases: [] } }];
  const raw = [{ id: 'sync-member-0', workspace: 'sync-space', displayName: '重启后同一窗', transport: 'local', runner: 'pi',
    workDir: f.targetDir, pi: { provider: 'fixture', model: 'fixture', args: [], extensions: [] } }];
  const next = await boot(t, raw.map(value => normalizeAgent(value, spaces)), {
    homeBridge: { kind: 'mousecrew', privateUrl: f.h.base, publicUrl: f.h.base, tokenFile },
  }, { agents: raw, workspaces: spaces });
  next.ctx.manager.deps.spawn = (...args) => { const child = spawn(...args); next.spawned.add(child); return child; };
  try {
    assert.notEqual(next.dir, f.target.dir);
    const device = next.ctx.homeBridge.rosterDevice();
    assert.equal((await f.h.call('POST', '/api/group/roster', { device, entries: [] }, { token: key.key })).status, 200);
    assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: 'mouse-m', device })).status, 200);
    next.ctx.homeBridge.start();
    await untilDone(() => next.ctx.homeBridge.connected, 'restarted backend did not connect');
    const restored = await next.call('GET', '/api/workspaces/sync-space/docs-sync');
    assert.equal(restored.status, 200);
    assert.deepEqual(restored.body.conflicts, before.conflicts);
    assert.equal(restored.body.lastSyncedAt, before.lastSyncedAt);
    await f.set('USER.md', '重启后家里改USER');
    const starts = f.snapshots.length;
    next.ctx.manager.runtime('sync-member-0').start();
    await untilDone(() => f.snapshots.length > starts, 'restarted window did not spawn');
    assert.equal(f.read('USER.md'), '重启后家里改USER');
    assert.equal(f.read('AGENTS.md'), '本机这份');
    assert.equal((await next.call('GET', '/api/workspaces/sync-space/docs-sync')).body.conflicts.length, 1);
  } finally { await next.close(); }
});

test('看冲突的真chmod000本机文件：报读不了且不带服务器绝对路径', async t => {
  if (process.platform === 'win32') { t.skip('Windows chmod不撤销现有读取ACL，无法用000制造真实读不了；按合同跳过。'); return; }
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  const file = path.join(f.targetDir, 'AGENTS.md'), encoded = JSON.stringify(f.targetDir).slice(1, -1);
  fs.chmodSync(file, 0o000);
  try {
    assert.throws(() => fs.readFileSync(file), error => error.code === 'EACCES' && JSON.stringify(error.message).includes(encoded));
    const reply = await f.target.call('GET', '/api/workspaces/sync-space/docs-sync/conflict?path=AGENTS.md');
    assert.equal(reply.status, 422);
    assert.equal(reply.body.code, 'local_unavailable');
    assert.equal(JSON.stringify(reply.body).includes(encoded), false);
  } finally { fs.chmodSync(file, 0o600); }
});
