import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { themeEnvironment } from './theme-environment.mjs';
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
function load(file) {
  const code = buildSync({ entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(code, { ...themeEnvironment, module, exports: module.exports, require });
  return module.exports;
}
const { default: Header, GroupMembers } = load('ConversationHeader.jsx');
const { default: ChatMessage } = load('Conversation.jsx');
const { default: GroupConversation } = load('GroupConversation.jsx');
const { default: LoginExpiryBanner, loginAge } = load('LoginExpiryBanner.jsx');
const html = (Component, props) => renderToStaticMarkup(React.createElement(Component, Component === Header ? { presentation: { name: props.name, thread: undefined }, ...props } : props));

test('private header puts a plain portrait and state badge in one wrapper; avatars change in settings', () => {
  const markup = html(Header, { name: 'Example', avatar: './assets/terminal-mouse.png', status: 'busy' });
  assert.match(markup, /avatar-status compact"><img class="avatar-image" src="\.\/assets\/terminal-mouse\.png"/);
  assert.doesNotMatch(markup, /更换Example的头像|avatar-pencil/);
  assert.match(markup, /avatar-status-badge.*status-dot working/);
  assert.doesNotMatch(markup, /class="conversation-(?:state|device|thread)"|caption-divider/);
  assert.match(markup, /class="conversation-name" aria-description="Example"/);
  const side = html(Header, { name: 'Example · Long work line', presentation: { name: 'Example', thread: 'Long work line' }, status: 'idle' });
  assert.match(side, /aria-description="Example · Long work line"/);
  assert.doesNotMatch(side, />Long work line<|conversation-thread/);
});

test('private header shows quota reset or human review reason and preserves null markup', () => {
  const props = { name: 'Example', status: 'stopped' };
  const releaseAt = new Date(2026, 10, 12, 4, 51).toISOString();
  for (const [humanReviewHold, label] of [[null, ''], [{ reason: 'quota', releaseAt }, '额度用完 · 11/12 04:51重置'], [{ reason: 'cybersecurity' }, '被判停着 · 等你处理'], [{ reason: 'session_rejected' }, '会话被拒 · 要换会话']]) {
    const markup = html(Header, { ...props, humanReviewHold });
    if (label) { assert.ok(markup.includes(label)); assert.match(markup, /class="human-review-hold-label"/); }
    else { assert.doesNotMatch(markup, /human-review-hold-label/); assert.equal(markup, html(Header, props)); }
  }
});

test('five members keep distinct windows and model labels even with equal names', () => {
  const agents = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`window-${i}`, { displayName: 'Example', state: 'idle', model: i === 0 ? 'model-A' : 'model-B' }]));
  const markup = html(GroupMembers, { agents, connected: true });
  assert.equal((markup.match(/data-member=/g) || []).length, 5);
  assert.match(markup, /model-A/); assert.match(markup, /model-B/);
  assert.match(markup, /window-1/); assert.match(markup, /window-4/);
  const disconnected = html(GroupMembers, { agents, connected: false });
  assert.doesNotMatch(disconnected, /status-dot idle/);
  assert.match(disconnected, /Unknown/);
});

test('group rendering includes text and order cards, suppressing traces and tool-only rows', () => {
  const messages = [
    { id: 'text', role: 'assistant', text: 'Visible answer', name: 'Example', traces: [{ id: 't', label: 'Hidden trace', output: 'Secret output' }] },
    { id: 'tool', role: 'assistant', text: '', name: 'Empty shell', traces: [{ id: 't2', label: 'Tool-only trace' }] },
    { id: 'card', orderCard: { id: 'DEMO-001', title: 'Review UI', status: 'submitted' } },
  ];
  const markup = html(GroupConversation, { messages });
  assert.match(markup, /Visible answer/); assert.match(markup, /工单 DEMO-001/); assert.match(markup, /待审核/);
  assert.doesNotMatch(markup, /Hidden trace|Secret output|Empty shell|Tool-only trace|trace-block/);
});


