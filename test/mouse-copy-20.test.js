'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, copyPeer, ORIGIN, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member bad_source：锁定或不属家本机的来源都未改即拒，锁定候选blocked', async t => {
  let locked;
  const f = await copyToMemberFixture(t, { configureSpaces(home) {
    locked = path.join(path.dirname(home[0].workDir), 'source-locked'); fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'SYSTEM.md'), '锁定来源不能改');
    home.push({ id: 'source-locked', displayName: '锁定来源', workDir: locked, mouse: { displayName: '锁定鼠', runner: 'claude' } });
  } });
  assert.equal((await f.listed()).body.candidates.find(space => space.workspaceId === 'source-locked').state, 'blocked');
  const before = await f.snapshot();
  for (const workspace of ['source-locked', 'copy-member']) for (const mode of ['new', 'overwrite', 'keep_both']) {
    const started = await f.h.call('POST', '/api/mouse-copy', { direction: 'to_member', device: f.device, workspace, mode,
      target: mode === 'overwrite' ? 'copy-member' : null });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const result = await f.done(started.body.job.id);
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.error.code, 'bad_source');
    assert.deepEqual(await f.snapshot(), before);
  }
  assert.equal(fs.readFileSync(path.join(locked, 'SYSTEM.md'), 'utf8'), '锁定来源不能改');
});

for (const registered of [false, true]) test(`to_member other_origin：${registered ? 'M已登记C原身' : 'C名册收M但不是身体'}，家和B都不变`, async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  await copyPeer(f, 'other-c', [{ ...ORIGIN, id: 'other-c-main', name: 'C原有窗', mouseName: 'C原有鼠', mouseAliases: [] }]);
  if (registered) assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: f.device })).status, 200);
  const claimed = await f.h.call('PATCH', '/api/agents/copy-local-1/settings', { homeIdentity: { id: MOUSE, name: 'Companion', aliases: [] } });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal((await f.listed()).body.candidates.find(space => space.workspaceId === 'copy-home').state, 'blocked');
  const before = await f.snapshot();
  for (const mode of ['new', 'overwrite', 'keep_both']) {
    const result = await f.done((await f.start(mode, mode === 'overwrite' ? 'copy-member' : null)).id);
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.error.code, 'other_origin');
    assert.deepEqual(await f.snapshot(), before);
  }
});
