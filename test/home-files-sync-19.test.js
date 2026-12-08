'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

test('同家仅连接地址换成localhost：旧B继续取、旧冲突继续保留', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('USER.md', '同家的共同USER');
  await f.conflicted('AGENTS.md');
  const before = await f.status(), home = await f.client.list();
  assert.equal(home.homeDevice, fs.readFileSync(path.join(f.h.dir, 'machine-id'), 'utf8').trim());
  await f.set('USER.md', '同家换地址后的USER');
  const bridge = f.target.ctx.homeBridge;
  bridge.config.privateUrl = f.h.base.replace('127.0.0.1', 'localhost');
  bridge.config.publicUrl = bridge.config.privateUrl;
  const listed = await bridge.requestData('GET', '/api/mouse-files/mouse-m');
  assert.equal(listed.homeDevice, home.homeDevice, '换地址后的真HTTP仍然到同一个家');
  assert.equal((await f.wake(0)).agents, '本机这份');
  assert.equal(f.read('USER.md'), '同家换地址后的USER');
  const after = await f.status();
  assert.equal(after.error, null);
  assert.deepEqual(after.conflicts, before.conflicts);
});
