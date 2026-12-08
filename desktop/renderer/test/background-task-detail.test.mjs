import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, failOnConsoleErrors, load, mount, settle, submit, text, type } from './dom-harness.mjs';

failOnConsoleErrors();
const Waiting = load('BackgroundTaskWaiting.jsx'), Action = load('BackgroundTaskAction.jsx'), Detail = load('BackgroundTaskDetail.jsx');
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const task = { taskId: 'task-a', runId: 'run-a', sessionId: 's1', kind: 'agent', subagentType: 'fork', description: '检查请求' };
const output = { ...task, status: 'running', text: null, steps: [{ at: null, type: 'prompt', text: '只读检查', tool: null }], truncated: false };
const props = overrides => ({ api: async () => output, windowId: 'one', task, activeTask: { ...task, lastActivity: 'Reading', status: 'running' }, disconnected: false, disabled: false, onSend: async () => true, ...overrides });

async function shown(t, Component, initial) {
  let current = initial;
  const view = await mount(React.createElement(Component, current)); t.after(view.unmount);
  await settle();
  const root = view.container;
  return {
    root,
    box: () => root.querySelector('textarea'),
    form: () => root.querySelector('form'),
    async rerender(update) { current = { ...current, ...update }; await view.rerender(React.createElement(Component, current)); await settle(); },
  };
}
async function send(h, words) {
  await type(h.box(), words);
  await submit(h.form()); await settle();
}

test('waiting list folds by default, expands five then all, and reports stale data honestly', async t => {
  const tasks = Array.from({ length: 12 }, (_, i) => ({ ...task, taskId: `task-${i}`, lastActivity: `Reading ${i}` }));
  const opened = [], h = await shown(t, Waiting, { snapshot: { sessionId: 's1', tasks }, onOpen: value => opened.push(value) });
  assert.match(text(h.root), /12 in background/); assert.doesNotMatch(h.root.innerHTML, /Reading/);
  await click(h.root.querySelector('.background-task-toggle'));
  assert.equal(all(h.root, 'li').length, 5);
  await click(button(h.root, '↓ 还有 7 只'));
  assert.equal(all(h.root, 'li').length, 12);
  await click(all(h.root, 'li .background-task-row')[0]);
  assert.equal(opened[0].taskId, 'task-0'); assert.equal(opened[0].sessionId, 's1');
  await h.rerender({ disconnected: true }); assert.match(text(h.root), /暂时拿不到最新状态/);
  await h.rerender({ disconnected: false, snapshot: { sessionId: 's1', tasks: [] } }); assert.equal(h.root.innerHTML, '');
});

for (const count of [3, 1]) test(`waiting count ${count} uses the same English label`, async t => {
  const tasks = Array.from({ length: count }, (_, i) => ({ ...task, taskId: `task-${i}` }));
  const h = await shown(t, Waiting, { snapshot: { sessionId: 's1', tasks }, onOpen() {} });
  assert.match(text(h.root), new RegExp(`${count} in background`)); assert.doesNotMatch(h.root.innerHTML, /还在等/);
});

test('large started tree folds after five items and each entry opens its own task', async t => {
  const events = Array.from({ length: 12 }, (_, i) => ({ ...task, taskId: `task-${i}`, action: 'started' })), opened = [];
  const h = await shown(t, Action, { events, onOpen: item => opened.push(item) });
  assert.match(text(h.root), /12 background agents launched/); assert.equal(all(h.root, '.background-task-row').length, 5);
  await click(button(h.root, '↓ 还有 7 只'));
  assert.equal(all(h.root, '.background-task-row').length, 12);
  await click(all(h.root, '.background-task-row')[7]); assert.equal(opened[0].taskId, 'task-7');
});

test('output fetch follows changes and reconnection, not ordinary rerenders', async t => {
  const calls = [], api = async (...args) => { calls.push(args); return output; };
  const h = await shown(t, Detail, props({ api }));
  assert.match(text(h.root), /只读检查/); await h.rerender(); await h.rerender(); assert.equal(calls.length, 1);
  await h.rerender({ activeTask: { ...task, lastActivity: 'Searching', status: 'running' } }); assert.equal(calls.length, 2);
  await h.rerender({ disconnected: true }); assert.match(text(h.root), /暂时拿不到最新状态/); assert.match(text(h.root), /只读检查/); assert.equal(calls.length, 2);
  await h.rerender({ disconnected: false }); assert.equal(calls.length, 3);
  assert.equal(calls[0][0], '/api/agent/one/background-tasks/task-a/output');
});

