const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const CommandProcesses = require('./command-processes');
const WindowsCommandTrace = require('./WindowsCommandTrace');
const { toShellPath } = require('./agent-shell');
const { shellQuote } = require('./shell-quote');
const fs = require('node:fs');
const path = require('node:path');
const { ShellCommand, MAX_LINES, MAX_BYTES, TRUNCATION_MARKER, tailOutput, formatResult } = require('../src/lib/shell-command');

const waitFor = condition => CommandProcesses.waitFor(condition, process.platform === 'win32' ? 10000 : 3000);

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(index + 1);
      if (index + 1 >= value.length || next < 0xDC00 || next > 0xDFFF) return true;
    }
    if (code >= 0xDC00 && code <= 0xDFFF) {
      const previous = value.charCodeAt(index - 1);
      if (index === 0 || previous < 0xD800 || previous > 0xDBFF) return true;
    }
  }
  return false;
}

test('shell command merges output, preserves the workspace, and formats completion', async () => {
  const command = new ShellCommand({ command: 'printf out; printf err >&2; pwd', cwd: process.cwd() });
  const done = once(command, 'done');
  command.start();
  const [result] = await done;
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /out/);
  assert.match(result.output, /err/);
  assert.match(result.output, new RegExp(toShellPath(process.cwd()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(result.cancelled, false);
  assert.equal(result.formatted, formatResult(command.command, result.output, 0, false));
});

test('tail output bounds both line and byte retention and marks truncation', () => {
  const lines = Array.from({ length: MAX_LINES + 10 }, (_, index) => `${index}-${'x'.repeat(80)}`).join('\n');
  const result = tailOutput(lines);
  assert.equal(result.truncated, true);
  assert.match(result.text, new RegExp(`${TRUNCATION_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  assert.ok(Buffer.byteLength(result.text, 'utf8') <= MAX_BYTES);
  assert.ok(result.text.includes(`${MAX_LINES + 9}-`));
});

test('persistent tail truncation never splits an astral character before its marker', () => {
  const result = tailOutput(`${'p'.repeat(100)}😀${'x'.repeat(51154)}`);
  assert.equal(result.truncated, true);
  assert.equal(hasUnpairedSurrogate(result.text), false);
  assert.ok(result.text.endsWith(TRUNCATION_MARKER));
  assert.ok(Buffer.byteLength(result.text, 'utf8') <= MAX_BYTES);
});

test('aborting a command reports cancellation and never reports a second completion', async () => {
  const command = new ShellCommand({ command: 'sleep 10' });
  const completions = [];
  command.on('done', result => completions.push(result));
  command.start();
  assert.equal(command.abort(), true);
  await once(command, 'done');
  assert.equal(completions.length, 1);
  assert.equal(completions[0].cancelled, true);
  assert.equal(completions[0].exitCode, null);
  assert.match(completions[0].formatted, /command cancelled/);
});

test('abort keeps killing the process group after the shell closes first', async (t) => {
  const started = Date.now();
  const processes = new CommandProcesses(t);
  const trace = new WindowsCommandTrace('shell-command-abort-after-exit');
  const stderrFile = path.join(processes.directory, 'ignoring-child.stderr');
  const markerPath = path.join(processes.directory, 'ready');
  const readyScript = [
    'const fs=require("node:fs");',
    'process.on("SIGTERM",()=>{});',
    `fs.writeFileSync(${JSON.stringify(process.platform === 'win32' ? markerPath.replaceAll('\\', '/') : markerPath)},"ready");`,
    'setTimeout(()=>{},30000);',
  ].join('');
  const launch = process.platform === 'win32' ? CommandProcesses.node(readyScript, []) : `node -e ${shellQuote(readyScript)}`;
  const redirect = process.platform === 'win32'
    ? `>/dev/null 2>${shellQuote(toShellPath(stderrFile))}` : '>/dev/null 2>&1';
  const command = new ShellCommand({ command: `${launch} ${redirect} & wait` });
  trace.shell(command);
  const done = once(command, 'done');
  command.start();
  const processGroup = command._proc.pid;
  trace.identity(command._group.identity, processGroup);
  trace.point('ready:wait', { pid: processGroup });
  try {
    await waitFor(() => fs.existsSync(markerPath));
    assert.ok(fs.existsSync(markerPath), 'ignoring child did not start');
    trace.point('ready:found', { pid: processGroup });
    assert.equal(command.abort(), true);
    let timer;
    const [result] = await Promise.race([
      done,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: 'abort did not finish collecting the process group' })), Math.max(1, Math.min(12000, 18000 - (Date.now() - started)))); }),
    ]).finally(() => clearTimeout(timer));
    assert.equal(result.cancelled, true);
    await waitFor(() => processes.count('node', processGroup) === 0).catch(error => {
      if (error.message !== 'command fixture did not reach the expected state') throw error;
      assert.fail('ignoring child survived group cleanup');
    });
    assert.equal(processes.count('node', processGroup), 0, 'ignoring child survived group cleanup');
  } finally {
    if (trace.enabled) trace.point('fixture:final', { pid: processGroup,
      readyExists: fs.existsSync(markerPath),
      stderr: fs.existsSync(stderrFile) ? fs.readFileSync(stderrFile).subarray(0, 4096).toString('utf8') : null });
  }
});

test('a non-zero command keeps stderr, exit code, and formatted status', async () => {
  const command = new ShellCommand({ command: 'printf failed >&2; exit 7' });
  const done = once(command, 'done');
  command.start();
  const [result] = await done;
  assert.equal(result.exitCode, 7);
  assert.equal(result.cancelled, false);
  assert.match(result.output, /failed/);
  assert.match(result.formatted, /Command exited with code 7/);
});

test('live output counts timestamped bytes and skip markers against the one-second budget', () => {
  let now = 0;
  const command = new ShellCommand({ command: 'yes', now: () => now });
  const events = [];
  command.on('output', event => events.push(event.text));
  let inputBytes = 0;
  for (let index = 0; index < 10; index += 1) {
    const batch = 'x'.repeat(16 * 1024);
    inputBytes += Buffer.byteLength(batch, 'utf8');
    command._append(batch);
    if (command._liveTimer) {
      clearTimeout(command._liveTimer);
      command._liveTimer = null;
    }
    command._flushLive();
    now += 100;
  }
  const firstWindowBytes = events.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0);
  assert.equal(inputBytes, 163840);
  assert.ok(firstWindowBytes <= 64 * 1024, `first window sent ${firstWindowBytes} bytes`);
  command._append('tail');
  if (command._liveTimer) {
    clearTimeout(command._liveTimer);
    command._liveTimer = null;
  }
  command._flushLive();
  assert.ok(events.some(text => text.includes('[intermediate output skipped]')));
});

test('live byte batches never split an astral character', () => {
  let now = 0;
  const command = new ShellCommand({ command: 'probe', now: () => now });
  const events = [];
  command.on('output', event => events.push(event.text));
  command._append(`${'x'.repeat(16381)}😀tail`);
  if (command._liveTimer) {
    clearTimeout(command._liveTimer);
    command._liveTimer = null;
  }
  command._flushLive();
  now += 100;
  command._flushLive();
  assert.ok(events.some(text => text.includes('😀')));
  assert.equal(events.some(hasUnpairedSurrogate), false);
});

test('incremental UTF-8 decoding preserves characters split across output chunks', async () => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const proc = new EventEmitter();
  proc.pid = 999991;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => proc.emit('close', null, 'SIGTERM');
  const command = new ShellCommand({ command: 'printf 中', spawn: () => proc });
  const done = new Promise(resolve => command.once('done', resolve));
  command.start();
  const bytes = Buffer.from('中');
  proc.stdout.write(bytes.subarray(0, 1));
  proc.stdout.write(bytes.subarray(1));
  proc.stdout.end();
  proc.stderr.end();
  proc.emit('close', 0);
  const result = await done;
  assert.equal(result.output, '中');
});

test('spawn failure is visible in the formatted result for history and delivery', async () => {
  const command = new ShellCommand({
    command: 'printf never-runs',
    spawn: () => { throw new Error('synthetic spawn failure'); },
  });
  const done = new Promise(resolve => command.once('done', resolve));
  command.start();
  const result = await done;
  assert.equal(result.output, '');
  assert.equal(result.error, 'synthetic spawn failure');
  assert.match(result.formatted, /Command failed to start: synthetic spawn failure/);
});

test('an asynchronous spawn error is visible in the formatted result', async () => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const proc = new EventEmitter();
  proc.pid = 999992;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => {};
  const command = new ShellCommand({ command: 'printf never-runs', spawn: () => proc });
  const done = new Promise(resolve => command.once('done', resolve));
  command.start();
  proc.emit('error', new Error('synthetic async spawn failure'));
  const result = await done;
  assert.equal(result.output, '');
  assert.equal(result.exitCode, null);
  assert.equal(result.cancelled, false);
  assert.equal(result.error, 'synthetic async spawn failure');
  assert.match(result.formatted, /Command failed to start: synthetic async spawn failure/);
  proc.stdout.end();
  proc.stderr.end();
});
