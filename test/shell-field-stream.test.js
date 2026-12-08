const test = require('node:test');
const assert = require('node:assert/strict');
const CommandProcesses = require('./command-processes');
const { once } = require('node:events');
const {
  ShellCommand, MAX_LINES, MAX_BYTES, LIVE_BYTES_PER_SECOND,
} = require('../src/lib/shell-command');

test('yes for five seconds stays bounded, throttled, and cancellable', async t => {
  const processes = new CommandProcesses(t);
  const rssBefore = process.memoryUsage().rss;
  const command = new ShellCommand({ command: processes.command(processes.program('yes')) });
  let liveBytes = 0;
  command.on('output', event => { liveBytes += Buffer.byteLength(event.text, 'utf8'); });
  command.start();
  await new Promise(resolve => setTimeout(resolve, 5_000));
  command.abort();
  const [result] = await once(command, 'done');
  const rssAfter = process.memoryUsage().rss;
  assert.equal(result.cancelled, true);
  assert.ok(liveBytes <= LIVE_BYTES_PER_SECOND * 6, `live bytes ${liveBytes}`);
  assert.ok(result.output.split('\n').length <= MAX_LINES + 1);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= MAX_BYTES);
  assert.ok(rssAfter - rssBefore < 64 * 1024 * 1024, `RSS grew ${rssAfter - rssBefore}`);
});
