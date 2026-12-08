const test = require('node:test');
const assert = require('node:assert');
const { setup, waitFor } = require('./BackgroundTaskFixture');
const WindowsCommandTrace = require('./WindowsCommandTrace');

test('concurrency caps release ended tasks and preserve each terminal event', async (t) => {
  const trace = new WindowsCommandTrace('background-tasks-limits');
  const point = trace.point.bind(trace);
  point('setup:start');
  const changes = [];
  const { manager } = setup(t, { onTask: (type, task) => changes.push([type, task.id]) });
  trace.manager(manager);
  point('setup:done');
  const tasks = await Promise.all(Array.from({ length: 4 }, async (_, index) => {
    point(`initial-run-${index + 1}:start`);
    const task = await manager.run({ command: 'sleep 30', waitSeconds: 0 });
    point(`initial-run-${index + 1}:returned`, { id: task.id });
    return task;
  }));
  point('fifth-run:reject-check');
  await assert.rejects(
    manager.run({ command: 'sleep 30', waitSeconds: 0 }),
    /background task limit \(4\) reached/,
  );
  point('fifth-run:rejected');
  for (const [index, task] of tasks.entries()) {
    point(`initial-stop-${index + 1}:start`);
    manager.stop(task.id);
    point(`initial-stop-${index + 1}:returned`);
  }
  point('initial-ended:wait');
  try {
    await waitFor(() => tasks.every(task => manager.tasks.get(task.id).endedAt));
  } finally {
    point('initial-ended:final-state', { tasks: tasks.map(({ id }) => {
      const task = manager.tasks.get(id);
      return { id, pid: task.pid, endedAt: task.endedAt, status: task.status,
        exitCode: task.child.exitCode, signal: task.child.signalCode,
        hasStopPromise: Boolean(task.stopPromise) };
    }) });
  }
  point('initial-ended:done');
  assert.equal(manager.activeCount(), 0);
  assert.deepEqual(manager.ledger.read(), []);
  point('initial-empty:checked');

  point('replacement-run:start');
  const replacement = await manager.run({ command: 'sleep 30', waitSeconds: 0 });
  point('replacement-run:returned');
  point('replacement-stop:start');
  manager.stop(replacement.id);
  point('replacement-stop:returned');
  point('replacement-ended:wait');
  await waitFor(() => manager.tasks.get(replacement.id).endedAt);
  point('replacement-ended:done');
  assert.equal(manager.activeCount(), 0);
  assert.deepEqual(manager.ledger.read(), []);
  point('events:wait-150ms');
  await new Promise(resolve => setTimeout(resolve, 150));
  point('events:check');
  const ids = [...tasks.map(task => task.id), replacement.id];
  assert.equal(new Set(ids).size, 5);
  assert.deepEqual([...new Set(changes.map(([, id]) => id))].sort(), [...ids].sort());
  for (const id of ids) {
    const events = changes.filter(([, eventId]) => eventId === id);
    assert.deepEqual(events, [['started', id], ['finished', id]]);
  }
  point('events:checked');
});