test('old output completion cannot replace a newer task or session', async t => {
  const old = deferred(), fresh = deferred(); let reads = 0;
  const h = await shown(t, Detail, props({ api: () => ++reads === 1 ? old.promise : fresh.promise }));
  const next = { ...task, sessionId: 's2', taskId: 'task-b', runId: 'run-b' };
  await h.rerender({ task: next, activeTask: next });
  assert.equal(reads, 2);
  await act(async () => fresh.resolve({ ...output, ...next, steps: [{ at: null, type: 'text', text: 'new content', tool: null }] })); await settle();
  await act(async () => old.resolve({ ...output, steps: [{ at: null, type: 'text', text: 'old content', tool: null }] })); await settle();
  assert.match(text(h.root), /new content/); assert.doesNotMatch(h.root.innerHTML, /old content/);
});

test('wrong session response is discarded; errors do not expose backend paths', async t => {
  const h = await shown(t, Detail, props({ api: async () => ({ ...output, sessionId: 'wrong', steps: [{ type: 'text', text: '/private/secret' }] }) }));
  assert.match(text(h.root), /取不到/); assert.doesNotMatch(h.root.innerHTML, /secret|只读检查/);
});

test('agent transfer carries taskId, prevents duplicates, and keeps draft on failure', async t => {
  const sent = [], pending = deferred();
  const h = await shown(t, Detail, props({ onSend: message => { sent.push(message); return pending.promise; } }));
  await type(h.box(), '请看失败路径');
  await act(async () => { h.form().requestSubmit(); h.form().requestSubmit(); });
  assert.equal(sent.length, 1); assert.match(sent[0], /task-a/); assert.match(sent[0], /请看失败路径/);
  await act(async () => pending.resolve(false)); await settle();
  assert.equal(h.box().value, '请看失败路径'); assert.match(text(h.root), /原话已保留/);
  await h.rerender({ onSend: async () => true }); await submit(h.form()); await settle();
  assert.equal(h.box().value, ''); assert.match(text(h.root), /尚未确认这只任务收到/);
});

for (const kind of ['bash', 'pi']) test(`${kind} output is escaped and requirements go to the main conversation, never to the command`, async t => {
  const sent = [], reads = [], item = { ...task, kind, runId: kind === 'pi' ? null : task.runId };
  const h = await shown(t, Detail, props({ task: item, activeTask: item, api: async (...args) => { reads.push(args); return { ...output, ...item, text: '<script>raw output</script>', steps: null, truncated: true }; }, onSend: async words => { sent.push(words); return true; } }));
  assert.equal(text(h.root.querySelector('pre')), '<script>raw output</script>'); assert.equal(all(h.root, 'script').length, 0); assert.match(h.root.innerHTML, /&lt;script&gt;/);
  assert.match(text(h.root), /只显示最后一段/); assert.match(text(h.root), /不会自动重跑/);
  await send(h, '改成只检查格式');
  assert.equal(sent.length, 1); assert.match(sent[0], /task-a/); assert.match(sent[0], /改成只检查格式/); assert.match(sent[0], /不要自动重跑/); assert.equal(reads.length, 1); assert.match(text(h.root), /尚未执行新命令/);
});
for (const mismatch of [{ runId: 'wrong-run' }, { sessionId: 'other-session' }, { taskId: 'other-task' }]) test(`Pi null-run output rejects mismatched ${Object.keys(mismatch)[0]}`, async t => {
  const item = { ...task, kind: 'pi', runId: null };
  const h = await shown(t, Detail, props({ task: item, activeTask: item, api: async () => ({ ...output, ...item, ...mismatch, text: 'wrong task output', steps: null }) }));
  assert.match(text(h.root), /取不到/); assert.doesNotMatch(h.root.innerHTML, /wrong task output/);
});
test('finished agent asks main conversation to recall it without claiming it is awake', async t => {
  const sent = [], h = await shown(t, Detail, props({ activeTask: null, onSend: async words => { sent.push(words); return true; } }));
  assert.match(text(h.root), /先请主对话把它叫回来/); await send(h, '再核一下');
  assert.equal(sent.length, 1); assert.match(sent[0], /先尝试把已交回的任务叫回来/); assert.match(sent[0], /task-a/); assert.match(sent[0], /再核一下/); assert.match(text(h.root), /尚未确认这只任务收到/);
});
