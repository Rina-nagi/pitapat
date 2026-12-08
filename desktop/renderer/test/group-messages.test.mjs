import test from 'node:test';
import assert from 'node:assert/strict';
import { groupHistoryMessages, visibleGroupMessages } from '../src/groupMessages.js';
import { avatarInitial } from './avatar-initial.mjs';
import { installThemeEnvironment } from './theme-environment.mjs';

installThemeEnvironment();

const card = { type: 'order_card', order_id: 'DEMO-001', title: 'A real event', from_status: 'assigned', to_status: 'in_progress', actor: 'frontend', assignee: 'frontend', comment: 'Started' };
const row = (content, metadata, role = 'system') => ({ content, metadata, role, ts: '2026-09-25T00:00:00Z' });

test('group history only renders explicitly marked order events as cards', () => {
  const messages = groupHistoryMessages([
    row(JSON.stringify(card), JSON.stringify({ type: 'order_card', sender: 'system' })),
    row(JSON.stringify(card), { sender: 'frontend' }, 'assistant'),
    row('next', null, 'assistant'),
  ]);
  assert.equal(messages[0].orderCard.id, 'DEMO-001');
  assert.equal(messages[0].orderCard.status, 'in_progress');
  assert.equal(messages[0].orderCard.comment, 'Started');
  assert.equal(messages[1].orderCard, undefined);
  assert.equal(messages[1].text, JSON.stringify(card));
  assert.equal(messages[2].text, 'next');
});

test('tool events and empty rows vanish; text mentioning tools and human messages remain', () => {
  const messages = groupHistoryMessages([
    row('private tool output', { type: 'tool' }, 'assistant'),
    row('another tool output', {}, 'tool'),
    row('   ', {}, 'assistant'),
    row('I used a tool to fix it.', { sender: 'frontend', displayName: 'New name' }, 'assistant'),
    row('Please review', { sender: 'human' }, 'user'),
    row('Task assigned', { sender: 'system' }, 'user'),
  ]);
  assert.equal(messages.length, 3);
  assert.equal(messages[0].name, 'New name');
  assert.equal(avatarInitial(messages[0].avatar), 'N');
  assert.equal(messages[1].role, 'user');
  assert.equal(messages[1].avatar, './assets/pitapat-chef.png');
  assert.equal(messages[2].role, 'system');
  assert.equal(messages[2].name, '系统');
  assert.equal(avatarInitial(messages[2].avatar), '系');
  assert.deepEqual(visibleGroupMessages([...messages, { role: 'assistant', text: '', traces: [{}] }, { role: 'system', text: 'session', separator: true }]), messages);
});

test('malformed cards are legible fallback rows and duplicate events retain distinct keys', () => {
  const malformed = [null, {}, { ...card, title: {} }].map(value => row(JSON.stringify(value), { type: 'order_card' }));
  const rows = [row(JSON.stringify(card), { type: 'order_card' }), row(JSON.stringify(card), { type: 'order_card' })];
  assert.ok(groupHistoryMessages(malformed).every(message => !message.orderCard && message.text === '这条工单消息暂时无法显示。'));
  const messages = groupHistoryMessages(rows);
  assert.equal(messages.length, 2);
  assert.notEqual(messages[0].id, messages[1].id);
  assert.deepEqual(groupHistoryMessages(rows), messages);
});

test('attachment-only messages survive history and visibility filtering without becoming tool or order cards', () => {
  const attachment = { name: 'image.png', type: 'image/png', size: 12, path: '/group/image.png' };
  const messages = groupHistoryMessages([row('', { sender: 'human', attachments: [attachment] }, 'user')]);
  assert.equal(messages.length, 1); assert.deepEqual(messages[0].attachments, [attachment]);
  assert.deepEqual(visibleGroupMessages(messages), messages);
});
