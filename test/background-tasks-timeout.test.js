const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./BackgroundTaskFixture');

test('a timed out task releases its slot, ledger, and host lifecycle hold', async (t) => {
  const changes = [];
  const { manager } = setup(t, { onTask: (type, task) => changes.push([type, task.id]) });
  const timed = await manager.run({ command: 'sleep 30', timeoutSeconds: 0.02, waitSeconds: process.platform === 'win32' ? 10 : 1 });
  assert.equal(timed.status, 'timed_out');
  assert.ok(timed.endedAt);
  assert.equal(manager.activeCount(), 0);
  assert.deepEqual(manager.ledger.read(), []);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(changes, [['started', timed.id], ['finished', timed.id], ['observed', timed.id]]);

  const replacement = await manager.run({ command: "printf 'next'", waitSeconds: process.platform === 'win32' ? 10 : 1 });
  assert.equal(replacement.status, 'exited');
  assert.equal(replacement.output, 'next');
});
