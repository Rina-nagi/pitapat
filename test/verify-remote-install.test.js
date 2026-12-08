const test = require('node:test');
const assert = require('node:assert/strict');
const verifyRemoteInstall = require('../desktop/main/verifyRemoteInstall');

for (const [name, state, version, pid, ok] of [
  ['三项都对', 'ready', '2.0.0', true, true],
  ['不是 ready', 'backend_down', '2.0.0', true, false],
  ['健康页还是旧版', 'ready', '1.9.9', true, false],
  ['两处 PID 不同或读不到', 'ready', '2.0.0', false, false],
]) {
  test(`启动核对：${name}`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
    let retries = 0, reads = 0;
    const signal = new AbortController().signal;
    const target = { async pidMatches() { reads++; return pid; } };
    const connection = { async retry() { retries++; }, device: () => ({ state, version }) };
    assert.equal(await verifyRemoteInstall(target, connection, '2.0.0', signal, ok ? 1000 : 30), ok);
    assert.ok(retries >= 1);
    assert.equal(reads, state === 'ready' && version === '2.0.0' ? retries : 0);
  });
}

test('连接 retry 卡着时能取消，不再读 PID', async () => {
  const controller = new AbortController();
  const target = { pidMatches() { assert.fail('不读 PID'); } };
  const connection = { retry: () => new Promise(() => {}) };
  const checking = verifyRemoteInstall(target, connection, '2.0.0', controller.signal);
  controller.abort(new Error('device disabled'));
  await assert.rejects(checking, /device disabled/);
});
