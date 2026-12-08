import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { applyAgentEvent, fromHistory, replaceTurnSnapshot } from '../src/messages.js';
import { installThemeEnvironment } from './theme-environment.mjs';

installThemeEnvironment();
const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), { parseHTML } = require('linkedom');
function component(file) {
  const code = buildSync({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } }).outputFiles[0].text;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(require, module, module.exports);
  return module.exports;
}
const { default: ChatMessage, Trace } = component('../src/Conversation.jsx');
const { default: ActivityIndicator } = component('../src/ActivityIndicator.jsx');
const render = (component, props) => parseHTML(renderToStaticMarkup(React.createElement(component, props))).document;
const doc = message => render(ChatMessage, { message });
const stamp = '2026-10-26T16:00:00.000Z', note = '看成片在不在这台机器上';
const tool = { id: 'bash', type: 'tool', name: 'Bash', display: { note }, startedAt: stamp, durationMs: 2000, status: 'done', input: 'printf sample', output: 'sample' };

for (const legacy of [false, true]) test(`start display survives update/end and reaches rendered title (legacy=${legacy})`, () => {
  let room = { id: 'sample', messages: [] };
  room = applyAgentEvent(room, { type: 'tool', phase: 'start', id: 'bash', name: 'Bash', input: tool.input, display: { note }, ts: stamp });
  room = applyAgentEvent(room, { type: 'tool', phase: 'update', id: 'bash', output: 'sam' });
  room = applyAgentEvent(room, { type: 'tool', phase: 'end', id: 'bash', output: tool.output });
  const message = room.messages[0], entry = legacy ? message.traces[0] : message.turn.items[0];
  assert.deepEqual(entry.display, { note });
  const document = doc(legacy ? { ...message, turn: undefined } : message);
  assert.equal(document.querySelector('.trace-title').textContent, note);
  assert.equal(document.querySelector('.trace-title').getAttribute('aria-description'), note);
  assert.equal(document.querySelector('.trace-block'), null);
  const mounted = render(Trace, { trace: entry });
  assert.equal(mounted.querySelector('.trace-title').textContent, note);
  assert.equal(mounted.querySelector('.trace-command').textContent, tool.input);
  assert.equal(mounted.querySelector('.trace-output pre:last-child').textContent, tool.output);
  assert.equal(mounted.querySelector('.trace-outcome').textContent, '完成');
});

for (const display of [{ note }, undefined]) test(`history and catch-up preserve title (display=${Boolean(display)})`, () => {
  const turn = { version: 1, id: 'turn', startedAt: stamp, durationMs: 2000, items: [{ ...tool, display }] };
  const historic = fromHistory({ role: 'assistant', ts: stamp, content: '', metadata: JSON.stringify({ turn }) }, 'sample');
  const caughtUp = replaceTurnSnapshot({ id: 'sample', messages: [] }, turn).messages[0];
  for (const message of [historic, caughtUp]) assert.equal(doc(message).querySelector('.trace-title').textContent, display ? note : 'Bash');
});

test('running and failed titles stay the same; activity stays running Bash; text is not HTML', () => {
  const room = applyAgentEvent({ id: 'sample', messages: [] }, { type: 'tool', phase: 'start', ...tool, display: { note }, ts: stamp });
  assert.equal(room.activity.tools[0].name, 'Bash');
  assert.equal(room.activity.tools[0].display, undefined);
  const activity = renderToStaticMarkup(React.createElement(ActivityIndicator, { activity: room.activity }));
  assert.match(activity, /running Bash/); assert.equal(activity.includes(note), false);
  for (const status of ['running', 'error']) {
    const message = { role: 'assistant', date: stamp, name: 'sample', traces: [{ ...tool, label: 'Bash', status }] };
    const document = doc(message);
    assert.equal(document.querySelector('.trace-title').textContent, note);
    const mounted = render(Trace, { trace: message.traces[0] });
    assert.equal(mounted.querySelector('.trace-title').textContent, note);
    assert.equal(mounted.querySelector('.trace-output pre:last-child').textContent, tool.output);
  }
  const malicious = '<img src=x onerror=alert(1)>';
  const document = doc({ role: 'assistant', date: stamp, name: 'sample', traces: [{ ...tool, display: { note: malicious } }] });
  assert.equal(document.querySelector('.trace-title').textContent, malicious);
  assert.equal(document.querySelectorAll('.trace-title img').length, 0);
});
