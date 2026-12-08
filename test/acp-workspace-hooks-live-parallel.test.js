'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const stopProcessGroup = require('../kit/core/background/process-group');
const { normalCommandTimeoutMs } = require('./windows-fake-command');
const { fixture, until, gone, rows, access } = require('./acp-workspace-hooks-live-fixture.cjs');

for (const ending of ['abort', 'stop']) test(`AgentManager真入口：后台输入与原生agentSpawn同时跑，${ending}两组都收且写本次记号`, async t => {
  let bridge, native;
  t.after(async () => {
    if (native?.pgid && (!gone(native.pid) || !gone(native.parent))) await stopProcessGroup(native.pgid, 0);
    if (bridge && bridge.exitCode === null && bridge.signalCode === null) {
      const closed = once(bridge, 'close');
      if (process.platform === 'win32') bridge.kill();
      else await stopProcessGroup(bridge.pid, 0);
      await closed;
    }
  });
  const f = await fixture(t, ['SessionStart', 'UserPromptSubmit']);
  await f.send('bad');
  const before = f.journal();
  assert.equal(before.length, 1);
  assert.equal(before[0].kind, 'failure');
  const config = JSON.parse(fs.readFileSync(f.runtime.runner.agent.file, 'utf8'));
  f.configure({ waitSessionStart: true });
  const windows = process.platform === 'win32';
  bridge = spawn(windows ? 'powershell' : '/bin/sh', [windows ? '-Command' : '-c', config.hooks.agentSpawn[0].command], {
    cwd: f.work, detached: !windows, windowsHide: true, env: { ...process.env, ...access }, stdio: 'pipe',
  });
  bridge.stdin.end(JSON.stringify({ hook_event_name: 'agentSpawn', session_id: f.runtime.runner.currentSessionId, cwd: f.work }));
  native = await until(() => rows(f.descendantFile)?.[0], 'parallel native agentSpawn descendant ready');
  const first = f.send('wait');
  const backend = await until(() => {
    const row = rows(f.descendantFile)?.[0];
    return row && row.pid !== native.pid ? row : null;
  }, 'parallel backend input descendant ready');
  for (const group of [native, backend]) {
    assert.equal(gone(group.parent), false);
    assert.equal(gone(group.pid), false);
  }
  const startedAt = f.inputs().find(row => row.event.prompt === 'wait').at;
  const prior = f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt').length;
  if (ending === 'abort') assert.equal(f.runtime.abort().ok, true);
  else f.runtime.stop();
  await until(() => [native, backend].every(group => gone(group.parent) && gone(group.pid)), 'both parallel hook groups gone', normalCommandTimeoutMs(1000));
  if (ending === 'abort') assert.equal((await first).interrupted, true);
  else await assert.rejects(first);
  const marker = Number(fs.readFileSync(f.cancellationFile(), 'utf8'));
  assert.ok(Number.isSafeInteger(marker) && marker >= startedAt);
  assert.equal(f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt').length, prior);
  assert.deepEqual(f.journal(), before);
  f.configure({});
  assert.equal((await f.send('next')).text, 'next');
  assert.deepEqual(f.journal(), before);
});
