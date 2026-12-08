import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { conversationMessageTimeline } from '../src/messageTimeline.js';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installThemeEnvironment } from './theme-environment.mjs';

installThemeEnvironment();
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const code = buildSync({ entryPoints: [fileURLToPath(new URL('../src/Conversation.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } }).outputFiles[0].text;

function controlledTrace(onOpenChange) {
  const slots = []; let cursor = 0, effects = [], trace = { id: 'one', type: 'tool', name: 'Read', status: 'running', startedAt: '2026-01-01T00:00:00Z', output: 'first' };
  const hooks = { ...React,
    useContext: () => true,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
    useEffect(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || deps.some((value, at) => !Object.is(value, prior.deps[at]))) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'setInterval', 'clearInterval', code)(name => name === 'react' ? hooks : require(name), module, module.exports, () => 1, () => {});
  return {
    render(next, open) { trace = { ...trace, ...next }; let tree; for (let i = 0; i < 2; i++) { cursor = 0; effects = []; tree = module.exports.Trace({ trace, open, onOpenChange }); effects.forEach(fn => fn()); } return tree; },
    close() { slots.forEach(slot => slot?.cleanup?.()); },
  };
}

test('tool details obey their owner and report manual toggles without private disclosure state', t => {
  const changes = [], h = controlledTrace(value => changes.push(value)); t.after(h.close);
  let tree = h.render({}, false); assert.equal(tree.props.open, false);
  tree.props.onToggle({ currentTarget: { open: true } });
  assert.deepEqual(changes, [true]);
  assert.equal(h.render({}, false).props.open, false);
  assert.equal(h.render({ output: 'first\nsecond' }, true).props.open, true);
  assert.equal(h.render({ status: 'done', durationMs: 2000 }, true).props.open, true);
  h.render({}, true).props.onToggle({ currentTarget: { open: false } });
  assert.deepEqual(changes, [true, false]);
  assert.equal(h.render({ status: 'running', output: 'third' }, false).props.open, false);
  assert.equal(h.render({ status: 'error' }, false).props.open, false);
});

test('a completed relay keeps its real turn end after the folded receipt without adding copy actions', () => {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(require, module, module.exports);
  const ChatMessage = module.exports.default;
  const date = new Date(1800000000000).toISOString();
  const source = { id: 'reply', role: 'assistant', name: '示例', date, phase: 'done', text: '给副窗的正文', turn: { id: 'turn', startedAt: date, durationMs: 8000, mainWindowReplyTo: { id: 'relay', side: 'side' }, items: [{ id: 'text', type: 'text', text: '给副窗的正文', startedAt: date }] } };
  const relay = conversationMessageTimeline([source], { agents: { side: { displayName: '副窗' } } }).find(message => message.mainWindowReply);
  assert.ok(relay);
  const render = message => renderToStaticMarkup(React.createElement(ChatMessage, { message }));
  const html = render(relay);
  assert.equal(html.split('class="turn-total"').length - 1, 1);
  assert.match(html, />8s</);
  assert.ok(html.indexOf('class="turn-total"') > html.indexOf('main-window-message'));
  assert.equal(html.split('给副窗的正文').length - 1, 1);
  assert.doesNotMatch(html, /message-copy-button/);
  assert.doesNotMatch(render({ ...relay, phase: 'streaming' }), /class="turn-total/);
  assert.match(render({ ...relay, phase: 'incomplete' }), /turn-total is-incomplete/);
  assert.doesNotMatch(render({ ...relay, turn: { ...relay.turn, durationMs: undefined } }), /class="turn-total|>0s</);
  const withAction = renderToStaticMarkup(React.createElement(ChatMessage, { message: relay, roundAction: { round: { messageId: 1, turnId: 'turn', directMessage: false }, end: { turn: relay.turn, phase: relay.phase, relay: true, copyText: null } }, onRoundAction() {} }));
  assert.doesNotMatch(withAction, /message-tail/);
  assert.ok(withAction.indexOf('aria-label="撤回"') > withAction.indexOf('main-window-message'));
  assert.ok(withAction.indexOf('aria-label="撤回"') > withAction.indexOf('class="turn-total"'));
  const ordinary = render({ ...source, turn: { ...source.turn, mainWindowReplyTo: undefined } });
  assert.equal(ordinary.split('class="turn-total"').length - 1, 1);
  assert.match(ordinary, />8s</);
});
