import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, click, failOnConsoleErrors, load, mount } from './dom-harness.mjs';

failOnConsoleErrors();
const Action = load('BackgroundTaskAction.jsx'), Label = load('BackgroundTaskLabel.jsx');
const task = { taskId: 'task-a', runId: 'run-a', kind: 'agent', subagentType: 'fork', description: '检查请求' };
async function shown(t, Component, props) {
  const view = await mount(React.createElement(Component, props)); t.after(view.unmount);
  return view.container;
}
const html = async (t, Component, props) => (await shown(t, Component, props)).innerHTML;

test('categories use native English type names for both runners', async t => {
  for (const [fields, expected] of [[{ kind: 'agent', subagentType: 'fork' }, 'fork'], [{ kind: 'agent', subagentType: 'general-purpose' }, 'general-purpose'], [{ kind: 'bash' }, 'background'], [{ kind: 'pi' }, 'background']]) {
    assert.equal(await html(t, Label, { task: fields }), `<span class="background-task-kind">${expected}</span>`);
  }
});
test('started action opens the exact task without displaying progress', async t => {
  const event = { ...task, action: 'started' }, opened = [];
  const root = await shown(t, Action, { events: [event], onOpen: value => opened.push(value) });
  await click(root.querySelector('button'));
  assert.equal(opened[0], event);
  const markup = root.innerHTML;
  assert.match(markup, /1 background agent launched/);
  assert.doesNotMatch(markup, /<strong/);
  assert.match(markup, /fork/);
  assert.doesNotMatch(markup, /progressbar|Agent Swarm|子代理 ·|分叉 ·/);
});
test('three started agents use the plural and retain each tree entry', async t => {
  const events = [1, 2, 3].map(n => ({ ...task, taskId: `task-${n}`, action: 'started' }));
  const markup = await html(t, Action, { events });
  assert.match(markup, /3 background agents launched/);
  assert.equal((markup.match(/class="background-task-row"/g) || []).length, 3);
  assert.doesNotMatch(markup, /<strong/);
});
for (const [status, word] of [['completed', '跑完了'], ['failed', '出错了'], ['stopped', '被停了'], ['killed', '被停了'], ['unknown', '结束了']]) test(`finished action reports ${status} with the real label and title, never duration`, async t => {
  for (const [durationMs, outcome] of [[61000, undefined], [null, null]]) {
    const event = { ...task, subagentType: 'Explore', description: '核对真实标题', action: 'finished', status, durationMs, ...(outcome === undefined ? {} : { outcome }) }, opened = [];
    const root = await shown(t, Action, { events: [event], onOpen: value => opened.push(value) });
    const markup = root.innerHTML;
    assert.match(markup, new RegExp(`>Explore</span> 核对真实标题 ${word}`));
    assert.doesNotMatch(markup, /用时未知|0s|1m 01s|<strong|background-task-tree/);
    const buttons = all(root, 'button');
    assert.equal(buttons.length, 1); assert.equal(buttons[0].getAttribute('type'), 'button');
    await click(buttons[0]); assert.equal(opened[0], event);
    assert.doesNotMatch(await html(t, Action, { events: [event] }), /<button|<textarea|<input/);
  }
});
for (const [outcome, fields, word] of [
  ['ok', {}, '跑完了'],
  ['tests_failed', { failedTests: 2 }, '跑完了，2 条测试没过'],
  ['exit_error', { exitCode: 17 }, '出错退出（退出码 17）'],
  ['exit_error', { exitCode: null }, '出错了'],
  ['stopped', {}, '被停了'],
  ['timed_out', {}, '超时被停'],
  ['output_limit', {}, '输出太多被停'],
]) test(`finished action displays ${outcome} from the backend even when status disagrees: ${word}`, async t => {
  const event = { ...task, action: 'finished', status: outcome === 'ok' ? 'failed' : 'completed', outcome, ...fields };
  const markup = await html(t, Action, { events: [event] });
  assert.ok(markup.includes(`>fork</span> 检查请求 ${word}</span>`), markup);
});
test('action text is escaped rather than rendered as HTML', async t => {
  const markup = await html(t, Action, { events: [{ ...task, action: 'started', description: '<script>unsafe()</script>' }] });
  assert.doesNotMatch(markup, /<script>/); assert.match(markup, /&lt;script&gt;/);
});
