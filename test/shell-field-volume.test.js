const test = require('node:test');
const assert = require('node:assert/strict');
const CommandProcesses = require('./command-processes');
const { once } = require('node:events');
const {
  ShellCommand, MAX_LINES, MAX_BYTES, LIVE_BYTES_PER_SECOND,
} = require('../src/lib/shell-command');

test('seq 1 200000 keeps only the bounded tail and bounded live bytes', async t => {
  const processes = new CommandProcesses(t);
  const command = new ShellCommand({ command: processes.command(`${processes.program('seq')} 1 200000`) });
  const live = [];
  command.on('output', event => live.push(event.text));
  command.start();
  const [result] = await once(command, 'done');
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /200000/);
  assert.ok(result.truncated);
  assert.ok(result.output.split('\n').length <= MAX_LINES + 1);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= MAX_BYTES);
  assert.ok(live.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0)
    <= LIVE_BYTES_PER_SECOND * 2, 'live stream is throttled while the process is hot');
});
