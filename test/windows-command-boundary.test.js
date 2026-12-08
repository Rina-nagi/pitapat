const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { ShellCommand } = require('../src/lib/shell-command');
const BackgroundTaskManager = require('../kit/core/background/task-manager');
const WindowsCommand = require('../kit/core/background/WindowsCommand');

function fixture(t, spawnProcess) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'command-boundary-'));
  const manager = new BackgroundTaskManager({ cwd: directory, ledgerPath: path.join(directory, 'tasks.json'), logDirectory: path.join(directory, 'logs'), spawnProcess });
  t.after(async () => {
    await manager.shutdown();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, manager };
}

function sizedCommand(size, character) {
  const prefix = "printf '%s' '";
  const suffix = "'";
  const output = character.repeat(size - prefix.length - suffix.length);
  const command = prefix + output + suffix;
  assert.equal(command.length, size);
  return { command, output };
}

async function runBoth(directory, manager, input) {
  const shell = new ShellCommand({ command: input.command, cwd: directory });
  const done = once(shell, 'done');
  shell.start();
  const [result] = await done;
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(result.output, input.output);
  const task = await manager.run({ command: input.command, waitSeconds: 10 });
  assert.equal(task.status, 'exited');
  assert.equal(task.exitCode, 0, task.error);
  assert.equal(task.output, input.output);
  assert.deepEqual(manager.ledger.read(), []);
}

test('Windows both real shell entries run complete maximum-length ASCII and Chinese commands', { skip: process.platform !== 'win32' && 'native Windows boundary' }, async t => {
  const { directory, manager } = fixture(t);
  await runBoth(directory, manager, sizedCommand(WindowsCommand.maxLength, 'x'));
  await runBoth(directory, manager, sizedCommand(WindowsCommand.maxLength, '中'));
});

test('Windows both shell entries reject one unit over the limit before spawning or leaving a ledger task', { skip: process.platform !== 'win32' && 'native Windows boundary' }, async t => {
  let spawned = 0;
  const spawn = () => { spawned += 1; throw new Error('oversized command must not spawn'); };
  const { directory, manager } = fixture(t, spawn);
  const command = sizedCommand(WindowsCommand.maxLength + 1, 'x').command;
  const shell = new ShellCommand({ command, cwd: directory, spawn });
  const done = once(shell, 'done');
  shell.start();
  const [result] = await done;
  assert.equal(result.error, `Windows 上一条命令最长 ${WindowsCommand.maxLength} 个字符，长的写进脚本文件再跑`);
  assert.equal(result.exitCode, null);
  assert.equal(result.cancelled, false);
  await assert.rejects(manager.run({ command, waitSeconds: 0 }), error => error.message === result.error);
  assert.equal(spawned, 0);
  assert.equal(fs.existsSync(manager.logDirectory), false);
  assert.deepEqual(manager.list(), []);
  assert.deepEqual(manager.ledger.read(), []);
});

test('POSIX both real shell entries remain unrestricted beyond the Windows command limit', { skip: process.platform === 'win32' && 'POSIX has no Windows command limit' }, async t => {
  const { directory, manager } = fixture(t);
  await runBoth(directory, manager, sizedCommand(9000, 'x'));
});
