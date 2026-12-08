import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const code = buildSync({
  stdin: { contents: "export { default as ChatMessage } from './Conversation.jsx'; export { OrdinaryConversation } from './ordinaryConversation.js';", resolveDir: fileURLToPath(new URL('../src', import.meta.url)), loader: 'js' },
  bundle: true, format: 'cjs', platform: 'node', external: ['react', 'react-dom'], loader: { '.css': 'empty' }, write: false,
}).outputFiles[0].text;
const module = { exports: {} };
vm.runInNewContext(code, { module, exports: module.exports, require, AbortController });
const { ChatMessage, OrdinaryConversation } = module.exports;
const roundAction = { round: { messageId: 1, turnId: 'background', clientMessageId: null, directMessage: false, after: 1 }, end: null };
const html = message => renderToStaticMarkup(React.createElement(OrdinaryConversation.Provider, { value: true },
  React.createElement(ChatMessage, { message: { id: 'opening', role: 'system', date: '2026-01-01T00:00:00.000Z', phase: 'done', ...message }, roundAction, onRoundAction() {} })));

for (const [name, message] of [
  ['DeliveryNotice', { delivery: 'group', text: '收到一条群消息' }],
  ['ConversationReceipt', { delivery: 'background', text: '开始一轮后台回话' }],
  ['MainWindowMessageRow received', { flow: { text: '收到副窗来信', mainWindowMessage: { phase: 'received', peerId: 'side' }, mainWindowPresentation: { peerName: '示例副窗' } } }],
  ['MainWindowMessageRow answer', { flow: { text: '主窗回话', mainWindowMessage: { phase: 'answer', peerId: 'main' }, mainWindowPresentation: { peerName: '示例主窗' } } }],
]) test(`${name} renders the same retract action after its no-reply opening`, () => {
  const rendered = html(message);
  assert.match(rendered, /aria-label="撤回"/);
  assert.doesNotMatch(rendered, /aria-label="重新生成"|回到输入框/);
  assert.ok(rendered.indexOf('round-actions') > rendered.indexOf(name === 'DeliveryNotice' ? 'delivery-notice' : 'main-window-message'));
});

for (const [name, message] of [
  ['separator', { separator: true, text: '新会话' }],
  ['command', { command: true, text: '/status' }],
  ['command output', { commandOutput: { command: '/status' }, text: '当前状态' }],
]) test(`${name} never acquires a round action from the notice early return`, () => {
  assert.doesNotMatch(html(message), /aria-label="撤回"|aria-label="重新生成"/);
});
