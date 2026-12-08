import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, button, click, dispatch, failOnConsoleErrors, load, mount, mountHook, settled, submit, type } from './dom-harness.mjs';
import { createDeviceClient } from '../src/deviceClient.js';

failOnConsoleErrors();
const h = React.createElement;
const sameGeneration = () => 0;
const plain = value => JSON.parse(JSON.stringify(value));

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

function controls(root) {
  return {
    root,
    dialog: () => root.querySelector('dialog'),
    form: () => root.querySelector('form'),
    input: () => root.querySelector('#group-name'),
    alert: () => root.querySelector('[role="alert"]')?.textContent ?? '',
  };
}

async function renameDialog(t, props) {
  const view = await mount(h(load('GroupRenameDialog.jsx'), props));
  t.after(view.unmount); await settled();
  return controls(view.container);
}

async function owner(t, client) {
  const useGroupNames = load('useGroupNames.js'), seen = [];
  const hook = await mountHook(({ client, ready, visible }) => { const view = useGroupNames(client, ready, visible); seen.push(view); return view; }, { client, ready: true, visible: 'group' });
  t.after(hook.unmount);
  return { seen, state: () => hook.current, update: next => hook.rerender(next), close: hook.unmount };
}

for (const group of ['app', 'home']) test(`${group} empty name submits the reset instead of retaining the override`, async t => {
  const writes = []; let closed = 0;
  const d = await renameDialog(t, { group, name: '旧名字', onSave: value => { writes.push(value); }, onClose: () => closed++ });
  await type(d.input(), '  '); await submit(d.form()); await settled();
  assert.deepEqual(writes, ['']); assert.equal(closed, 1);
});

test('meeting empty name remains required and composition Enter cannot trigger form submission', async t => {
  let writes = 0, closed = 0, prevented = 0;
  const d = await renameDialog(t, { group: 'meeting', name: '会议甲', onSave: () => writes++, onClose: () => closed++ });
  await type(d.input(), '  '); await submit(d.form()); await settled();
  assert.equal(writes, 0); assert.equal(closed, 0); assert.match(d.alert(), /会议室名字还没有写好/);
  assert.equal(d.input().getAttribute('aria-invalid'), 'true');
  for (const isComposing of [true, false]) {
    const event = await dispatch(d.input(), new KeyboardEvent('keydown', { key: 'Enter', isComposing, keyCode: isComposing ? 13 : 229, bubbles: true, cancelable: true }));
    if (event.defaultPrevented) prevented++;
  }
  assert.equal(prevented, 2); assert.equal(writes, 0);
});

test('rename locks all close paths synchronously, preserves failed text and retries exactly once', async t => {
  const held = deferred(); let writes = 0, closed = 0;
  const d = await renameDialog(t, { group: 'app', name: '旧名字', onSave: () => ++writes === 1 ? held.promise : Promise.resolve(), onClose: () => closed++ });
  await type(d.input(), '新名字');
  await act(async () => { d.form().requestSubmit(); d.form().requestSubmit(); }); assert.equal(writes, 1);
  assert.equal(button(d.root, '关闭群聊改名').disabled, true); assert.equal(d.input().disabled, true);
  await click(button(d.root, '取消')); await click(button(d.root, '关闭群聊改名'));
  await dispatch(d.dialog(), new Event('cancel', { cancelable: true })); assert.equal(closed, 0);
  await act(async () => { held.reject(new Error('disk failed')); }); await settled();
  assert.equal(closed, 0); assert.equal(d.input().value, '新名字'); assert.match(d.alert(), /disk failed/);
  await submit(d.form()); await settled(); assert.equal(writes, 2); assert.equal(closed, 1);
});

test('rename success removes the dialog at its caller so reopening can save again', async t => {
  const Dialog = load('GroupRenameDialog.jsx'), writes = [];
  let name = '旧名字', reopen;
  function Caller() {
    const [open, setOpen] = React.useState(true);
    reopen = () => setOpen(true);
    return open ? h(Dialog, { group: 'app', name, onSave: async value => { writes.push(value); name = value; }, onClose: () => setOpen(false) }) : null;
  }
  const view = await mount(h(Caller)); t.after(view.unmount); await settled();
  const d = controls(view.container);
  await type(d.input(), '第一次改名'); await submit(d.form()); await settled();
  assert.equal(d.dialog() === null, true);
  await act(async () => reopen()); await settled(); assert.equal(d.input().value, '第一次改名');
  await type(d.input(), '第二次改名'); await submit(d.form()); await settled();
  assert.equal(d.dialog() === null, true); assert.deepEqual(writes, ['第一次改名', '第二次改名']);
});

test('group name owner reads the persisted response, rejects stale reads and survives remount without local storage', async t => {
  let saved = { app: '原工单群', home: '原家群' }, read = deferred();
  const calls = [], client = { revision: sameGeneration, readGroupNames: () => read ? read.promise : Promise.resolve({ ...saved }), renameGroupName: async (group, name) => { calls.push([group, name]); saved = { ...saved, [group]: name || null }; return { ...saved }; } };
  const o = await owner(t, client); assert.equal(o.state().names, null); assert.equal(o.state().loaded, false, 'not loaded while the first read is in flight'); await act(async () => { read.resolve({ ...saved }); }); read = null; await settled();
  assert.deepEqual(plain(o.state().names), saved);
  read = deferred(); let old;
  await act(async () => { old = o.state().refresh(); });
  await act(() => o.state().rename('app', '新工单群'));
  await act(async () => { read.resolve({ app: '迟到旧名', home: '迟到家群' }); await old; });
  assert.deepEqual(plain(o.state().names), { app: '新工单群', home: '原家群' });
  await act(() => o.state().rename('home', '')); assert.deepEqual(plain(o.state().names), { app: '新工单群', home: null });
  assert.deepEqual(calls, [['app', '新工单群'], ['home', '']]);
  await o.close(); read = null; const remount = await owner(t, client); await settled();
  assert.deepEqual(plain(remount.state().names), { app: '新工单群', home: null }); assert.equal(globalThis.localStorage.length, 0, 'group names never go through local storage');
});

