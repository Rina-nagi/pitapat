import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load } from './board-test-harness.mjs';

const AgentConfirmDialog = load('AgentConfirmDialog.jsx');
const MobileHistory = load('../mobile/MobileHistory.jsx');
const holdText = '这个窗口被判停着，不写交接，直接换成空会话；排着的那一条不带过去。原来的会话留在会话记录里。';
const desktop = humanReviewHold => renderToStaticMarkup(React.createElement(AgentConfirmDialog, { action: 'new-session', name: 'Example', agent: { compactKind: 'work', humanReviewHold }, onConfirm() {}, onClose() {} }));
const phone = humanReviewHold => renderToStaticMarkup(React.createElement(MobileHistory, { crew: { api: async () => ({}), rooms: {}, agents: { a: { state: 'idle', humanReviewHold } } }, selected: 'a', connected: false, confirmNew: true, onChangeSession() {} }));

for (const reason of ['cybersecurity', 'session_rejected']) test(`new session confirm on a ${reason} hold says no handoff is written, desktop and phone`, () => {
  for (const html of [desktop({ reason }), phone({ reason })]) {
    assert.ok(html.includes(holdText));
    assert.ok(!html.includes('交接，再开') && !html.includes('留下交接'));
  }
});

test('new session confirm keeps the handoff wording when not held or held for quota', () => {
  for (const hold of [undefined, { reason: 'quota', releaseAt: '2026-11-30T04:00:00.000Z' }]) {
    assert.ok(desktop(hold).includes('会先写一份工作交接，再开新会话。原来的会话留在会话记录里。'));
    assert.ok(phone(hold).includes('留下交接再换新会话？'));
    assert.ok(!desktop(hold).includes(holdText) && !phone(hold).includes(holdText));
  }
});

test('phone 确定换窗 asks the backend to refuse a window held since the unheld wording was shown, and not on the held wording', async t => {
  const { load: mountable, mount, click, button, settled } = await import('./dom-harness.mjs');
  const History = mountable('../mobile/MobileHistory.jsx');
  for (const [hold, how] of [[undefined, { ifUnheld: true }], [{ reason: 'quota', releaseAt: '2026-11-30T04:00:00.000Z' }, { ifUnheld: true }], [{ reason: 'cybersecurity' }, {}]]) {
    const asked = [];
    const crew = { api: async () => ({ sessions: [], nextCursor: null, currentLocalSessionId: null }), rooms: {}, agents: { a: { state: 'idle', humanReviewHold: hold } } };
    const view = await mount(React.createElement(History, { crew, selected: 'a', connected: true, confirmNew: true, onChangeSession: (...args) => asked.push(args) }));
    t.after(() => view.unmount());
    await settled(); await click(button(view.container, '确定换窗')); await settled();
    assert.deepEqual(asked, [[undefined, how]]);
  }
});
