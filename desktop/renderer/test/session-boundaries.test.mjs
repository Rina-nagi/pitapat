import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { controlLoader } from './control-fixture.mjs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { fromHistory, historyMessages, reconcileHistory, applyAgentEvent } from '../src/messages.js';
const row = (number, id = `local-${number}`, ts = '2026-01-01T00:00:00.000Z') => ({ role: 'system', content: 'session-separator', ts, metadata: JSON.stringify({ type: 'session-start', localSessionId: id, sessionNumber: number }) });
const event = (number, id = `local-${number}`) => ({ type: 'session', reason: 'new', localSessionId: id, sessionId: 'supplier-id', sessionNumber: number });
const deliveryText = delivery => ({ group: '收到一条群消息', lifetick: '——lifetick——', watch: '——盯梢——' })[delivery];
const deliveryRow = (delivery, ts = '2026-01-01T00:00:00.000Z') => ({
  role: 'system', content: deliveryText(delivery), ts,
  metadata: JSON.stringify({ type: 'delivery', delivery, localSessionId: 'local-1' }),
});
const deliveryEvent = (delivery, ts = '2026-01-01T00:00:00.000Z') => ({
  type: 'delivery', delivery, text: deliveryText(delivery), ts,
});
const room = messages => ({ id: 'one', messages, active: null, context: { tokens: 5 } });

test('persisted system boundaries render as numbered dividers; ordinary messages cannot impersonate them', () => {
  const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
  const code = buildSync({ entryPoints: [fileURLToPath(new URL('../src/Conversation.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: controlLoader }).outputFiles[0].text;
  const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, require });
  for (const number of [1, 2, 37]) {
    const message = fromHistory(row(number), 'One'); assert.equal(message.separator, true); assert.equal(message.text, `#${number} · 新会话`);
    const html = renderToStaticMarkup(React.createElement(module.exports.default, { message }));
    assert.match(html, new RegExp(`session-separator.*#${number}`)); assert.doesNotMatch(html, /class="[^"]*\bchat-message\b|message-identity|session-separator<\/p>/);
  }
  for (const ordinary of [{ ...row(1), role: 'user' }, { ...row(1), metadata: '{}' }, { ...row(1), metadata: 'broken json' }]) {
    const message = fromHistory(ordinary, 'One'); assert.equal(message.separator, undefined); assert.equal(message.text, 'session-separator');
  }
  for (const invalid of [0, -1, '1', null, 1.5]) assert.equal(fromHistory(row(invalid), 'One').separator, undefined);
});

test('live boundary and persisted history converge to one divider, including repeated and late events', () => {
  let current = applyAgentEvent(room([]), event(1)); assert.equal(current.messages[0].text, '#1 · 新会话'); assert.equal(current.context, null);
  current = applyAgentEvent(current, event(1)); assert.equal(current.messages.length, 1);
  const rows = [row(1), { role: 'assistant', content: 'Hello', ts: '2026-01-01T00:00:01Z' }];
  current.messages = reconcileHistory(rows, current.messages, 'One'); assert.equal(current.messages.length, 2); assert.equal(current.messages[0].text, '#1 · 新会话');
  current = applyAgentEvent(current, event(1)); assert.equal(current.messages.length, 2);
  current.messages = reconcileHistory(rows, current.messages, 'One'); assert.equal(current.messages.length, 2);
  for (const extra of [{ type: 'session', reason: 'new', localSessionId: 'local-1', sessionId: 'new-vendor-id' }, { type: 'session', reason: 'reset' }, { type: 'session', reason: 'runner-change' }, { type: 'seat' }]) current = applyAgentEvent(current, extra);
  assert.equal(current.messages.filter(m => m.separator).length, 1);
});

test('switching back is a new numbered segment even with the same local ID, and equal timestamps retain distinct keys', () => {
  const rows = [row(1, 'local-a'), row(2, 'local-b'), row(3, 'local-a')];
  assert.equal(new Set(historyMessages(rows, 'One').map(m => m.id)).size, 3);
  let current = room(historyMessages(rows.slice(0, 2), 'One'));
  current = applyAgentEvent(current, { ...event(3, 'local-a'), reason: 'switch' });
  current.messages = reconcileHistory(rows, current.messages, 'One');
  assert.deepEqual(current.messages.map(m => m.text), ['#1 · 新会话', '#2 · 新会话', '#3 · 新会话']);
  const ordinary = { role: 'system', content: '#3', ts: '2026-01-01T00:00:01Z' };
  assert.equal(reconcileHistory([...rows, ordinary], current.messages, 'One').length, 4);
});

 test('wash boundaries keep their label through live/history reconciliation', () => {
  const live = { ...event(2), reason: 'wash' };
  let current = applyAgentEvent(room([]), live);
  assert.equal(current.messages[0].text, '#2 · 洗脸完成');
  const persisted = row(2);
  persisted.metadata = JSON.stringify({ ...JSON.parse(persisted.metadata), reason: 'wash' });
  current.messages = reconcileHistory([persisted], current.messages, 'One');
  assert.equal(current.messages.length, 1);
  assert.equal(current.messages[0].text, '#2 · 洗脸完成');
});

test('delivery markers render as small system text and live history converges to one row', () => {
  const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
  const code = buildSync({ entryPoints: [fileURLToPath(new URL('../src/Conversation.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: controlLoader }).outputFiles[0].text;
  const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, require });

  for (const delivery of ['group', 'lifetick', 'watch']) {
    const persisted = fromHistory(deliveryRow(delivery), 'One');
    assert.equal(persisted.delivery, delivery);
    const html = renderToStaticMarkup(React.createElement(module.exports.default, { message: persisted }));
    assert.match(html, /delivery-notice/);
    if (delivery === 'watch') assert.match(html, /——盯梢——/);
    assert.doesNotMatch(html, /class="[^"]*\bchat-message\b|message-identity|<article/);

    let current = applyAgentEvent(room([]), deliveryEvent(delivery));
    assert.equal(current.messages.length, 1);
    current.messages = reconcileHistory([deliveryRow(delivery)], current.messages, 'One');
    assert.equal(current.messages.length, 1);
    assert.equal(current.messages[0].delivery, delivery);
  }
});

test('two delivery turns in the same millisecond remain two history rows', () => {
  const ts = '2026-01-01T00:00:00.000Z';
  let current = applyAgentEvent(room([]), deliveryEvent('group', ts));
  current = applyAgentEvent(current, deliveryEvent('group', ts));
  assert.equal(current.messages.length, 2);
  current.messages = reconcileHistory([
    deliveryRow('group', ts), deliveryRow('group', ts),
  ], current.messages, 'One');
  assert.equal(current.messages.length, 2);
  assert.equal(new Set(current.messages.map(message => message.id)).size, 2);
  assert.ok(current.messages.every(message => message.delivery === 'group'));
});

test('an older history snapshot cannot consume a newer live delivery marker', () => {
  const oldTs = '2026-01-01T00:00:00.000Z';
  const newTs = '2026-01-01T00:05:00.000Z';
  let current = applyAgentEvent(room([]), deliveryEvent('group', newTs));
  current.messages = reconcileHistory([deliveryRow('group', oldTs)], current.messages, 'One');
  assert.deepEqual(current.messages.map(message => message.date), [oldTs, newTs]);
  assert.ok(current.messages.every(message => message.delivery === 'group'));
});
