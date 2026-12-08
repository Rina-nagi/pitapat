import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { controlLoader } from './control-fixture.mjs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { applyAgentEvent, finishTurn, reconcileHistory } from '../src/messages.js';
const room = () => ({ id: 'pi', state: 'busy', messages: [], active: null });
const event = (phase, values = {}) => ({ type: 'compaction', phase, reason: 'threshold', ...values });

test('compaction updates one system entry in place and retains each completed occurrence', () => {
  let live = applyAgentEvent(room(), event('start'));
  assert.equal(live.messages.length, 1);
  const id = live.messages[0].id;
  assert.equal(live.messages[0].role, 'system');
  assert.equal(live.messages[0].compaction.phase, 'start');
  live = applyAgentEvent(live, event('start'));
  assert.equal(live.messages.length, 1);
  live = applyAgentEvent(live, event('end', { ok: true, count: 1, tokensBefore: 90000, tokensAfter: 17000 }));
  assert.equal(live.messages.length, 1); assert.equal(live.messages[0].id, id);
  assert.equal(live.messages[0].compaction.phase, 'done'); assert.equal(live.messages[0].compaction.count, 1);
  live = applyAgentEvent(live, event('start'));
  live = applyAgentEvent(live, event('end', { ok: false, count: 1, tokensBefore: null, tokensAfter: null }));
  assert.equal(live.messages.length, 2); assert.equal(live.messages[1].compaction.phase, 'failed');
  assert.notEqual(live.messages[1].id, id);
});

test('backend compaction identity and timestamps survive live settlement and history reconciliation', () => {
  const startedAt = '2026-01-01T00:00:05.000Z', endedAt = '2026-01-01T00:00:08.000Z';
  let live = applyAgentEvent(room(), event('start', { id: 'compact-one', ts: startedAt }));
  assert.equal(live.messages[0].date, startedAt);
  assert.equal(live.messages[0].compaction.id, 'compact-one');
  live = applyAgentEvent(live, event('end', { id: 'compact-one', ts: endedAt, startedAt, ok: true, count: 2, tokensBefore: 90000, tokensAfter: 17000 }));
  assert.equal(live.messages[0].date, startedAt);
  assert.equal(live.messages[0].compaction.endedAt, endedAt);
  const row = { role: 'system', content: '压缩完 · 第 2 次', ts: startedAt, metadata: JSON.stringify({
    sender: 'system', type: 'compaction', id: 'compact-one', ok: true, count: 2, reason: 'threshold',
    tokensBefore: 90000, tokensAfter: 17000, startedAt, endedAt, localSessionId: 'session-one',
  }) };
  const reconciled = reconcileHistory([row], live.messages, 'pi');
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].compaction.id, 'compact-one');
  assert.equal(reconciled[0].compaction.phase, 'done');
  assert.equal(reconciled[0].date, startedAt);
  assert.ok(reconciled[0].savedKey);
  let raced = applyAgentEvent(room(), event('start', { id: 'compact-one', ts: startedAt }));
  const activeId = raced.compactionId;
  raced = { ...raced, messages: reconcileHistory([row], raced.messages, 'pi') };
  raced = { ...raced, messages: reconcileHistory([row], raced.messages, 'pi') };
  assert.equal(raced.messages[0].id, activeId);
  raced = applyAgentEvent(raced, event('end', { id: 'compact-one', ts: endedAt, startedAt, ok: true, count: 2 }));
  assert.equal(raced.messages.length, 1);
  assert.equal(raced.messages[0].compaction.phase, 'done');
});

test('session and self-compaction notices use the backend event clock', () => {
  const sessionAt = '2026-01-01T00:00:09.000Z', noticeAt = '2026-01-01T00:00:10.000Z';
  let live = applyAgentEvent(room(), { type: 'session', reason: 'new', sessionNumber: 2, localSessionId: 'session-two', ts: sessionAt });
  assert.equal(live.messages[0].date, sessionAt);
  live = applyAgentEvent(live, { type: 'self-compaction', phase: 'remind', reason: 'empty_response', ts: noticeAt });
  assert.equal(live.messages[1].date, noticeAt);
});

test('history reconciliation preserves transient compaction rows at their original position', () => {
  const first = { role: 'assistant', content: 'before', ts: '2026-01-01T00:00:00Z' };
  let live = { ...room(), messages: reconcileHistory([first], [], 'pi') };
  live = applyAgentEvent(live, event('start'));
  const id = live.messages[1].id;
  const later = { role: 'assistant', content: 'after', ts: '2099-01-01T00:00:00Z' };
  const saved = reconcileHistory([first, later, { role: 'system', content: '', ts: '2099-01-01T00:00:01Z' }], live.messages, 'pi');
  assert.equal(saved.length, 4); assert.equal(saved[1].id, id);
  assert.equal(saved.filter(m => m.compaction).length, 1);
  assert.deepEqual(reconcileHistory([first, later], saved.filter(m => m.text !== '' || m.compaction), 'pi').filter(m => m.compaction), [live.messages[1]]);
});

