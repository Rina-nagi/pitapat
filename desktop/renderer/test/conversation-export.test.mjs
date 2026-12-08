import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, failOnConsoleErrors, load, mount, settled, type } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const workspace = { id: 'desk', displayName: '工作区', mouseName: '测试鼠', windows: ['one'] };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const clickTwice = node => act(async () => { node.click(); node.click(); });

async function view(t, file, props) {
  const mounted = await mount(h(load(file), props));
  t.after(mounted.unmount); await settled();
  const root = mounted.container;
  return { root, text: () => root.textContent, button: label => button(root, label) };
}

const settings = (t, exportConversation, extra) => view(t, 'WorkspaceSettingsDialog.jsx', { workspace,
  client: { bridge: exportConversation ? { exportConversation } : {} },
  onSave() {}, onArchive() {}, onClose() {}, ...extra });

async function history(t, exportConversation, extra) {
  const data = { currentLocalSessionId: 'local-one', nextCursor: null, sessions: [
    { localSessionId: 'local-one', sessionId: 'supplier-one', title: '当前会话', runner: 'claude', lastActiveAt: 1 },
    { localSessionId: 'local-two', sessionId: 'supplier-one', title: '另一次本地会话', runner: 'claude', lastActiveAt: 2 },
    { sessionId: 'legacy', title: '旧会话没有本地号', runner: 'claude', lastActiveAt: 3 },
  ] };
  const v = await view(t, 'SessionHistoryDialog.jsx', { api: async () => data, windowId: 'one', runner: 'claude',
    running: true, locked: true, exportConversation, onSwitch() {}, onClose() {}, ...extra });
  return Object.assign(v, { rows: () => all(v.root, '.session-history-row'), search: () => v.root.querySelector('input[type="search"]') });
}

test('workspace export uses its captured workspace, shares the settings lock and reports success without closing or saving settings', async t => {
  const calls = [], gate = deferred(); let saves = 0, closes = 0;
  const d = await settings(t, async input => { calls.push(input); return gate.promise; }, { onSave: () => saves++, onClose: () => closes++ });
  await clickTwice(d.button('导出原话'));
  assert.equal(calls.length, 1); assert.deepEqual(calls[0], { kind: 'workspace', workspaceId: 'desk' });
  assert.equal(d.button('保存名字').disabled, true); assert.equal(d.button('归档工作区').disabled, true);
  await settled(() => gate.resolve({ ok: true, count: 9 }));
  assert.match(d.text(), /已导出 9 条原话/);
  assert.equal(d.button('保存名字').disabled, false);
  assert.equal(saves, 0); assert.equal(closes, 0);
});

test('workspace export cancellation is silent; a structured backend error keeps the settings and editable input', async t => {
  let reply = { ok: true, canceled: true }, closes = 0;
  const d = await settings(t, async () => reply, { onClose: () => closes++ });
  const name = () => d.root.querySelector('#workspace-settings-name');
  await type(name(), '仍在编辑的新名');
  await click(d.button('导出原话')); await settled();
  assert.doesNotMatch(d.text(), /已导出|没有完成/);
  reply = { ok: false, error: { code: 'archive_not_ready', message: '原话库还没切换完成。' } };
  await click(d.button('导出原话')); await settled();
  assert.match(d.text(), /原话库还没切换完成/);
  assert.equal(name().value, '仍在编辑的新名'); assert.equal(closes, 0);
});

test('session export uses the App-local id even while running; legacy rows explain why they cannot export', async t => {
  const calls = [];
  const s = await history(t, async input => { calls.push(input); return { ok: true, count: 3 }; });
  const exports = s.rows().map(row => button(row, '导出原话'));
  assert.equal(exports.length, 3);
  assert.equal(exports[0].disabled, false); assert.equal(exports[1].disabled, false);
  assert.equal(exports[2].disabled, true); assert.match(exports[2].getAttribute('aria-description'), /没有本地会话号/);
  await click(exports[2]); await settled(); assert.equal(calls.length, 0);
  await click(exports[1]); await settled();
  assert.deepEqual(calls, [{ kind: 'session', windowId: 'one', localSessionId: 'local-two' }]);
  assert.match(s.text(), /已导出 3 条原话/);
  assert.ok(s.rows().every(row => button(row, '切换').disabled), 'existing switch lock is retained');
});

test('session export is single-flight and displays plain preload errors without changing session selection', async t => {
  const gate = deferred(); let calls = 0;
  const s = await history(t, async () => { calls++; return gate.promise; });
  await clickTwice(s.button('导出原话')); assert.equal(calls, 1);
  await settled(() => gate.resolve({ ok: false, error: { code: 'home_required', message: '这扇窗的原话存在家那台。' } }));
  assert.match(s.text(), /原话存在家那台/);
  const current = s.rows().filter(row => row.getAttribute('aria-current') === 'true');
  assert.equal(current.length, 1); assert.match(current[0].textContent, /当前会话/);
});

test('session switch and export have separate locks; only a successful switch closes history', async t => {
  const switched = deferred(), exported = deferred(); let changes = 0, exports = 0, closes = 0;
  const s = await history(t, () => { exports++; return exported.promise; }, { running: false, locked: false,
    onSwitch: () => ++changes === 1 ? switched.promise : true, onClose: () => closes++ });
  await type(s.search(), 'my search');
  await clickTwice(s.button('切换'));
  await clickTwice(s.button('导出原话'));
  assert.equal(changes, 1); assert.equal(exports, 1); assert.equal(closes, 0);
  await settled(() => switched.resolve(false)); assert.equal(closes, 0);
  await settled(() => exported.resolve({ ok: false, error: { message: 'export unavailable' } }));
  assert.match(s.text(), /export unavailable/);
  assert.equal(s.search().value, 'my search');
  await click(s.button('切换')); await settled(); assert.equal(closes, 1);
});

test('remote bridges have no export ability and neither dialog offers an export entry', async t => {
  const d = await settings(t);
  assert.ok(d.button('保存名字'), 'settings dialog is mounted');
  assert.ok(!d.button('导出原话'), 'settings offers no export without a bridge export');
  const s = await history(t);
  assert.equal(s.rows().length, 3);
  assert.ok(!s.button('导出原话'), 'history offers no export without a bridge export');
});
