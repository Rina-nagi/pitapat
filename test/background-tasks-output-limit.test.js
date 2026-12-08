const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./BackgroundTaskFixture');
const WindowsCommandTrace = require('./WindowsCommandTrace');
const CommandProcesses = require('./command-processes');

test('log caps release the ended task without losing its terminal reason', async (t) => {
  const trace = new WindowsCommandTrace('background-tasks-output-limit');
  const point = trace.point.bind(trace);
  point('setup:start');
  const changes = [];
  const { manager } = setup(t, { onTask: (type, task) => changes.push([type, task.id]) });
  trace.manager(manager);
  point('setup:done');
  const bytes = 11 * 1024 * 1024;
  const command = CommandProcesses.node(`process.stdout.write('x'.repeat(${bytes}))`, []);
  point('capped-run:start');
  const capped = await manager.run({ command, waitSeconds: process.platform === 'win32' ? 10 : 5 });
  point('capped-run:returned', { id: capped.id, status: capped.status, endedAt: capped.endedAt });
  assert.equal(capped.status, 'output_limit');
  assert.equal(capped.outputBytes, 10 * 1024 * 1024);
  assert.equal(capped.truncated, true);
  assert.match(capped.output, /output clipped; full log:/);
  assert.ok(capped.endedAt);
  assert.equal(manager.activeCount(), 0);
  assert.deepEqual(manager.ledger.read(), []);
  point('capped-result:checked');
  point('events:wait-150ms');
  await new Promise(resolve => setTimeout(resolve, 150));
  point('events:check');
  const ids = [capped.id];
  assert.equal(new Set(ids).size, 1);
  assert.deepEqual([...new Set(changes.map(([, id]) => id))].sort(), [...ids].sort());
  for (const id of ids) {
    const events = changes.filter(([, eventId]) => eventId === id);
    assert.deepEqual(events, [['started', id], ['finished', id], ['observed', id]]);
  }
  point('events:checked');
});