test('initial read error stays unknown, refresh recovers, failed writes preserve acknowledged names', async t => {
  let failed = true;
  const o = await owner(t, { revision: sameGeneration, readGroupNames: async () => { if (failed) throw new Error('read refused'); return { app: null, home: null }; }, renameGroupName: async () => { throw new Error('disk refused'); } });
  await settled(); assert.equal(o.state().loaded, false); assert.equal(o.state().names, null); assert.match(o.state().error, /read refused/);
  failed = false; await act(() => o.state().refresh()); assert.equal(o.state().loaded, true); assert.equal(o.state().error, '');
  await act(async () => { await assert.rejects(o.state().rename('app', 'No'), /disk refused/); }); assert.deepEqual(plain(o.state().names), { app: null, home: null });
  await o.update({ ready: false }); await act(async () => { await assert.rejects(o.state().rename('app', 'No'), /连上这台设备/); });
});

test('client replacement rejects old receipts and callbacks instead of writing into the next device', async t => {
  const held = deferred(), writes = [];
  const a = { revision: sameGeneration, readGroupNames: async () => ({ app: 'A', home: null }), renameGroupName: () => held.promise };
  const b = { revision: sameGeneration, readGroupNames: async () => ({ app: 'B', home: null }), renameGroupName: async (...args) => { writes.push(args); return { app: 'wrong', home: null }; } };
  const o = await owner(t, a); await settled(); const previous = o.state();
  let pending; await act(async () => { pending = previous.rename('app', 'A new'); });
  const outcome = assert.rejects(pending, /连接已改变/);
  await o.update({ client: b }); await settled();
  await act(async () => { held.resolve({ app: 'A new', home: null }); }); await outcome;
  assert.deepEqual(plain(o.state().names), { app: 'B', home: null });
  await assert.rejects(() => previous.rename('app', 'must not go to B'), /连接已改变/);
  assert.deepEqual(writes, []);
});

test('group names keep the second A device read when the first A replies after A → B → A', async t => {
  const first = deferred(); let reads = 0;
  const a = { revision: sameGeneration, readGroupNames: () => ++reads === 1 ? first.promise : Promise.resolve({ app: '当前 A', home: null }) };
  const b = { revision: sameGeneration, readGroupNames: async () => ({ app: 'B', home: null }) };
  const o = await owner(t, a);
  await o.update({ client: b }); await settled(); assert.equal(o.state().names.app, 'B');
  await o.update({ client: a }); await settled(); assert.equal(o.state().names.app, '当前 A');
  await act(async () => { first.resolve({ app: '迟到的 A', home: null }); }); await settled();
  assert.equal(o.state().names.app, '当前 A');
});

test('same device stays online but replacing its connection starts a new read without showing the old failure', async t => {
  const first = deferred(), next = deferred();
  const id = 'local'; let device = { id, state: 'ready' }, notify, reads = 0;
  const client = createDeviceClient({ devices: () => [device], subscribe(fn) { notify = fn; return () => {}; },
    localBridge() {}, connection: async () => ({ baseUrl: 'http://127.0.0.1:1234', token: 'synthetic' }) }, id, async () => {
    return ++reads === 1 ? first.promise : next.promise;
  });
  t.after(() => client.dispose());
  const o = await owner(t, client);
  await settled(); assert.equal(reads, 1);
  device = { ...device }; await act(async () => notify()); await o.update({}); await settled(); assert.equal(reads, 2);
  await act(async () => { first.resolve(Response.json({ app: '旧连接', home: null })); }); await settled();
  assert.equal(o.state().error, ''); assert.equal(o.state().names, null);
  await act(async () => { next.resolve(Response.json({ app: '新连接', home: null })); }); await settled();
  assert.equal(o.state().names?.app, '新连接'); assert.equal(o.state().error, '');
});

for (const staysOnline of [false, true]) test(`a write spanning ${staysOnline ? 'online connection replacement' : 'reconnect'} is not replayed and a fresh read reconciles the uncertain receipt`, async t => {
  const held = deferred(); let names = { app: '旧名字', home: null }, writes = 0, reads = 0;
  let revision = 0;
  const o = await owner(t, { revision: () => revision, readGroupNames: async () => { reads++; return { ...names }; }, renameGroupName: () => { writes++; return held.promise; } }); await settled();
  let pending; await act(async () => { pending = o.state().rename('app', '已存的新名字'); });
  const outcome = assert.rejects(pending, /连接已改变/);
  if (staysOnline) { revision++; await o.update({}); }
  else { await o.update({ ready: false }); await o.update({ ready: true }); }
  names = { app: '已存的新名字', home: null }; await act(async () => { held.resolve(names); }); await outcome; await settled();
  assert.equal(writes, 1); assert.equal(reads, 2); assert.deepEqual(plain(o.state().names), names);
});
