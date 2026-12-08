'use strict';

const { test, assert } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

for (const [mode, label] of [['unregistered', '鼠没登记'], ['none', '这台没家'], ['foreign', '家不是壳子']]) {
  test(`${label}：照本机起且不做额外文件同步`, async t => {
    const f = await syncFixture(t, mode, 1);
    f.local('AGENTS.md', '本机说明书');
    if (mode === 'unregistered') {
      await assert.rejects(f.target.ctx.homeBridge.requestData('GET', '/api/mouse-files/mouse-m'), { statusCode: 404 });
      assert.equal(f.dataRequests.length, 1, '同一真实失败请求先证明计数会响');
    } else {
      await f.h.call('GET', '/api/mouse-files/mouse-m');
      assert.ok(f.lists.length, '清单计数先用真实入口作正对照');
    }
    f.lists.length = 0; f.dataRequests.length = 0;
    assert.equal((await f.wake(0)).agents, '本机说明书');
    assert.ok(f.dataRequests.length <= (mode === 'unregistered' ? 1 : 0));
    assert.equal(f.lists.length, 0);
    assert.deepEqual((await f.status()).conflicts, []);
    assert.equal(f.flows.filter(value => value.showInConversation && /家连不上|两台都改过/.test(value.text)).length, 0);
  });
}

test('两边相同只记B，不取不送；家下次改了能按B取', async t => {
  const f = await syncFixture(t, 'member', 1);
  f.local('AGENTS.md', '两边相同');
  await f.set('AGENTS.md', '两边相同');
  const bridge = f.target.ctx.homeBridge, original = bridge.requestData.bind(bridge), methods = [];
  t.mock.method(bridge, 'requestData', (...args) => { methods.push([args[0], args[1]]); return original(...args); });
  assert.equal((await f.wake(0)).agents, '两边相同');
  assert.deepEqual(methods.filter(([, route]) => route.startsWith('/api/mouse-files/')), [['GET', '/api/mouse-files/mouse-m']]);
  await f.stop(0);
  assert.ok((await f.status()).lastSyncedAt);
  await f.set('AGENTS.md', '家下次改了');
  assert.equal((await f.wake(0)).agents, '家下次改了');
  assert.equal(f.read('AGENTS.md'), '家下次改了');
});
