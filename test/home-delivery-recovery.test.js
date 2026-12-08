const test = require('node:test');
const assert = require('node:assert/strict');
const recoverHomeDelivery = require('../src/lib/home-delivery-recovery');

const item = {
  id: 'pending-1',
  kind: 'group',
  windowId: 'side',
  target: 'mouse-side',
  queuedAt: '2026-10-27T12:00:00.000Z',
  diverting: true,
  sender: 'human',
  content: 'hello',
  room: 'group-dev',
};

const flush = () => new Promise(resolve => setImmediate(resolve));

test('legacy-row recovery owns failMessage rejection and keeps the original enqueue port', async () => {
  const logs = [];
  let failure;
  const enqueue = () => {};
  const recovered = recoverHomeDelivery({
    item,
    sideRouter: { failMessage(message, detail) {
      failure = { message, detail };
      return Promise.reject(new Error('write failed'));
    } },
    manager: { get: () => ({ workspace: 'seat' }) },
    divertTarget(record, itemId, windowId) {
      // 重起后捡回来的那一条要带上「从盘上捡的」和当初排队的时刻，分窗那边靠它记送达那行。
      assert.deepEqual(record, { kind: 'group', message: {
        sender: 'human', content: 'hello', room: 'group-dev',
      }, recovered: true, recoveredAt: '2026-10-27T12:00:00.000Z' });
      assert.equal(itemId, 'pending-1');
      assert.equal(windowId, 'side');
      return enqueue;
    },
    say: (...args) => logs.push(args),
  });
  assert.equal(recovered, true);
  assert.equal(failure.message.enqueue, enqueue);
  assert.equal(failure.message.homeDelivery, true);
  assert.equal(failure.detail.error.code, 'legacy_recipient_role');
  await flush();
  assert.equal(logs[0][0], 'warn');
  assert.match(logs[0][1], /分窗恢复失败处理异常/);
});

test('tagged rows return through their recorded side-dispatch method', () => {
  let routed;
  const tagged = { ...item, divertMethod: 'divertMouse' };
  const recovered = recoverHomeDelivery({
    item: tagged,
    sideRouter: { divertMouse(record, windowId, makeEnqueue) {
      routed = { record, windowId, enqueue: makeEnqueue() };
      return true;
    } },
    manager: { get: () => ({ workspace: 'seat' }) },
    divertTarget: () => 'enqueue-port',
    say: () => {},
  });
  assert.equal(recovered, true);
  assert.equal(routed.windowId, 'side');
  assert.equal(routed.enqueue, 'enqueue-port');
});