test('interrupted compaction becomes unknown and session changes cannot settle an old notice', () => {
  let live = applyAgentEvent(room(), event('start'));
  live = finishTurn(live, 'incomplete', true);
  assert.equal(live.messages[0].compaction.phase, 'unknown');
  live = applyAgentEvent(live, event('end', { ok: true, count: 1 }));
  assert.equal(live.messages.length, 1); assert.equal(live.messages[0].compaction.phase, 'done');
  live = applyAgentEvent(live, event('start'));
  live = applyAgentEvent(live, { type: 'session', reason: 'switch' });
  assert.equal(live.messages[1].compaction.phase, 'unknown');
  live = applyAgentEvent(live, event('end', { ok: true, count: 1 }));
  assert.equal(live.messages.length, 3); assert.equal(live.messages[1].compaction.phase, 'unknown');
});

test('compaction renders as a system notice, handles unknown token counts and null usage', () => {
  const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
  const load = file => {
    const code = buildSync({ entryPoints: [fileURLToPath(new URL('../src/' + file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: controlLoader }).outputFiles[0].text;
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, require }); return module.exports.default;
  };
  const ChatMessage = load('Conversation.jsx'), Usage = load('Usage.jsx');
  for (const [input, expected] of [
    [event('start'), /正在压缩/],
    [event('end', { ok: true, count: 3, tokensBefore: 90000, tokensAfter: 17000 }), /第 3 次.*90,000.*17,000/],
    [event('end', { ok: false }), /压缩未完成/],
    [{ type: 'self-compaction', phase: 'rewrite', reason: 'missing_details' }, /压缩块没写好（缺少「## 手上的事·详情」），正在让它重写/],
    [{ type: 'self-compaction', phase: 'remind', reason: 'empty_response' }, /压缩块还没写，又提醒了一次/],
    [{ type: 'self-compaction', phase: 'fallback', reason: 'request_shrunk' }, /这一块是缩短以后写的/],
    [{ type: 'self-compaction', phase: 'fallback', reason: 'request_failed' }, /这次没用上小机写的压缩块，是 pi 自己压的（请求没发出去）/],
  ]) {
    const message = applyAgentEvent(room(), input).messages[0];
    const html = renderToStaticMarkup(React.createElement(ChatMessage, { message }));
    assert.match(html, expected); assert.match(html, /role="status"/); assert.doesNotMatch(html, /class="[^"]*\bchat-message\b|message-identity/);
  }
  const onlyCount = applyAgentEvent(room(), event('end', { ok: true, count: 2, tokensBefore: null, tokensAfter: null })).messages[0];
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(ChatMessage, { message: onlyCount })), /tokens|→/);
  const usage = renderToStaticMarkup(React.createElement(Usage, { context: { tokens: null, window: 200000 } }));
  assert.match(usage, /Context: —\/200k/); assert.doesNotMatch(usage, /Context: 0/);
});

test('self-compaction notices keep each event and explain unknown or missing reasons', () => {
  let live = room();
  for (const reason of ['unknown_reason', 'no_file', undefined]) {
    live = applyAgentEvent(live, {
      type: 'self-compaction', phase: 'fallback', ...(reason ? { reason } : {}),
    });
  }
  assert.equal(live.messages.length, 3);
  assert.deepEqual(live.messages.map(message => message.compaction.text), [
    '这次没用上小机写的压缩块，是 pi 自己压的（出了点问题）',
    '这次没用上小机写的压缩块，是 pi 自己压的（出了点问题）',
    '这次没用上小机写的压缩块，是 pi 自己压的（出了点问题）',
  ]);
});

test('self-compaction fallback reasons use plain-language text', () => {
  const labels = new Map([
    ['overflow', '这一轮装不下了'],
    ['request_too_large', '上下文太满，写不下'],
    ['aborted', '被打断了'],
    ['empty_response', '模型没有返回文字'],
    ['request_failed', '请求没发出去'],
    ['truncated', '写到一半被截断'],
    ['non_text_response', '模型返回了工具调用或其它非文本内容'],
    ['missing_details', '缺少「## 手上的事·详情」'],
    ['empty_summary', '「## 手上的事·详情」前面是空的'],
    ['session_unavailable', '找不到这一窗的记录'],
    ['self_compaction_unavailable', '模板或文件不可用'],
    ['extension_unavailable', '扩展出了点问题'],
  ]);
  for (const [reason, text] of labels) {
    const message = applyAgentEvent(room(), { type: 'self-compaction', phase: 'fallback', reason }).messages[0];
    assert.equal(message.compaction.text, `这次没用上小机写的压缩块，是 pi 自己压的（${text}）`, reason);
  }
});

test('process exit interrupts compaction while idle polls and approval holds preserve it', () => {
  for (const terminal of ['error', 'stopped']) {
    let live = applyAgentEvent(room(), event('start'));
    const id = live.compactionId;
    for (const state of ['idle', 'waiting_approval', 'busy']) {
      live = applyAgentEvent(live, { type: 'state', state });
      assert.equal(live.messages[0].compaction.phase, 'start', `${state} is not evidence of process exit`);
    }
    live = applyAgentEvent(live, { type: 'state', state: terminal });
    assert.equal(live.messages[0].compaction.phase, 'unknown');
    for (const state of ['starting', 'idle']) live = applyAgentEvent(live, { type: 'state', state });
    live.messages = reconcileHistory([], live.messages, 'pi');
    assert.equal(live.messages[0].id, id);
    assert.equal(live.messages[0].compaction.phase, 'unknown');
    live = applyAgentEvent(live, event('start'));
    live = applyAgentEvent(live, event('end', { ok: true, count: 1 }));
    assert.equal(live.messages.length, 2);
    assert.equal(live.messages[0].compaction.phase, 'unknown');
    assert.equal(live.messages[1].compaction.phase, 'done');
  }
});
