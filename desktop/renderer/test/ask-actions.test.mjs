import test from 'node:test';
import assert from 'node:assert/strict';
import { mounted, nodes, text, plain, flush } from './board-test-harness.mjs';

const ask = { id: 7, thread: 'Line', text: '选哪一个？', project: 'p', projectName: '项目', state: 'open',
  asked_by: 'workspace', asked_at: '2026-01-01T00:00:00Z', asker: { window: 'side', name: '提问鼠' }, can_dismiss: true };
const recipients = [{ id: 'main', name: '主窗' }, { id: 'side', name: '副窗' }];
const button = (h, label) => nodes(h.render()).find(node => node.type === 'button' && text(node) === label);

function surface(t, kind, request) {
  const owner = mounted('useSubmit.js', {}, 'useSubmitEach');
  const sent = [], replies = [], conflicts = [];
  let current = ask;
  const api = async (route, options) => {
    if (options?.method === 'POST') return request(route, options);
    if (route === '/api/asks/recipients') return { recipients };
    if (route === '/api/asks') return { asks: current ? [current] : [] };
    if (route === '/api/threads') return [];
    if (route === '/api/projects') return [];
    throw Error(route);
  };
  const props = { api, ask, recipients, submit: owner.render(), onReply: (...args) => replies.push(args),
    onSent: (...args) => sent.push(args), onConflict: () => conflicts.push(true),
    items: [ask], onOpenThread() {}, detail: { name: 'Line', asks: [ask], plan: [] }, onOpenBoard() {} };
  const files = { pending: 'board/BoardPending.jsx', thread: 'board/BoardThread.jsx', inspector: 'board/InspectorThreads.jsx', mobile: '../mobile/MobilePendingCard.jsx' };
  const h = mounted(files[kind], props);
  t.after(() => { h.close(); owner.close(); });
  return { ...h, sent, replies, conflicts, props, setAsk(value) { current = value; } };
}

for (const kind of ['pending', 'thread', 'inspector', 'mobile']) {
  test(`${kind}: actions share reply target, lock once, show author, refresh and dismiss`, async t => {
    let resolve;
    const calls = [];
    const h = surface(t, kind, (route, options) => { calls.push([route, options]); return new Promise(done => { resolve = done; }); });
    h.render();
    if (kind === 'inspector') { button(h, '待拍板').props.onClick(); h.render(); await flush(); }
    assert.match(text(h.render()), /提问鼠/);
    assert.ok(button(h, '回复'));
    assert.ok(button(h, '同意'));
    assert.ok(button(h, '收起'));
    const agree = button(h, '同意');
    agree.props.onClick(); agree.props.onClick();
    assert.equal(calls.length, 1);
    assert.deepEqual(plain(calls[0]), ['/api/asks/7/reply', { method: 'POST', body: { to: 'side', cc: [], text: '同意' } }]);
    assert.equal(button(h, '同意').props.disabled, true);
    assert.equal(button(h, '收起').props.disabled, true);
    assert.equal(button(h, '回复').props.disabled, false, 'opening the reply stays available while a submit is pending');
    resolve({ undelivered: ['side'] }); await flush();
    if (kind !== 'inspector') assert.deepEqual(plain(h.sent[0][1]), ['side']);
    else assert.match(text(h.render()), /没递到：副窗/);
    button(h, '收起').props.onClick();
    assert.deepEqual(plain(calls[1]), ['/api/asks/7/dismiss', { method: 'POST' }]);
    h.setAsk(null); resolve({ ask: { state: 'closed' }, order: null }); await flush();
    if (kind === 'inspector') assert.match(text(h.render()), /没有等你拍的事/);
    else assert.equal(h.sent.length, 2);
  });
}

test('no local capability hides dismiss; missing target opens a reply draft with agreement', async t => {
  const h = surface(t, 'mobile', () => assert.fail('must not send without a target'));
  h.render({ ask: { ...ask, can_dismiss: undefined, asked_by: 'unknown', asker: { window: null, name: '提问鼠' }, state: 'replied' } });
  assert.equal(button(h, '收起'), undefined, 'no can_dismiss means no dismiss button');
  assert.ok(button(h, '补充回复'));
  button(h, '同意').props.onClick();
  assert.equal(h.replies[0][1], '同意');
});

test('action errors keep server wording, unlock and refresh on 409', async t => {
  let status = 400;
  const h = surface(t, 'thread', async () => { throw Object.assign(Error(status === 409 ? '这件已被收起' : '后台拒绝了这一下'), { status }); });
  button(h, '同意').props.onClick(); await flush();
  assert.match(text(h.render()), /后台拒绝了这一下/);
  assert.equal(button(h, '同意').props.disabled, false);
  status = 409; button(h, '收起').props.onClick(); await flush();
  assert.match(text(h.render()), /这件已被收起/);
  assert.equal(h.conflicts.length, 1);
});

test('reply dialog preselects asker window before legacy asked_by and preserves agreement seed', async t => {
  const owner = mounted('useSubmit.js', {}, 'useSubmitEach');
  const h = mounted('board/AskReplyDialog.jsx', { api: async () => ({ recipients }), ask, submit: owner.render(), initialText: '同意', onClose() {} });
  t.after(() => { h.close(); owner.close(); });
  h.render(); await flush(); h.render();
  assert.equal(nodes(h.render()).find(node => node.type === 'select').props.value, 'side', 'reply preselects the asking side window');
  assert.equal(nodes(h.render()).find(node => node.type === 'textarea').props.value, '同意');
  assert.match(text(h.render()), /提问鼠 问的/);
});

test('opening an ordinary reply starts with empty text', async t => {
  const owner = mounted('useSubmit.js', {}, 'useSubmitEach');
  const h = mounted('board/AskReplyDialog.jsx', { api: async () => ({ recipients }), ask, submit: owner.render(), onClose() {} });
  t.after(() => { h.close(); owner.close(); });
  h.render(); await flush();
  assert.equal(nodes(h.render()).find(node => node.type === 'textarea').props.value, '');
});