test('connection and model failures keep the red status dot and distinct accessible labels', () => {
  for (const [status, label] of [['error', 'Error · 连接中断'], ['model-error', 'Error · 模型报错']]) {
    const header = html(Header, { name: 'Example', status });
    assert.match(header, /status-dot failed/);
    assert.ok(header.includes(`aria-label="${label}"`));
  }
});

test('login expiry is a red shared status and overrides a stopped or busy window', () => {
  const privateHeader = html(Header, { name: 'Example', status: 'login-required' });
  assert.match(privateHeader, /status-dot failed/); assert.match(privateHeader, /要重新登录/);
  const groupHeader = html(GroupMembers, { agents: { one: { displayName: 'Example', state: 'busy', login: { needed: true } } }, connected: true });
  assert.match(groupHeader, /要重新登录/); assert.doesNotMatch(groupHeader, /Working/);
});

test('a model retry stuck at three reads Error in both headers instead of Working', () => {
  const stuck = { displayName: 'Example', state: 'busy', activity: { phase: 'retrying', attempt: 3, maxAttempts: 4 } };
  const groupHeader = html(GroupMembers, { agents: { one: stuck }, connected: true });
  assert.match(groupHeader, /Error · 连模型卡住了/); assert.doesNotMatch(groupHeader, /Working/);
  const privateHeader = html(Header, { name: 'Example', status: 'stuck' });
  assert.match(privateHeader, /status-dot failed/); assert.match(privateHeader, /Error · 连模型卡住了/);
});

test('shared login banner carries age, backend words and desktop or phone action', () => {
  assert.equal(loginAge('2026-10-23T10:00:00Z', Date.parse('2026-10-23T10:07:00Z')), '7 分钟');
  const login = { needed: true, since: '2026-10-23T10:00:00Z', message: '后台原话' };
  const desktop = html(LoginExpiryBanner, { name: 'Example', login, canRelogin: true, onRelogin() {} });
  assert.match(desktop, /Example 要重新登录/); assert.match(desktop, /后台原话/); assert.match(desktop, />重新登录</);
  const mobile = html(LoginExpiryBanner, { name: 'Example', login, mobile: true });
  assert.match(mobile, /回电脑上重新登录/); assert.doesNotMatch(mobile, /<button/);
  assert.equal(html(LoginExpiryBanner, { name: 'Example', login: null }), '');
});

test('the same banner carries the model failure message unless the window must log in again', () => {
  const modelFailure = { message: 'stopReason: length', at: '2026-11-21T06:28:00Z' };
  for (const mobile of [false, true]) {
    const failure = html(LoginExpiryBanner, { name: 'Example', login: null, modelFailure, mobile });
    assert.match(failure, /Example 模型报错/); assert.match(failure, /stopReason: length/); assert.doesNotMatch(failure, /<button|重新登录/);
  }
  const login = html(LoginExpiryBanner, { name: 'Example', login: { needed: true, since: '2026-10-23T10:00:00Z', message: '后台原话' }, modelFailure, canRelogin: true, onRelogin() {} });
  assert.match(login, /Example 要重新登录/); assert.doesNotMatch(login, /模型报错|stopReason/);
  assert.equal(html(LoginExpiryBanner, { name: 'Example', login: null, modelFailure: null }), '');
});

test('conversation user row says it is held for login instead of waiting on the model', () => {
  const markup = html(ChatMessage, { message: { id: 'held', role: 'user', name: 'You', text: '稍后递', date: '2026-10-23T10:00:00Z', loginHeld: true } });
  assert.match(markup, /攒着，登录好了一起递/); assert.doesNotMatch(markup, /插话中|waiting_model|等模型/);
});

test('private and group headers label a tool approval wait instead of an unknown state', () => {
  const privateHeader = html(Header, { name: 'Example', status: 'waiting_approval' });
  assert.match(privateHeader, /Needs approval/); assert.doesNotMatch(privateHeader, /Unknown/);
  const groupHeader = html(GroupMembers, { agents: { one: { displayName: 'Example', state: 'waiting_approval' } }, connected: true });
  assert.match(groupHeader, /Needs approval/); assert.doesNotMatch(groupHeader, /Unknown/);
});
