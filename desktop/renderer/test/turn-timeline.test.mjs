import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { controlLoader } from './control-fixture.mjs';
import { applyAgentEvent } from '../src/messages.js';
import { liveDurationMs } from '../src/liveDuration.js';
import { conversationMessageTimeline } from '../src/messageTimeline.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { installThemeEnvironment } from './theme-environment.mjs';

installThemeEnvironment();
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const code = buildSync({
  stdin: { contents: `export { default, Trace, TurnTimeline } from './Conversation.jsx'; export { OrdinaryConversation } from './ordinaryConversation.js';`, resolveDir: fileURLToPath(new URL('../src', import.meta.url)) },
  bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: controlLoader,
}).outputFiles[0].text;
const module = { exports: {} };
new Function('require', 'module', 'exports', code)(require, module, module.exports);
const { default: ChatMessage, Trace, TurnTimeline, OrdinaryConversation } = module.exports;

function mountedLiveTraces() {
  let now = Date.parse('2026-01-01T00:00:00.000Z'), cursor = 0, serial = 0;
  const state = [], effects = [], pending = [], timers = new Map();
  const same = (left, right) => left?.length === right?.length && left.every((value, index) => Object.is(value, right[index]));
  const hooks = {
    ...React,
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
      return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
    },
    useEffect(effect, deps) {
      const index = cursor++, previous = effects[index];
      if (!previous || !same(previous.deps, deps)) pending.push({ index, effect, deps });
    },
  };
  const liveModule = { exports: {} };
  vm.runInNewContext(code, {
    module: liveModule, exports: liveModule.exports,
    require: name => name === 'react' ? hooks : require(name),
    Date: class extends Date { static now() { return now; } },
    setInterval(fn, ms) { const id = ++serial; timers.set(id, { fn, ms, elapsed: 0 }); return id; },
    clearInterval(id) { timers.delete(id); },
  });
  const { Trace } = liveModule.exports;
  const render = traces => {
    cursor = 0;
    return renderToStaticMarkup(React.createElement(React.Fragment, null,
      traces.map(trace => React.createElement(Trace, { key: trace.id, trace }))));
  };
  const flushEffects = () => {
    for (const item of pending.splice(0)) {
      effects[item.index]?.cleanup?.();
      effects[item.index] = { deps: item.deps, cleanup: item.effect() };
    }
  };
  const tick = milliseconds => {
    now += milliseconds;
    for (const timer of timers.values()) {
      timer.elapsed += milliseconds;
      while (timer.elapsed >= timer.ms) { timer.elapsed -= timer.ms; timer.fn(); }
    }
  };
  return { flushEffects, render, tick, timers };
}

test('live thought duration advances by whole seconds on a fake clock', () => {
  const startedAt = '2026-01-01T00:00:00.000Z', start = Date.parse(startedAt);
  assert.equal(liveDurationMs(startedAt, start + 999), 0);
  assert.equal(liveDurationMs(startedAt, start + 1000), 1000);
  assert.equal(liveDurationMs(startedAt, start + 7600), 7000);
});

test('mounted running thought and tool advance together, then stop after completion', () => {
  const harness = mountedLiveTraces();
  const startedAt = '2026-01-01T00:00:00.000Z';
  const running = [
    { type: 'thought', id: 'thought-live', status: 'running', startedAt },
    { type: 'tool', id: 'tool-live', name: 'Bash', status: 'running', startedAt },
  ];
  let html = harness.render(running);
  harness.flushEffects();
  html = harness.render(running);
  assert.match(html, /Thinking · 0s/);
  assert.match(html, /运行中 · 0s/);

  harness.tick(1000);
  html = harness.render(running);
  assert.match(html, /Thinking · 1s/);
  assert.match(html, /运行中 · 1s/);

  harness.tick(2000);
  html = harness.render(running);
  assert.match(html, /Thinking · 3s/);
  assert.match(html, /运行中 · 3s/);

  const done = [
    { ...running[0], status: 'done', durationMs: 3000 },
    { ...running[1], status: 'done', durationMs: 3000 },
  ];
  html = harness.render(done);
  harness.flushEffects();
  html = harness.render(done);
  assert.match(html, /Thought for 3s/);
  assert.doesNotMatch(html, /运行中/);
  assert.equal(harness.timers.size, 0);
  const fixed = html;

  harness.tick(3000);
  assert.equal(harness.render(done), fixed);
});

