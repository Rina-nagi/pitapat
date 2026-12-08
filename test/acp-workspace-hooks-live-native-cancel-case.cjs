'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { normalCommandTimeoutMs } = require('./windows-fake-command');
const { fixture, until, gone, rows } = require('./acp-workspace-hooks-live-fixture.cjs');

async function nativeCancellation(t, ending) {
  const f = await fixture(t, ['UserPromptSubmit', 'PreToolUse'],
    { hookTool: { name: 'shell', input: { command: 'bad' } } });
  await f.send('known failure');
  const before = f.journal();
  assert.equal(before.length, 1); assert.equal(before[0].kind, 'failure');
  f.configure({ hookTool: { name: 'shell', input: { command: 'wait' } } });
  const turn = f.send('native hook waiting');
  const group = await until(() => rows(f.descendantFile)?.[0], 'native hook descendant ready');
  assert.equal(gone(group.parent), false); assert.equal(gone(group.pid), false);
  assert.equal(f.runtime.runner.toolExecutionMayPrecedeSignal, true);
  if (ending === 'abort') assert.equal(f.runtime.abort().ok, true);
  else if (ending === 'stop') f.runtime.stop();
  else f.runtime.proc.kill('SIGKILL');
  await until(() => gone(group.parent) && gone(group.pid), 'native script group gone', normalCommandTimeoutMs(1000));
  if (ending === 'abort') assert.equal((await turn).interrupted, true);
  else await assert.rejects(turn);
  assert.deepEqual(f.journal(), before);
  const marker = Number(fs.readFileSync(f.cancellationFile(), 'utf8'));
  assert.equal(Number.isSafeInteger(marker) && marker > 0, true);
  f.configure({ hookTool: { name: 'shell', input: { command: 'allowed-shell' } } });
  assert.equal((await f.send('new bridge after cancellation')).text, 'fixture tool completed');
  assert.deepEqual(f.journal(), before);
}

module.exports = nativeCancellation;
