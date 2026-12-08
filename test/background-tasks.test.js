const test = require('node:test');
const assert = require('node:assert');
const { setup, waitFor } = require('./BackgroundTaskFixture');
const CommandProcesses = require('./command-processes');

test('short runs return normally and report their ending as already read', async (t) => {
  const changes = [];
  const { manager } = setup(t, {
    onTask: (type, task) => changes.push([type, task.id]),
  });
  const result = await manager.run({ command: "printf 'short output'", waitSeconds: process.platform === 'win32' ? 10 : 2 });
  assert.equal(result.status, 'exited');
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'short output');
  assert.deepEqual([result.startOffset, result.nextOffset], [0, 12]);
  assert.deepEqual(changes, [['started', result.id], ['finished', result.id], ['observed', result.id]]);
});

test('incremental output, piped input, and reading the ending back use one task cursor', async (t) => {
  const observed = [];
  const { manager } = setup(t, { onTask: (type, task) => { if (type === 'observed') observed.push(task.id); } });
  const command = CommandProcesses.node("console.log('ready');process.stdin.setEncoding('utf8');let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>console.log('echo:'+s))", []);
  const started = await manager.run({ command, waitSeconds: 0, label: 'input' });
  const first = await manager.output(started.id, process.platform === 'win32' ? 10 : 2);
  assert.equal(first.startOffset, 0);
  assert.match(first.output, /ready/);
  manager.input(started.id, 'hello', true);
  const chunks = [];
  let nextOffset = first.nextOffset;
  let second;
  do {
    second = await manager.output(started.id, 2);
    assert.equal(second.startOffset, nextOffset);
    nextOffset = second.nextOffset;
    chunks.push(second.output);
  } while (second.status === 'running');
  assert.match(chunks.join(''), /echo:hello/);
  assert.equal(second.exitCode, 0);
  assert.deepEqual(observed, [started.id], 'reading an ended task back reports it as read once');

  const notifying = await manager.run({ command: "sleep 0.1; printf 'finished'", waitSeconds: 0 });
  await waitFor(() => manager.tasks.get(notifying.id).endedAt);
  assert.deepEqual(observed, [started.id], 'a task ending on its own is not read yet');
  manager.list();
  assert.deepEqual(observed, [started.id, notifying.id]);
  manager.list();
  assert.deepEqual(observed, [started.id, notifying.id], 'listing again does not report it twice');
});
