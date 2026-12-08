const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const BackgroundTaskManager = require('../kit/core/background/task-manager');
const { setup } = require('./BackgroundTaskFixture');

const NOT_KNOWN = /^unknown background task \S+: task ids are known only to the window process that started them/;

async function finishedInEarlierProcess(t) {
  const { manager, directory } = setup(t);
  const done = await manager.run({ command: "printf 'earlier output'", waitSeconds: process.platform === 'win32' ? 10 : 2 });
  assert.equal(done.status, 'exited');
  await manager.shutdown();
  const later = new BackgroundTaskManager({
    ledgerPath: path.join(directory, 'tasks.json'),
    logDirectory: path.join(directory, 'logs'),
    cwd: directory,
  });
  t.after(async () => later.shutdown());
  return { id: done.id, later, logPath: path.join(directory, 'logs', `${done.id}.log`), directory };
}

test('an id from an earlier process names its log: path, size, last change and how long ago', async (t) => {
  const { id, later, logPath } = await finishedInEarlierProcess(t);
  const changed = new Date('2026-12-01T00:00:00.000Z');
  fs.utimesSync(logPath, changed, changed);
  t.mock.timers.enable({ apis: ['Date'], now: changed.getTime() + 90_000 });
  for (const call of [() => later.output(id), async () => later.input(id, 'x'), async () => later.stop(id)]) {
    await assert.rejects(call, (error) => {
      assert.match(error.message, NOT_KNOWN);
      assert.ok(error.message.includes(`Its log is ${logPath} (14 bytes, last modified 2026-12-01T00:00:00.000Z, 90s ago)`), error.message);
      return true;
    });
  }
});

test('an id with no log, or whose log went away, says the log directory has none', async (t) => {
  const { id, later, logPath } = await finishedInEarlierProcess(t);
  fs.rmSync(logPath);
  for (const missing of [id, crypto.randomUUID()]) {
    await assert.rejects(later.output(missing), (error) => {
      assert.match(error.message, NOT_KNOWN);
      assert.match(error.message, /The log directory has no log for this id\.$/);
      assert.doesNotMatch(error.message, /ENOENT|Its log is/);
      return true;
    });
  }
});

test('an unreadable log directory reads as no log, never as the system error', { skip: process.platform === 'win32' }, async (t) => {
  const { id, later, directory } = await finishedInEarlierProcess(t);
  const logs = path.join(directory, 'logs');
  fs.chmodSync(logs, 0o000);
  try {
    await assert.rejects(later.output(id), (error) => {
      assert.match(error.message, /The log directory has no log for this id\.$/);
      assert.doesNotMatch(error.message, /EACCES|EPERM|Its log is/);
      return true;
    });
  } finally {
    fs.chmodSync(logs, 0o700);
  }
});

test('a malformed id never touches the disk and names no path', async (t) => {
  const { later, directory } = await finishedInEarlierProcess(t);
  const stat = t.mock.method(fs, 'statSync');
  for (const id of ['../x', `../../${crypto.randomUUID()}`, 'old']) {
    await assert.rejects(later.output(id), (error) => {
      assert.match(error.message, NOT_KNOWN);
      assert.match(error.message, /nor that it is still running\.$/);
      assert.ok(!error.message.includes(directory), error.message);
      return true;
    });
  }
  assert.equal(stat.mock.callCount(), 0);
});
