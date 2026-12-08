const test = require('node:test');
const assert = require('node:assert/strict');
const CommandProcesses = require('./command-processes');
const { once } = require('node:events');
const { ShellCommand } = require('../src/lib/shell-command');

const waitFor = condition => CommandProcesses.waitFor(condition, process.platform === 'win32' ? 10000 : 5000);

test('sleep 30 abort removes the detached process group', async t => {
  const started = Date.now();
  const processes = new CommandProcesses(t);
  const command = new ShellCommand({ command: processes.command(`${processes.program('sleep')} 30 | ${processes.program('cat')}`) });
  command.start();
  const processGroup = command._proc.pid;
  assert.ok(await waitFor(() => processes.count('sleep', processGroup) >= 1), 'sleep child did not join the shell process group');
  const abortedAt = Date.now();
  command.abort();
  let timer;
  const [result] = await Promise.race([
    once(command, 'done'),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: 'abort did not finish collecting the process group' })), Math.max(1, Math.min(12000, 18000 - (Date.now() - started)))); }),
  ]).finally(() => clearTimeout(timer));
  assert.equal(result.cancelled, true);
  // cat holds the pipe, so an abort that misses the group only finishes when sleep exits by itself.
  assert.ok(Date.now() - abortedAt < 10_000, 'abort waited for sleep to exit by itself');
  assert.ok(await waitFor(() => processes.count('sleep', processGroup) === 0), 'aborting the shell also removes its child');
});
