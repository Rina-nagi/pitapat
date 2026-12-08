'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, copyPeer, ORIGIN, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member bad_target：目标锁定或不在B，所有文件名册登记会话不变', async t => {
  const f = await copyToMemberFixture(t, { configureSpaces(_home, member) {
    const workDir = path.join(path.dirname(member[0].workDir), 'locked-target'); fs.mkdirSync(workDir);
    fs.writeFileSync(path.join(workDir, 'SYSTEM.md'), '锁定目标不能改');
    member.push({ id: 'locked-target', displayName: '锁定目标', workDir, mouse: { displayName: '锁定鼠', runner: 'claude' } });
  } });
  const before = await f.snapshot();
  for (const target of ['copy-home', 'locked-target']) {
    const result = await f.done((await f.start('overwrite', target)).id);
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.error.code, 'bad_target');
    assert.deepEqual(await f.snapshot(), before);
  }
});

test('to_member bad_target：B是目标旧身份的已登记原身，拒绝且全不变', async t => {
  const f = await copyToMemberFixture(t);
  await f.wait(async () => f.h.ctx.manager.list().some(window => window.bridged && window.bridgedDevice === f.device), Boolean, 'B没有真推名册');
  await copyPeer(f, 'old-body-c', []);
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'old-body-c' })).status, 200);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.equal(record.origin.device, f.device);
  const before = await f.snapshot();
  const result = await f.done((await f.start('overwrite', 'copy-member')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'bad_target');
  assert.deepEqual(await f.snapshot(), before);
});

test('to_member bad_target：B是目标旧身份的已登记身体，拒绝且全不变', async t => {
  const f = await copyToMemberFixture(t, { async beforeConnect(setup) {
    await copyPeer(setup, 'old-origin-c', [{ ...ORIGIN, id: 'old-origin-c-main', name: 'C原身窗', mouseName: 'C原身鼠', mouseAliases: [] }]);
    assert.equal((await setup.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: setup.device })).status, 200);
  } });
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.equal(record.origin.device, 'old-origin-c');
  assert.deepEqual(record.devices, [f.device]);
  const before = await f.snapshot();
  const result = await f.done((await f.start('overwrite', 'copy-member')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'bad_target');
  assert.deepEqual(await f.snapshot(), before);
});