test('running thoughts render immediately with live time and completed thoughts stay fixed', () => {
  const originalNow = Date.now, now = Date.parse('2026-01-01T00:00:07.600Z');
  Date.now = () => now;
  try {
    const startedAt = '2026-01-01T00:00:00.000Z';
    const running = renderToStaticMarkup(React.createElement(ChatMessage, { message: {
      id: 'live', role: 'assistant', name: 'Agent', date: startedAt, phase: 'streaming', text: '',
      traces: [{ type: 'thought', id: 'thought-live', text: 'reasoning', status: 'running', startedAt }],
    } }));
    assert.match(running, /Thinking · 7s/);
    assert.match(running, /process-current-thought running/);
    assert.doesNotMatch(running, /turn-process-item|reasoning/);
    const done = renderToStaticMarkup(React.createElement(ChatMessage, { message: {
      id: 'done', role: 'assistant', name: 'Agent', date: startedAt, phase: 'done', text: '',
      traces: [{ type: 'thought', id: 'thought-done', text: 'reasoning', status: 'done', startedAt, durationMs: 16000 }],
    } }));
    assert.match(done, /Thought for 16s/);
    assert.doesNotMatch(done, /Thinking ·/);
  } finally { Date.now = originalNow; }
});

test('collapsed process keeps one tool summary and does not mount tool details', () => {
  const originalNow = Date.now, now = Date.parse('2026-01-01T00:00:07.600Z');
  Date.now = () => now;
  try {
    const runningTool = { type: 'tool', id: 'tool-live', name: 'Bash', status: 'running', startedAt: '2026-01-01T00:00:05.000Z' };
    const running = renderToStaticMarkup(React.createElement(TurnTimeline, {
      phase: 'streaming', turn: { items: [
        { type: 'thought', id: 'thought-done', text: 'ready', status: 'done', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 1000 },
        runningTool,
      ] },
    }));
    assert.match(running, /turn-process-group"><details><summary/);
    assert.doesNotMatch(running, /turn-critical-preview/);
    assert.equal((running.match(/process-current-tool running/g) || []).length, 1);
    assert.doesNotMatch(running, /trace-block|turn-process-item/);
    assert.match(running, /运行中 · 2s/);
    const done = renderToStaticMarkup(React.createElement(TurnTimeline, {
      phase: 'done', turn: { durationMs: 5000, items: [{ ...runningTool, status: 'done', durationMs: 3000 }] },
    }));
    assert.doesNotMatch(done, /turn-critical-preview/);
    assert.match(done, /process-current-tool done/);
    assert.doesNotMatch(done, /trace-block|turn-process-item/);
    assert.doesNotMatch(done, /trace-spinner/);
  } finally { Date.now = originalNow; }
});

for (const lateDelta of [false, true]) test(`late thinking ${lateDelta ? 'delta and end' : 'end'} renders one live text block`, () => {
  let room = { id: 'one', effort: 'high', messages: [] };
  const apply = event => { room = applyAgentEvent(room, event); };
  apply({ type: 'thinking', phase: 'start', id: 'thought', startedAt: 1000 });
  apply({ type: 'thinking', phase: 'delta', id: 'thought', text: 'Reason' });
  apply({ type: 'chunk', text: 'One ' });
  if (lateDelta) apply({ type: 'thinking', phase: 'delta', id: 'thought', text: ' more' });
  apply({ type: 'chunk', text: 'answer.' });
  apply({ type: 'thinking', phase: 'end', id: 'thought', durationMs: 21000 });
  apply({ type: 'text:end', content: 'One answer.' });
  const message = room.messages[0];
  assert.equal(message.phase, 'streaming');
  assert.deepEqual(message.turn.items.map(item => item.type), ['thought', 'text']);
  assert.equal(message.turn.items[1].text, 'One answer.');
  assert.equal(message.turn.items[0].text, lateDelta ? 'Reason more' : 'Reason');
  assert.equal(message.turn.items[0].status, 'done');
  assert.equal(message.turn.items[0].durationMs, 21000);
  assert.equal(message.turn.items[0].effort, 'high');
  const html = renderToStaticMarkup(React.createElement(TurnTimeline, { turn: message.turn, phase: message.phase }));
  assert.equal((html.match(/class="turn-text"/g) || []).length, 1);
  assert.match(html, /Thought for 21s/);
  assert.doesNotMatch(html, /effort/);
  assert.match(html, /<summary class="turn-process-summary">.*<svg[^>]*class="thought-mark".*<span class="trace-title">Thought for 21s<\/span>.*<\/summary>/);
  assert.doesNotMatch(html, /turn-process-item/);
});

for (const boundary of [
  { type: 'thinking', phase: 'start', id: 'new-thought', startedAt: 2000 },
  { type: 'tool', phase: 'start', id: 'tool', name: 'read' },
  { type: 'flow', turn: true, id: 'retry', kind: 'retry', text: 'Retrying' },
]) test(`${boundary.type} still splits streaming text at a new boundary`, () => {
  let room = { id: 'one', messages: [] };
  const apply = event => { room = applyAgentEvent(room, event); };
  apply({ type: 'thinking', phase: 'start', id: 'thought', startedAt: 1000 });
  apply({ type: 'thinking', phase: 'delta', id: 'thought', text: 'First thought' });
  apply({ type: 'thinking', phase: 'end', id: 'thought', durationMs: 1000 });
  apply({ type: 'chunk', text: 'First.' });
  apply(boundary);
  if (boundary.type === 'thinking') {
    apply({ type: 'thinking', phase: 'delta', id: boundary.id, text: 'New thought' });
    apply({ type: 'thinking', phase: 'end', id: boundary.id, durationMs: 1000 });
  }
  apply({ type: 'chunk', text: 'Second.' });
  apply({ type: 'text:end', content: 'Second.' });
  const { items } = room.messages[0].turn;
  assert.deepEqual(items.map(item => item.type), ['thought', 'text', boundary.type === 'thinking' ? 'thought' : boundary.type, 'text']);
  assert.deepEqual(items.filter(item => item.type === 'text').map(item => item.text), ['First.', 'Second.']);
});

const record = {
  version: 1,
  id: 'turn-1',
  startedAt: '2026-01-01T00:00:00.000Z',
  durationMs: 128000,
  incomplete: false,
  items: [
    { type: 'text', id: 'text-1', text: 'First answer.', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 1000 },
    { type: 'thought', id: 'thought-1', text: 'reasoning', effort: 'high', status: 'done', startedAt: '2026-01-01T00:00:01.000Z', durationMs: 5000 },
    { type: 'tool', id: 'tool-1', name: 'Read', input: 'a.txt', output: 'contents', status: 'done', startedAt: '2026-01-01T00:00:06.000Z', durationMs: 3000 },
    { type: 'flow', id: 'retry-1', kind: 'recovered', text: 'recovered after 1 retry', ts: '2026-01-01T00:00:09.000Z', durationMs: 1000 },
    { type: 'text', id: 'text-2', text: 'Second answer.', startedAt: '2026-01-01T00:00:10.000Z', durationMs: 1000 },
    { type: 'tool', id: 'tool-2', name: 'Write', input: 'b.txt', output: 'saved', status: 'done', startedAt: '2026-01-01T00:00:11.000Z', durationMs: 2000 },
    { type: 'text', id: 'text-3', text: 'Final answer.', startedAt: '2026-01-01T00:00:13.000Z', durationMs: 1000 },
  ],
};

test('a split conversation turn draws one total and one incomplete footer on its final segment', () => {
  const message = { id: 'split-turn', role: 'assistant', name: 'Agent', date: '2026-01-01T00:00:00.000Z', phase: 'incomplete',
    turn: { version: 1, id: 'split-record', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 12000, incomplete: true, items: [
      { type: 'tool', id: 'first', name: 'Read', status: 'done', startedAt: '2026-01-01T00:00:01.000Z' },
      { type: 'tool', id: 'second', name: 'Write', status: 'incomplete', startedAt: '2026-01-01T00:00:03.000Z' },
    ] } };
  const delivery = { id: 'group', role: 'system', text: '收到群消息', date: '2026-01-01T00:00:02.000Z', delivery: 'group' };
  const blocks = conversationMessageTimeline([message, delivery]);
  const html = renderToStaticMarkup(React.createElement(OrdinaryConversation.Provider, { value: true },
    blocks.map(block => React.createElement(ChatMessage, { key: block.id, message: block }))));
  assert.equal((html.match(/class="turn-total is-incomplete"/g) || []).length, 1);
  assert.equal((html.match(/Turn incomplete · output above is kept/g) || []).length, 1);
  const { document } = parseHTML(html);
  assert.equal(document.querySelectorAll('.timeline-continuation').length, 1);
  assert.equal(document.querySelector('.timeline-continuation > .message-identity'), null);
  assert.doesNotMatch(document.querySelector('.timeline-continuation').textContent, /↳/);
  assert.doesNotMatch(html, /接着/);
  assert.ok(html.indexOf('Read') < html.indexOf('收到群消息'));
  assert.ok(html.indexOf('收到群消息') < html.indexOf('Write'));
});

test('completed turn keeps text in place and folds both multi-item and single-tool gaps without duplicating retry', () => {
  const html = renderToStaticMarkup(React.createElement(TurnTimeline, { turn: record, phase: 'done' }));
  const first = html.indexOf('data-turn-item="text-1"');
  const second = html.indexOf('data-turn-item="text-2"');
  const final = html.indexOf('data-turn-item="text-3"');
  assert.ok(first >= 0 && first < second && second < final);
  const { document } = parseHTML(html);
  assert.deepEqual([...document.querySelectorAll('.turn-process-summary')].map(node => node.textContent), ['⟳recovered after 1 retry1s', '✓Write完成']);
  assert.equal(document.querySelectorAll('.turn-process-item').length, 0);
  const groups = TurnTimeline({ turn: record, phase: 'done' }).props.children[0].filter(part => part.props.items);
  assert.deepEqual(groups.map(group => group.props.items.map(item => item.id)), [['thought-1', 'tool-1', 'retry-1'], ['tool-2']]);
  assert.equal((html.match(/turn-process-summary/g) || []).length, 2);
  assert.match(html, />Write</);
  assert.match(html, /✓<\/span><span>2m 08s/);
  assert.doesNotMatch(html, /Used 2 tools/);
});

test('raw-only process groups leave no empty disclosure frame; mixed groups keep the rest', () => {
  const onlyRaw = renderToStaticMarkup(React.createElement(TurnTimeline, {
    turn: { version: 1, id: 't-raw', durationMs: 1000, incomplete: false,
      items: [
        { type: 'flow', id: 'r1', kind: 'raw', text: 'zz_probe · one', ts: '2026-01-01T00:00:01.000Z' },
        { type: 'flow', id: 'r2', kind: 'raw', text: 'zz_probe · two', ts: '2026-01-01T00:00:02.000Z' },
      ] },
    phase: 'done',
  }));
  assert.doesNotMatch(onlyRaw, /turn-process-group|turn-process-summary/);
  assert.doesNotMatch(onlyRaw, /zz_probe/);
  const mixed = renderToStaticMarkup(React.createElement(TurnTimeline, {
    turn: { version: 1, id: 't-mix', durationMs: 1000, incomplete: false,
      items: [
        { type: 'tool', id: 'tool-a', name: 'Read', output: 'x', status: 'done', startedAt: '2026-01-01T00:00:00.000Z' },
        { type: 'flow', id: 'r3', kind: 'raw', text: 'zz_probe · three', ts: '2026-01-01T00:00:01.000Z' },
      ] },
    phase: 'done',
  }));
  assert.match(mixed, />Read</);
  assert.doesNotMatch(mixed, /zz_probe/);
});

test('running turn defaults collapsed and incomplete footer uses the failure mark', () => {
  const running = renderToStaticMarkup(React.createElement(TurnTimeline, { turn: record, phase: 'streaming' }));
  assert.match(running, /turn-process-group"><details><summary/);
  assert.doesNotMatch(running, /reasoning|turn-process-item/);
  const failed = renderToStaticMarkup(React.createElement(TurnTimeline, {
    turn: { ...record, incomplete: true }, phase: 'incomplete',
  }));
  assert.match(failed, /×<\/span><span>2m 08s/);
});

test('once mounted, running thought stays open and tool starts closed with their latest six lines', () => {
  const lines = Array.from({ length: 8 }, (_, index) => `line-${index + 1}`).join('\n');
  const items = [
    { type: 'thought', id: 'thought-running', text: lines, status: 'running', startedAt: '2026-01-01T00:00:00.000Z' },
    { type: 'tool', id: 'tool-running', name: 'bash', output: lines, status: 'running', startedAt: '2026-01-01T00:00:01.000Z' },
  ];
  const running = items.map(trace => renderToStaticMarkup(React.createElement(Trace, { trace }))).join('');
  assert.match(running, /<details class="thought-row" open="">/);
  assert.match(running, /<details class="trace-block running">/);
  assert.equal((running.match(/activity-live-output/g) || []).length, 2);
  assert.doesNotMatch(running, /line-1/);
  assert.equal((running.match(/line-3/g) || []).length, 2);
  assert.equal((running.match(/line-8/g) || []).length, 2);
});

const slimTrace = (trace, ordinary = false) => renderToStaticMarkup(React.createElement(OrdinaryConversation.Provider, { value: ordinary },
  React.createElement(Trace, { trace, open: true, onOpenChange() {} })));

for (const ordinary of [false, true]) {
  const page = ordinary ? 'mobile ordinary' : 'desktop';
  test(`${page}: finished tool without output expands to its command but never says it is waiting`, () => {
    for (const output of [undefined, null, '']) {
      const html = slimTrace({ type: 'tool', id: 't', name: 'Bash', status: 'done', input: { command: 'ls' }, output }, ordinary);
      assert.match(html, /<details class="trace-block done" open="">/);
      assert.match(html, /<pre class="trace-command">\{\n {2}&quot;command&quot;: &quot;ls&quot;\n\}<\/pre>/);
      assert.doesNotMatch(html, /等待输出|>null</);
    }
  });

  test(`${page}: finished tool with neither input nor output is a heading row that cannot expand`, () => {
    for (const [status, mark] of [['done', '✓'], ['error', '×']]) {
      for (const empty of [undefined, null, '']) {
        const html = slimTrace({ type: 'tool', id: 't', name: 'Bash', status, display: { action: 'run' }, durationMs: 1200, input: empty, output: empty }, ordinary);
        assert.doesNotMatch(html, /<details|<summary|trace-output|trace-chevron|等待输出|>null</);
        assert.match(html, new RegExp(`<div class="trace-block ${status}"><div class="trace-heading"><span class="trace-indicator"[^>]*>${mark}</span><span class="trace-title" aria-description="在跑一条命令"[^>]*>在跑一条命令</span>`));
      }
    }
  });

  test(`${page}: a running tool with no output yet still says it is waiting`, () => {
    for (const output of [undefined, null, '']) {
      const html = slimTrace({ type: 'tool', id: 't', name: 'Bash', status: 'running', startedAt: '2026-01-01T00:00:00.000Z', output }, ordinary);
      assert.match(html, /<details class="trace-block running" open="">/);
      assert.match(html, /<pre>等待输出…<\/pre>/);
    }
  });

  test(`${page}: a slimmed turn without thoughts or tool start times still draws its summaries cleanly`, () => {
    const errors = [], originalError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const tool = id => ({ type: 'tool', id, name: 'Read', display: { action: 'read', file: 'a.md' }, status: 'done', durationMs: 900 });
      const render = items => renderToStaticMarkup(React.createElement(OrdinaryConversation.Provider, { value: ordinary },
        React.createElement(TurnTimeline, { phase: 'done', turn: { version: 1, id: 'slim', durationMs: 4000, items: [...items, { type: 'text', id: 'reply', text: 'done' }] } })));
      const one = render([tool('a')]);
      assert.match(one, /process-current-tool done/);
      assert.match(one, /在读 a\.md/);
      const two = render([tool('a'), tool('b')]);
      assert.match(two, /Used 2 tools<\/span>/);
      for (const html of [one, two]) assert.doesNotMatch(html, /Thought for|NaN|undefined|Invalid/);
      assert.deepEqual(errors, []);
    } finally { console.error = originalError; }
  });
}
