import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const request = { id: 'request-1', requester: 'one', topic: 'Review the plan', members: ['one', 'two'], reason: 'Agree on the next step', status: 'pending', createdAt: '2026-01-01T00:00:00Z' };
const agents = { one: { displayName: 'First' }, two: { displayName: 'Second' }, three: { displayName: 'Third' } };

async function draw(t, props, name = 'default', file = 'MeetingApprovalCard.jsx') {
  const Component = load(file, name), view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  const root = view.container;
  return {
    root,
    text: () => root.textContent,
    buttons: () => all(root, 'button'),
    editor: () => root.querySelector('dialog'),
    async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); },
  };
}

test('pending card shows requester, members, topic and reason; resolved cards cannot be acted on', async t => {
  const card = await draw(t, { request, agents, onAnswer() {} });
  for (const value of ['First', 'Second', request.topic, request.reason, '同意', '改一下再同意', '拒绝']) assert.ok(card.text().includes(value), value);
  for (const final of [{ status: 'approved', topic: 'Planning room' }, { status: 'rejected', decisionReason: 'Next week' }]) {
    const done = await draw(t, { request: { ...request, ...final }, agents });
    assert.equal(done.root.querySelector('button') === null, true); assert.ok(done.text().includes(final.topic || final.decisionReason));
  }
});

test('unconnected and disconnected states disable the three actions without pretending to save', async t => {
  const unconnected = await draw(t, { request, agents }); assert.match(unconnected.text(), /审批还没接上/);
  let answered = 0; const card = await draw(t, { request, agents, disabled: true, onAnswer: () => { answered++; } });
  assert.ok(card.buttons().every(node => node.disabled)); await click(button(card.root, '同意')); assert.equal(answered, 0);
});

test('approve locks duplicate answers, exposes failures and waits for authoritative outcome after success', async t => {
  let reject, resolve; const calls = [];
  const card = await draw(t, { request, agents, onAnswer: (...args) => { calls.push(args); return new Promise((yes, no) => { resolve = yes; reject = no; }); } });
  const action = button(card.root, '同意');
  await act(async () => { action.click(); action.click(); }); assert.equal(calls.length, 1); assert.equal(calls[0][0], request.id); assert.equal(calls[0][1].decision, 'approve');
  await act(async () => { reject(new Error('Window unavailable')); }); await settled(); assert.match(card.text(), /Window unavailable/); assert.equal(button(card.root, '同意').disabled, false);
  await click(button(card.root, '同意')); await act(async () => { resolve(); }); await settled();
  assert.ok(card.buttons().every(node => node.disabled)); assert.match(card.text(), /同步处理结果/);
  await card.update({ request: { ...request, status: 'approved', meetingId: 'room-1' } }); assert.match(card.text(), /已同意 · 会议室 Review the plan/); assert.equal(card.buttons().length, 0);
});

test('edit and reject open the matching editor, and an external resolution closes it', async t => {
  const card = await draw(t, { request, agents, onAnswer: async () => {} });
  await click(button(card.root, '改一下再同意')); assert.equal(card.editor()?.getAttribute('aria-label'), '修改会议申请');
  await click(button(card.editor(), '取消')); await click(button(card.root, '拒绝')); assert.equal(card.editor()?.getAttribute('aria-label'), '拒绝会议申请');
  await card.update({ request: { ...request, status: 'rejected' } }); assert.equal(card.editor() === null, true);
});

test('editor modifies topic/member selection, keeps requester and sends one approval', async t => {
  const calls = [], editor = await draw(t, { request, agents, mode: 'edit', onSubmit: async payload => calls.push(payload), onClose() {} }, 'MeetingRequestEditor');
  await type(editor.root.querySelector('input:not([type="checkbox"])'), ' Updated topic ');
  let choices = all(editor.root, 'input[type="checkbox"]'); assert.equal(choices[0].disabled, true); await click(choices[1]);
  choices = all(editor.root, 'input[type="checkbox"]'); await click(choices[2]);
  await submit(editor.root.querySelector('form')); await settled();
  assert.equal(calls[0].topic, 'Updated topic'); assert.deepEqual(Array.from(calls[0].members), ['one', 'three']); assert.equal(calls[0].decision, 'approve');
});

test('blank topic stays open without sending an approval', async t => {
  let payload; const editor = await draw(t, { request, agents, mode: 'edit', onSubmit: async value => { payload = value; throw Error('Offline'); }, onClose() {} }, 'MeetingRequestEditor');
  await type(editor.root.querySelector('input:not([type="checkbox"])'), '  '); await submit(editor.root.querySelector('form')); await settled();
  assert.equal(payload, undefined);
  assert.ok(all(editor.root, '[role="alert"]').some(node => /请先写一个会议主题/.test(node.textContent)), 'a blank topic announces the error');
});

test('the rejection form and direct approval share one in-flight request; failure preserves reason and success closes', async t => {
  const calls = []; let resolve, reject;
  const card = await draw(t, { request, agents, onAnswer: (_id, payload) => {
    calls.push(payload); return new Promise((yes, no) => { resolve = yes; reject = no; });
  } });
  await click(button(card.root, '拒绝'));
  const reason = () => card.editor().querySelector('textarea'), form = () => card.editor().querySelector('form');
  await type(reason(), ' Later ');
  await act(async () => { form().requestSubmit(); form().requestSubmit(); button(card.root, '同意').click(); });
  assert.equal(calls.length, 1); assert.equal(calls[0].decision, 'reject'); assert.equal(calls[0].reason, 'Later');
  assert.equal(button(card.root, '同意').disabled, true); assert.equal(reason().disabled, true);
  await dispatch(card.editor(), new Event('cancel', { cancelable: true })); assert.ok(card.editor(), 'the editor stays open until the receipt');
  await act(async () => { reject(Error('Offline')); }); await settled();
  assert.match(card.editor().textContent, /Offline/); assert.equal(reason().value, ' Later ');
  await submit(form()); await act(async () => { resolve(); }); await settled();
  assert.equal(calls.length, 2); assert.equal(card.editor() === null, true);
});

test('group preserves ordinary messages and puts meeting cards in chronology with a separate pending badge', async t => {
  const group = await draw(t, { messages: [{ id: 'm', role: 'assistant', name: 'First', text: 'Earlier message', date: '2025-12-31T00:00:00Z' }], meetingRequests: [request], agents }, 'default', 'GroupConversation.jsx');
  const shown = group.text(); assert.ok(shown.includes('Earlier message')); assert.ok(shown.indexOf('Earlier message') < shown.indexOf(request.topic));
  const none = await draw(t, { count: 0 }, 'MeetingPendingBadge'); assert.equal(none.root.innerHTML, '');
  const two = await draw(t, { count: 2 }, 'MeetingPendingBadge'); assert.equal(two.root.querySelector('[aria-label="2个会议申请等你确认"]') === null, false);
});
