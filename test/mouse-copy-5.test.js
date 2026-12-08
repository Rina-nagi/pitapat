'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, fileTree, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('任何mode：推文件命令等到A离线过期，member_offline、只留原身A登记', async t => {
  const f = await copyFixture(t);
  assert.equal((await f.listed()).status, 200);
  const before = await f.snapshot();
  f.member.ctx.homeBridge.destroy();
  const job = await f.start('new');
  await f.wait(() => f.job(job.id), value => value.step === 'push', '没有进入推文件这一步');
  f.clock.tick(60001);
  const result = await f.done(job.id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'member_offline');
  const after = await f.snapshot();
  for (const key of ['roster', 'files', 'target', 'sessions']) assert.deepEqual(after[key], before[key], key);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.deepEqual(record, { mouse: MOUSE, origin: { workspaceId: MOUSE, device: f.device }, devices: [] });
});

test('任何mode：成员真回unsupported，member_outdated且没有建工作区或换原身', async t => {
  const f = await copyFixture(t, { commandHandlers: {} });
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'member_outdated');
  assert.match(result.error.message, /版本太旧/);
  assert.deepEqual(await f.snapshot(), before);
});

test('overwrite：不是本机、锁定或另一只已登记原身都bad_target，所有目标不变', async t => {
  const extra = [];
  const f = await copyFixture(t, { configureSpaces(home) {
    const root = path.dirname(home[0].workDir);
    extra.push({ id: 'copy-locked', displayName: '锁定工作区', workDir: path.join(root, 'locked'),
      mouse: { displayName: '锁定鼠', runner: 'claude' } });
    extra.push({ id: 'copy-other', displayName: '别的鼠原身', workDir: path.join(root, 'other'),
      homeIdentity: { id: 'other-mouse', name: '别的本机鼠', aliases: [] } });
    for (const space of extra) { fs.mkdirSync(space.workDir); fs.writeFileSync(path.join(space.workDir, 'SYSTEM.md'), '不能改这间'); }
    home.push(...extra);
  } });
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: 'other-mouse', device: f.device })).status, 200);
  const before = await f.snapshot(), otherFiles = extra.map(space => fileTree(space.workDir));
  for (const target of ['copy-member', 'copy-locked', 'copy-other']) {
    const result = await f.done((await f.start('overwrite', target)).id);
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.error.code, 'bad_target', target);
    assert.deepEqual(await f.snapshot(), before);
    assert.deepEqual(extra.map(space => fileTree(space.workDir)), otherFiles);
  }
});
