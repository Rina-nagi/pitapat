'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { fixture, until } = require('./acp-workspace-hooks-live-fixture.cjs');

for (const ending of ['abort', 'stop', 'exit']) test(`AgentManager真入口：跑输入脚本时${ending}收真孙子，递话遵守中断边界`, async t => {
  const f = await fixture(t, ['UserPromptSubmit', 'PreToolUse']);
  const written = [];
  const first = f.send('wait', { onPromptWritten: (...args) => written.push(args) });
  const pid = await until(() => {
    try { return JSON.parse(fs.readFileSync(f.descendantFile, 'utf8')).pid; }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
  }, 'ignoring descendant ready');
  const input = f.inputs().find(row => row.event.prompt === 'wait');
  assert.deepEqual(written, []);
  assert.equal(f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt').length, 0);
  assert.equal(f.runtime.runner.toolExecutionMayPrecedeSignal, false);
  if (ending === 'abort') assert.equal(f.runtime.abort().ok, true);
  else if (ending === 'stop') f.runtime.stop();
  else {
    const closed = once(f.runtime.proc, 'close');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    f.runtime.proc.kill('SIGKILL'); f.configure({ releaseInput: true });
    await closed;
    t.mock.timers.tick(2000);
    t.mock.timers.reset();
  }
  await until(() => { try { process.kill(pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } }, 'input hook descendant gone');
  const marker = Number(fs.readFileSync(f.cancellationFile(), 'utf8'));
  assert.ok(Number.isSafeInteger(input.at) && input.at > 0);
  assert.ok(Number.isSafeInteger(marker) && marker >= input.at);
  if (ending === 'exit') {
    assert.equal((await first).text, input.event.prompt);
    assert.equal(written.length, 1, 'only the replacement process acknowledges the original prompt');
    assert.equal(f.inputs().filter(row => row.event.prompt === input.event.prompt).length, 2);
  } else {
    if (ending === 'abort') assert.equal((await first).interrupted, true);
    else await assert.rejects(first);
    assert.deepEqual(written, []);
    assert.equal(f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt').length, 0);
  }
  await f.send('next');
  const prompts = f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt');
  assert.deepEqual(prompts.map(row => row.value.params.prompt[0].text),
    ending === 'exit' ? [input.event.prompt, 'next'] : ['next']);
});
