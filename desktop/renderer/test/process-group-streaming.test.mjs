import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';

failOnConsoleErrors();
const { default: ChatMessage, TurnTimeline } = load('Conversation.jsx', '*');
const h = React.createElement;

async function draw(t, Component, props) {
  const view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  return { root: view.container, async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); } };
}

const tool = (id, status) => ({ type: 'tool', id, name: 'bash', input: 'ls', output: `${id} ok`, status, startedAt: '2026-01-01T00:00:00.000Z' });
const text = (id, value) => ({ type: 'text', id, text: value });
const items = root => all(root, '.turn-process-item').map(node => node.textContent);

test('出字时已经点开的过程组，第一段、第二段文字到了都不合上；没点开的照旧收着', async t => {
  const activity = { id: 'a1', word: 'Musing', phase: 'running_tool', startedAt: Date.parse('2026-01-01T00:00:00.000Z'), endedAt: null, tools: [{ name: 'bash', status: 'running' }] };
  const view = await draw(t, TurnTimeline, { turn: { items: [tool('t1', 'running')] }, phase: 'streaming', activity });
  await click(view.root.querySelector('.turn-process-summary'));
  assert.equal(items(view.root).length, 1, 'the running group opens');
  await view.update({ turn: { items: [tool('t1', 'running'), text('x1', '第一段')] } });
  assert.equal(items(view.root).length, 1, 'the first text arriving keeps the opened group open');
  await view.update({ turn: { items: [tool('t1', 'done'), text('x1', '第一段'), tool('t2', 'running'), text('x2', '第二段')] } });
  assert.deepEqual(items(view.root).map(value => /t1 ok/.test(value)), [true], 'the first group stays open, the second one starts closed');
});

test('走 traces 的回答出字时，点开的过程组也不合上', async t => {
  const message = { id: 'm1', role: 'assistant', name: 'kimi', date: Date.parse('2026-01-01T00:00:00.000Z'), phase: 'streaming', text: '',
    traces: [{ id: 't1', label: 'bash', status: 'running', input: 'ls', output: 'ok' }] };
  const view = await draw(t, ChatMessage, { message });
  await click(view.root.querySelector('.turn-process-summary'));
  assert.equal(items(view.root).length, 1, 'the trace group opens');
  await view.update({ message: { ...message, text: '第一段' } });
  assert.equal(items(view.root).length, 1, 'text arriving keeps it open');
});
