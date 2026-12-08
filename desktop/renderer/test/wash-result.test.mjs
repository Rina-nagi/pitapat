import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyAgentEvent, historyMessages, reconcileHistory } from '../src/messages.js';
import messageTimeline from '../src/messageTimeline.js';
import messageCopyText from '../src/messageCopyText.js';
import boardRows from '../src/boardRows.js';
import { themeEnvironment } from './theme-environment.mjs';

const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
function component(file) {
  const code = buildSync({ stdin: { contents: `export { default } from './${file}'; export { OrdinaryConversation } from './ordinaryConversation.js'; export { default as WashNotice } from './WashNotice.jsx';`, resolveDir: fileURLToPath(new URL('../src/', import.meta.url)), loader: 'jsx' }, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(code, { ...themeEnvironment, module, exports: module.exports, require, setTimeout, clearTimeout });
  return module.exports;
}
const chatSurface = component('Conversation.jsx'), boardSurface = component('TerminalBoard.jsx');
const ChatMessage = chatSurface.default, TerminalBoard = boardSurface.default;
const WashNotice = component('WashNotice.jsx').default;
const room = () => ({ id: 'one', state: 'idle', messages: [], active: null });
const wash = (live, phase, fields = {}) => applyAgentEvent(live, { type: 'wash', phase, locked: true, reason: 'forge_failed', text: '连接断开，暂时无法确认洗脸结果。', ...fields });
const renderNotice = props => renderToStaticMarkup(React.createElement(WashNotice, props));
const renderChat = (live, washLocked) => renderToStaticMarkup(React.createElement(React.Fragment, null,
  ...messageTimeline(live.messages).map(message => React.createElement(ChatMessage, { key: message.id, message, washLocked })),
  live.wash?.phase === 'start' && React.createElement(WashNotice, { wash: live.wash })));
const renderBoard = (live, washLocked) => renderToStaticMarkup(React.createElement(TerminalBoard, {
  name: '测试鼠', agent: { washLocked }, room: live, messages: messageTimeline(live.messages), value: '', onChange() {}, onSend() {},
}));

for (const phase of ['skipped', 'fallback', 'done', 'prewrite_failed', 'unknown']) test(`${phase}: finished wash stays before later messages in both rendered surfaces`, () => {
  let live = wash(room(), phase);
  const result = live.messages[0];
  assert.equal(result.washResult.phase, phase);
  assert.equal(live.wash, null);
  assert.equal(messageCopyText(result), null);
  assert.equal(boardRows(result)[0].wash, result.washResult);
  live = applyAgentEvent(live, { type: 'chunk', text: '后来的一条新消息' });
  live = applyAgentEvent(live, { type: 'reply', text: '后来的一条新消息' });
  const later = live.messages.at(-1);
  assert.equal(later.text, '后来的一条新消息');
  for (const render of [renderChat, renderBoard]) {
    const html = render(live, true);
    assert.equal(html.split(result.washResult.text).length - 1, 1);
    assert.ok(html.includes(later.id), html);
    assert.ok(html.indexOf(result.washResult.text) < html.indexOf(later.id), html);
  }
});

for (const phase of ['skipped', 'prewrite_failed']) test(`${phase}: lock wording follows live washLocked, never the event locked flag`, () => {
  const live = wash(room(), phase);
  for (const render of [renderChat, renderBoard]) {
    assert.match(render(live, true), /窗口锁住了/);
    for (const value of [false, undefined, null, 'true']) {
      const html = render(live, value);
      assert.doesNotMatch(html, /窗口锁住了|正在让它自己写交接/);
      assert.match(html, /没成（新会话没建成）/);
    }
  }
  const unlockedEvent = wash(room(), phase, { locked: false });
  assert.match(renderChat(unlockedEvent, true), /窗口锁住了/);
  assert.match(renderBoard(unlockedEvent, true), /窗口锁住了/);
  const switched = applyAgentEvent(live, { type: 'session', reason: 'new', localSessionId: 'new', sessionNumber: 2 });
  assert.doesNotMatch(renderChat(switched, false), /窗口锁住了/);
  assert.match(renderChat(switched, false), /新会话没建成/);
});

for (const phase of ['start', 'rewrite']) test(`${phase}: in-progress stays at bottom and done removes it`, () => {
  let live = applyAgentEvent(room(), { type: 'chunk', text: '洗之前的一条消息' });
  live = applyAgentEvent(live, { type: 'reply', text: '洗之前的一条消息' });
  live = wash(live, phase);
  assert.equal(live.wash.phase, 'start');
  const progress = live.wash.text;
  for (const render of [renderChat, renderBoard]) {
    const html = render(live, false);
    assert.equal(live.messages[0].text, '洗之前的一条消息');
    assert.ok(html.includes(live.messages[0].id), html);
    assert.ok(html.indexOf(progress) > html.indexOf(live.messages[0].id));
  }
  live = wash(live, 'done');
  for (const render of [renderChat, renderBoard]) {
    const html = render(live, false);
    assert.ok(!html.includes(progress));
    assert.match(html, /洗脸完成/);
  }
});

test('only an automatic start gets the ordinary-chat alignment marker, never manual wash or rewriting', () => {
  for (const [phase, auto, centered] of [['start', true, true], ['start', false, false], ['rewrite', true, false], ['rewrite', false, false]]) {
    const live = wash(room(), phase, { auto });
    assert.equal(live.wash.phase, 'start');
    assert.equal(live.wash.sourcePhase, phase);
    assert.equal(/\bis-auto-start\b/.test(renderNotice({ wash: live.wash })), centered, `${phase}, auto=${auto}`);
    assert.doesNotMatch(renderBoard(live, false), /is-auto-start/);
  }
});

for (const sameTime of [false, true]) test(`history refresh preserves result identity and its place, same timestamp=${sameTime}`, () => {
  const date = offset => new Date(1800000000000 + (sameTime ? 0 : offset)).toISOString();
  const before = { role: 'user', content: '前面的消息', ts: date(0) }, after = { role: 'user', content: '后面的消息', ts: date(20) };
  let live = { ...room(), messages: historyMessages([before], 'one') };
  live = wash(live, 'skipped', { ts: date(10) });
  const result = live.messages.at(-1);
  live.messages.push({ id: 'live-after', role: 'user', text: after.content, date: after.ts, phase: 'done' });
  for (let i = 0; i < 3; i++) {
    live.messages = reconcileHistory([before, after], live.messages, 'one');
    assert.deepEqual(live.messages.map(message => message.washResult ? 'wash' : message.text), ['前面的消息', 'wash', '后面的消息']);
    assert.equal(live.messages.filter(message => message.washResult).length, 1);
    assert.equal(live.messages[1].id, result.id);
    assert.equal(live.messages[1].date, result.date);
  }
});

test('wash tie placement keeps previously unseen history rows in server order', () => {
  const date = new Date().toISOString();
  const rows = ['未见的旧消息', '已见的前一条', '已见的后一条'].map(content => ({ role: 'user', content, ts: date }));
  const current = historyMessages(rows.slice(1), 'one');
  const live = wash({ ...room(), messages: current.slice(0, 1) }, 'skipped', { ts: date });
  live.messages.push(current[1]);
  const merged = reconcileHistory(rows, live.messages, 'one');
  assert.deepEqual(merged.map(message => message.washResult ? 'wash' : message.text), ['未见的旧消息', '已见的前一条', 'wash', '已见的后一条']);
});

test('same-millisecond wash result stays after the earlier reply in the final timeline', () => {
  const date = new Date().toISOString();
  const earlier = { id: 'earlier', role: 'assistant', text: '先来的回复', phase: 'done', date,
    turn: { id: 'turn', startedAt: date, items: [{ type: 'text', id: 'text', text: '先来的回复', startedAt: date }] } };
  let live = wash({ ...room(), messages: [earlier] }, 'skipped', { ts: date });
  const result = live.messages.at(-1);
  assert.deepEqual(messageTimeline(live.messages).map(message => message.id), ['earlier', result.id]);
  for (const render of [renderChat, renderBoard]) {
    const html = render(live, false);
    assert.ok(html.indexOf('earlier') < html.indexOf(result.washResult.text), html);
  }
  assert.equal(messageTimeline([result, earlier])[0].id, result.id);
  earlier.turn.items.push({ type: 'text', id: 'later', text: '后来的回复', startedAt: new Date(Date.parse(date) + 1).toISOString() });
  assert.deepEqual(messageTimeline(live.messages).map(message => message.washResult ? 'wash' : message.turn.items[0].id), ['text', 'wash', 'later']);
});

test('unknown result does not release an in-flight session action', () => {
  const live = wash({ ...room(), sessionPending: true }, 'unknown');
  assert.equal(live.sessionPending, true);
  assert.equal(live.wash, null);
});

test('unknown result remains at its original time when a real result arrives later', () => {
  let live = wash(wash(room(), 'start'), 'unknown');
  const unknown = live.messages[0];
  live = applyAgentEvent(live, { type: 'reply', text: '重新连上了' });
  live = wash(live, 'fallback');
  assert.equal(live.messages[0], unknown);
  assert.deepEqual(live.messages.map(message => message.washResult?.phase || 'reply'), ['unknown', 'reply', 'fallback']);
  assert.equal(live.wash, null);
});

test('ordinary automatic wash uses the session separator and suppresses only its transient success', () => {
  const render = live => renderToStaticMarkup(React.createElement(chatSurface.OrdinaryConversation.Provider, { value: true },
    ...messageTimeline(live.messages).map(message => React.createElement(ChatMessage, { key: message.id, message })),
    live.wash && React.createElement(chatSurface.WashNotice, { wash: live.wash })));
  let live = wash(room(), 'start', { auto: true });
  assert.match(render(live), /class="session-separator"[^>]*>— 自动洗脸中… —</);
  live = applyAgentEvent(live, { type: 'session', reason: 'wash', localSessionId: 'new', sessionNumber: 2 });
  live = wash(live, 'done', { auto: true });
  const html = render(live);
  assert.doesNotMatch(html, /自动洗脸完成/);
  assert.equal(html.split('洗脸完成').length - 1, 1);
  assert.match(html, /— #2 · 洗脸完成 —/);
  assert.match(renderBoard(live, false), /自动洗脸完成/);
  assert.match(render(wash(room(), 'done', { auto: false })), /洗脸完成/);
  for (const phase of ['rewrite', 'skipped', 'prewrite_failed', 'fallback', 'unknown']) {
    const result = wash(room(), phase, { auto: true });
    assert.ok(render(result).includes((result.wash || result.messages[0].washResult).text));
  }
});

test('done expires from occurrence time in both surfaces and keeps the persisted session separator', () => {
  let live = applyAgentEvent(room(), { type: 'session', reason: 'wash', localSessionId: 'new', sessionNumber: 2 });
  live = wash(live, 'done', { ts: new Date(Date.now() - 5000).toISOString() });
  for (const render of [renderChat, renderBoard]) {
    const html = render(live, false);
    assert.equal(html.split('洗脸完成').length - 1, 1);
    assert.match(html, /#2/);
  }
  assert.equal(renderNotice({ wash: live.messages.at(-1).washResult }), '');
});
