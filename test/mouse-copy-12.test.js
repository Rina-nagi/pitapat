'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, copyPeer, copyBeforeDone, MOUSE } = require('./mouse-bodies-fixture.cjs');
const MouseFiles = require('../src/lib/mouse-files');
test.after(() => mock.timers.reset());

function denyList(t) {
  const list = MouseFiles.prototype.list;
  return t.mock.method(MouseFiles.prototype, 'list', function(mouse) {
    if (mouse === MOUSE) throw Object.assign(new Error('fixture_current_list_failed'), { code: 'EIO' });
    return list.call(this, mouse);
  });
}

test('成员曾成功同步后本轮清单EIO：真push命令失败，家不创建也不换原身', async t => {
  const f = await copyFixture(t);
  await f.wait(async () => f.h.ctx.manager.list(), windows => windows.some(window => window.bridgedDevice === f.device
    && window.workspaceIdentity?.id === MOUSE), '来源名册没有送到家');
  await copyPeer(f, 'copy-warmup-body', []);
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'copy-warmup-body' })).status, 200);
  const sync = f.member.ctx.manager.deps.homeFilesSync;
  assert.equal((await sync.sync('copy-member', null)).enabled, true);
  assert.equal(sync.status('copy-member').total, 0);
  const syncedAt = sync.status('copy-member').lastSyncedAt;
  assert.ok(syncedAt, '正对照：上轮确实同步成功，不是从未启用');
  f.put(f.memberDir, 'SYSTEM.md', '成员本轮新内容，不能当作已推送');
  const before = await f.snapshot();
  const denied = denyList(t);
  const started = await f.start('new');
  const result = await f.wait(() => f.job(started.id), job => job.state === 'failed'
    || ['create', 'adopt', 'sync', 'done'].includes(job.step), '成员推送没有返回');
  denied.mock.restore();
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'files_unavailable');
  assert.equal(result.step, 'push');
  assert.equal(sync.status('copy-member').lastSyncedAt, syncedAt);
  assert.deepEqual(await f.snapshot(), before);
  const commands = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'device-commands.json'), 'utf8'));
  assert.equal(commands.find(row => row.name === 'mouse-copy-push').status, 'failed');
});

test('家曾同步成功后续做本轮清单EIO：不能拿旧的零冲突把job记done', async t => {
  const f = await copyFixture(t);
  const paused = await copyBeforeDone(t, f, 'new');
  await f.assertFiles(paused.job.workspaceId);
  const sync = f.h.ctx.manager.deps.homeFilesSync;
  const syncedAt = sync.status(paused.job.workspaceId).lastSyncedAt;
  assert.ok(syncedAt);
  const spaces = (await f.h.call('GET', '/api/workspaces')).body.workspaces;
  const target = spaces.find(space => space.id === paused.job.workspaceId);
  f.put(target.workDir, 'SYSTEM.md', '本机本轮改过，清单失败不能记成完成');
  const before = await f.snapshot();
  const denied = denyList(t);
  paused.release();
  assert.equal((await f.start('new')).id, paused.job.id);
  const result = await f.wait(() => f.job(paused.job.id), job => job.state === 'done' || job.error?.code !== 'EACCES', '本轮同步没返回');
  denied.mock.restore();
  assert.equal(result.state, 'running', JSON.stringify(result));
  assert.equal(result.step, 'sync');
  assert.ok(result.error, '本轮失败要让调用方知道');
  assert.equal(sync.status(target.id).lastSyncedAt, syncedAt);
  assert.deepEqual(await f.snapshot(), before);
});

test('keep_both取完未记done后改副本再续做：原鼠的权威清单和内容不变', async t => {
  const f = await copyFixture(t);
  const paused = await copyBeforeDone(t, f, 'keep_both');
  const spaces = (await f.h.call('GET', '/api/workspaces')).body.workspaces;
  const target = spaces.find(space => space.id === paused.job.workspaceId);
  const heads = await f.h.call('GET', `/api/mouse-files/${MOUSE}`);
  const contents = await f.h.call('POST', `/api/mouse-files/${MOUSE}/read`, { paths: Object.keys(f.files) });
  assert.equal(heads.status, 200);
  assert.equal(contents.status, 200);
  assert.equal(Buffer.from(contents.body.files.find(file => file.path === 'SYSTEM.md').content, 'base64').toString('utf8'), f.files['SYSTEM.md']);
  f.put(target.workDir, 'SYSTEM.md', '只属于独立副本的新内容，不许写回原鼠');
  paused.release();
  assert.equal((await f.start('keep_both')).id, paused.job.id);
  const result = await f.done(paused.job.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.deepEqual((await f.h.call('GET', `/api/mouse-files/${MOUSE}`)).body, heads.body);
  assert.deepEqual((await f.h.call('POST', `/api/mouse-files/${MOUSE}/read`, { paths: Object.keys(f.files) })).body, contents.body);
  assert.equal(fs.readFileSync(path.join(f.memberDir, 'SYSTEM.md'), 'utf8'), f.files['SYSTEM.md']);
  assert.equal((await f.h.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === target.id).homeIdentity, undefined);
});
