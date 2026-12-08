'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const perms = require('./permission-fixture');
const { fixture, until } = require('./acp-workspace-hooks-live-fixture.cjs');

test('AgentManager真入口：PreToolUse等三秒时假Kiro和后台仍能处理别的请求', async t => {
  const f = await fixture(t, ['PreToolUse'], { hookTool: { name: 'shell', input: { command: 'slow' } } });
  const turn = f.send('slow turn');
  await until(() => fs.existsSync(f.slowStarted), 'slow pre-tool hook started');
  assert.equal(fs.existsSync(f.slowEnded), false);
  f.runtime.runner.send({ jsonrpc: '2.0', id: 'parallel-ping', method: 'fixture/ping' });
  await until(() => f.wire().find(row => row.direction === 'out' && row.value.id === 'parallel-ping'), 'Kiro ping while hook waits');
  assert.equal(f.manager.status(['window']).window.state, 'busy');
  assert.equal(fs.existsSync(f.slowEnded), false);
  await turn;
  const pre = f.wire().find(row => row.kind === 'hook' && row.name === 'preToolUse');
  assert.equal(Boolean(pre.result.timedOut), false, '假Kiro到点不等，没有等HookHost结束');
  assert.equal(fs.existsSync(f.slowEnded), true);
});

test('AgentManager真入口：旧信箱清不掉且写不进时仍不得把旧补话送入模型', async t => {
  let directory;
  t.after(() => { if (directory) perms.allow(directory, 0o700); });
  const f = await fixture(t, ['UserPromptSubmit']);
  await f.send('bad');
  const before = f.journal();
  assert.equal(before.length, 1);
  assert.equal(before[0].kind, 'failure');
  await f.send('context');
  assert.equal(f.wire().filter(row => row.kind === 'model-input').at(-1).context, 'prompt-context');
  fs.writeFileSync(f.contextFile(), 'readable old context must not reach the next message');
  directory = path.dirname(f.contextFile());
  perms.restrict(directory, 0o500);
  assert.equal((await f.send('plain')).text, 'plain');
  assert.equal(f.wire().filter(row => row.kind === 'model-input').at(-1).context, '');
  assert.equal(fs.readFileSync(f.contextFile(), 'utf8'), 'readable old context must not reach the next message');
  assert.deepEqual(f.journal(), before);
  assert.equal(f.flows.filter(flow => flow.text?.startsWith('钩子坏了：')).length, 1);
});

for (const block of [false, true]) test(`AgentManager真入口：后台补话单独写失败按两条中的onFailure放拦且不带旧话：${block}`, async t => {
  const f = await fixture(t, ['UserPromptSubmit'], {}, work => {
    const file = path.join(work, '.agents', 'hooks.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.hooks.UserPromptSubmit[0].hooks.push({ ...manifest.hooks.UserPromptSubmit[0].hooks[0],
      ...(block && { onFailure: 'block' }) });
    fs.writeFileSync(file, JSON.stringify(manifest));
  });
  await f.send('context');
  assert.match(f.wire().filter(row => row.kind === 'model-input').at(-1).context, /prompt-context/);
  const context = f.contextFile();
  fs.writeFileSync(context, 'previous failed send context must not reach this message');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === context) throw Object.assign(new Error('fixture context disk full'), { code: 'ENOSPC' });
    return rename(source, destination);
  });
  const prompts = () => f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt').length;
  const prior = prompts();
  if (block) {
    await assert.rejects(f.send('plain'), /工作区 Hook 拦下了这条消息：钩子坏了：fixture context disk full/);
    assert.equal(prompts(), prior);
  } else {
    assert.equal((await f.send('plain')).text, 'plain');
    assert.equal(prompts(), prior + 1);
    assert.equal(f.wire().filter(row => row.kind === 'model-input').at(-1).context, '');
  }
  assert.equal(f.inputs().filter(row => row.event.prompt === 'plain').length, 2);
  assert.equal(f.journal().length, 0);
  assert.equal(f.flows.filter(flow => flow.text === '钩子坏了：fixture context disk full').length, 1);
});
