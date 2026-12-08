'use strict';

const { test, assert } = require('./routes-helpers.cjs');
const { syncFixture, holdFilesList } = require('./mouse-bodies-fixture.cjs');

test('旧清单还没回时桥已断：同工作区后启动的窗先按本机起，不等旧同步', async t => {
  const f = await syncFixture(t, 'member', 2);
  await f.baseline('AGENTS.md', '断桥时的本机');
  const hold = holdFilesList(t, f.mouseFiles);
  f.runtime(0).start();
  await hold.ready;
  const bridge = f.target.ctx.homeBridge;
  bridge.destroy();
  assert.equal(bridge.connected, false);
  assert.equal(f.runtime(0).proc, null);
  const second = await f.wake(1);
  assert.equal(second.agents, '断桥时的本机');
  assert.equal(f.runtime(0).proc, null, '后启动的断桥窗口不能等旧请求超时后才起');
  const notice = f.flows.filter(value => value.agent === f.runtime(1).name && value.text.startsWith('家连不上'));
  assert.equal(notice.length, 1);
  assert.equal((await f.status()).connected, false);
});
