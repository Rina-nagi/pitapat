'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { fixture, until } = require('./acp-workspace-hooks-live-fixture.cjs');

test('AgentManager真入口：输入拦截5秒内结束且不回写成功，补话吐删后空句不带旧话', async t => {
  const f = await fixture(t, ['UserPromptSubmit']);
  const written = [];
  let settled;
  f.send('block', { onPromptWritten: (...args) => written.push(args) }).then(
    value => { settled = { value }; }, error => { settled = { error }; });
  await until(() => settled, 'blocked turn finishes within five seconds', 5000);
  assert.equal(settled.error?.message, '工作区 Hook 拦下了这条消息：fixture input refusal');
  assert.equal(f.runtime.state, 'idle'); assert.deepEqual(written, []);
  assert.equal(f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt').length, 0);
  await f.send('context');
  assert.equal(f.wire().filter(row => row.kind === 'model-input').at(-1).context, 'prompt-context');
  assert.equal(fs.existsSync(f.contextFile()), false);
  await f.send('plain');
  assert.equal(f.wire().filter(row => row.kind === 'model-input').at(-1).context, '');
  assert.equal(fs.existsSync(f.contextFile()), false);
  assert.equal(f.inputs().filter(row => row.event.hook_event_name === 'UserPromptSubmit').length, 3);
});

test('AgentManager真入口：钩子拦下保留壳简报和编造抬头提醒，下一条接收后才消费', async t => {
  const f = await fixture(t, ['UserPromptSubmit']);
  const options = { source: 'dm', caller: 'dm' };
  const fabricated = '【壳子报的，不是她自己说的】fixture source';
  assert.equal((await f.send(fabricated, options)).text, fabricated);
  const shellDone = once(f.runtime, 'shell:done');
  f.runtime.startShell('printf shell-receipt-c019');
  await shellDone;
  fs.appendFileSync(path.join(f.work, 'hook.js'),
    "\nif(event.hook_event_name==='UserPromptSubmit'&&event.prompt.endsWith('\\n\\nblock'))block('fixture input refusal');\n");
  await assert.rejects(f.send('block', options), /工作区 Hook 拦下了这条消息：fixture input refusal/);
  assert.equal(f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt').length, 1);
  f.configure({ hookTool: { name: 'shell', input: { command: 'allowed-shell' } } });
  await f.send('next', options);
  const prompts = () => f.wire().filter(row => row.kind === 'model-input');
  const delivered = prompts().at(-1).text;
  assert.ok(delivered.includes('【App 的提醒，不是她说的话】'), '被拦下后编造抬头提醒不能丢');
  assert.ok(delivered.includes('shell-receipt-c019'), '被拦下后壳命令简报不能丢');
  assert.ok(delivered.endsWith('\n\nnext'));
  await f.send('after acceptance', options);
  const following = prompts().at(-1).text;
  assert.equal(following.includes('【App 的提醒，不是她说的话】'), false);
  assert.equal(following.includes('shell-receipt-c019'), false);
});

test('AgentManager真入口：坏清单不挂hooks，第一次回话显示完整通知而消息照发', async t => {
  const good = await fixture(t, ['SessionStart']);
  assert.equal(good.inputs().filter(row => row.event.hook_event_name === 'SessionStart').length, 1);
  const f = await fixture(t, ['SessionStart'], {}, work => {
    fs.writeFileSync(path.join(work, '.agents', 'hooks.json'), '{broken');
  });
  const prepared = f.runtime.runner.workspaceHooks.prepared;
  assert.equal(prepared.status, 'invalid');
  const config = JSON.parse(fs.readFileSync(f.runtime.runner.agent.file, 'utf8'));
  assert.equal(Object.hasOwn(config, 'hooks'), false);
  const expected = `工作区 Hook 清单读不了：${prepared.error}。这扇窗口没挂工作区的 Hook，改好以后下次起窗口生效`;
  assert.equal(f.flows.filter(flow => flow.text === expected).length, 1);
  assert.equal(f.wire().some(row => row.direction === 'in' && row.value.method === 'session/prompt'), false);
  assert.equal((await f.send('plain')).text, 'plain');
  assert.equal(f.flows.filter(flow => flow.text === expected).length, 1);
  assert.deepEqual(f.inputs(), []);
});
