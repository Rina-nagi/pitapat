import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installThemeEnvironment } from './theme-environment.mjs';

installThemeEnvironment();

const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const code = buildSync({ stdin: {
  contents: "export { default as ChatMessage } from './Conversation.jsx'; export { OrdinaryConversation } from './ordinaryConversation.js'; export { default as BackgroundTaskAction } from './BackgroundTaskAction.jsx';",
  resolveDir: fileURLToPath(new URL('../src', import.meta.url)), loader: 'js',
}, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } }).outputFiles[0].text;
const module = { exports: {} };
new Function('require', 'module', 'exports', code)(require, module, module.exports);
const { ChatMessage, OrdinaryConversation, BackgroundTaskAction } = module.exports;
const task = { taskId: 'task-a', runId: 'run-a', kind: 'pi', description: 'Read final output', action: 'finished', status: 'completed' };
const message = { id: 'finish', role: 'system', date: '2026-01-01T00:00:25.000Z', backgroundTask: task };
const markup = (message, ordinary, onOpen, extra) => renderToStaticMarkup(React.createElement(OrdinaryConversation.Provider, { value: ordinary }, React.createElement(ChatMessage, { message, onOpenBackgroundTask: onOpen, ...extra })));

test('an unowned completion is the original single action, without an outer disclosure or receipt', () => {
  for (const onOpen of [undefined, () => {}]) {
    const actual = markup(message, true, onOpen);
    const original = renderToStaticMarkup(React.createElement(BackgroundTaskAction, { events: [task], onOpen, messageId: message.id }));
    assert.equal(actual, original);
    assert.match(actual, /background<\/span> Read final output 跑完了/);
    assert.doesNotMatch(actual, /<details|<summary|后台活动|收到后台消息/);
  }
});

test('a background-only process summary uses its existing action wording instead of a second title', () => {
  const actual = markup({ id: 'turn', role: 'assistant', phase: 'done', turn: {
    id: 'turn', durationMs: 1000, items: [{ id: 'finish', type: 'background-action', events: [task] }],
  } }, true);
  assert.match(actual, /turn-process-summary/);
  assert.match(actual, /background<\/span> Read final output 跑完了/);
  assert.doesNotMatch(actual, /后台活动/);
});

test('a completion mixed with tools stays inside the existing folded process rather than another visible row', () => {
  const actual = markup({ id: 'turn', role: 'assistant', phase: 'done', turn: {
    id: 'turn', durationMs: 1000, items: [
      { id: 'read', type: 'tool', name: 'Read', status: 'done' },
      { id: 'finish', type: 'background-action', events: [{ ...task, status: 'failed' }] },
      { id: 'write', type: 'tool', name: 'Write', status: 'done' },
    ],
  } }, true);
  assert.match(actual, /Used 2 tools/);
  assert.doesNotMatch(actual, /process-background-outcome|后台：/);
  assert.doesNotMatch(actual, /background-task-action|Read final output|后台活动/);
});

test('folded and running process summaries omit background prefixes while each task row keeps its outcome', () => {
  const events = [
    { ...task, outcome: 'ok' },
    { ...task, status: 'failed', outcome: 'tests_failed', failedTests: 2 },
    { ...task, status: 'failed', outcome: 'stopped' },
    { ...task, status: 'killed', outcome: null },
    { ...task, status: 'failed', outcome: 'tests_failed', failedTests: 3 },
    { ...task, action: 'started', status: 'running', outcome: 'timed_out' },
  ];
  const items = [
    { id: 'read', type: 'tool', name: 'Read', status: 'done' },
    ...events.map((event, index) => ({ id: `task-${index}`, type: 'background-action', events: [event] })),
    { id: 'write', type: 'tool', name: 'Write', status: 'done' },
  ];
  const folded = markup({ id: 'turn', role: 'assistant', phase: 'done', turn: { id: 'turn', items } }, true);
  assert.match(folded, /Used 2 tools/);
  assert.doesNotMatch(folded, /process-background-outcome|后台：/);
  const running = markup({ id: 'turn-live', role: 'assistant', phase: 'streaming', turn: { id: 'turn-live', items } }, true, undefined, { activity: { id: 'act-1', word: 'Squeaking', phase: 'waiting_model', startedAt: Date.now(), tools: [] } });
  assert.match(running, /Squeaking/);
  assert.doesNotMatch(running, /process-background-outcome|后台：/);
  const rows = events.filter(event => event.action === 'finished').map(event =>
    renderToStaticMarkup(React.createElement(BackgroundTaskAction, { events: [event], messageId: 'row' })));
  assert.match(rows[0], /Read final output 跑完了/);
  assert.match(rows[1], /Read final output 跑完了，2 条测试没过/);
  assert.match(rows[2], /Read final output 被停了/);
  assert.match(rows[3], /Read final output 被停了/);
  assert.match(rows[4], /Read final output 跑完了，3 条测试没过/);
});

test('successful background tasks omit their rollup while tool failures retain their own summary', () => {
  const actual = markup({ id: 'turn', role: 'assistant', phase: 'done', turn: {
    id: 'turn', items: [
      { id: 'read', type: 'tool', name: 'Read', status: 'error' },
      { id: 'new', type: 'background-action', events: [{ ...task, outcome: 'ok', status: 'failed' }] },
      { id: 'old', type: 'background-action', events: [{ ...task, outcome: null }] },
      { id: 'write', type: 'tool', name: 'Write', status: 'done' },
    ],
  } }, true);
  assert.match(actual, /Used 2 tools/);
  assert.match(actual, /Some failed/);
  assert.doesNotMatch(actual, /process-background-outcome/);
});

test('the nonordinary shared message still renders the unchanged original background action', () => {
  const onOpen = () => {};
  assert.equal(markup(message, false, onOpen), renderToStaticMarkup(React.createElement(BackgroundTaskAction, { events: [task], onOpen, messageId: message.id })));
});
