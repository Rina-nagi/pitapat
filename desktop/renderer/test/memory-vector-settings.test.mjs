import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';

const h = React.createElement;
const MemoryVectorSettings = load('MemoryVectorSettings.jsx'), OnboardingVector = load('OnboardingVector.jsx');
const inventedKey = 'invented-vector-key-for-tests-only-874';
const settings = patch => ({ configured: false, baseUrl: 'https://api.siliconflow.cn/v1', embedModel: 'BAAI/bge-m3', rerankModel: 'BAAI/bge-reranker-v2-m3', savedAt: null, error: null, vectors: { ready: 0, missing: 0 }, ...patch });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const setTimer = globalThis.setTimeout;

failOnConsoleErrors();

const field = (root, name) => root.querySelector(`#test-vector-${name}`);
const busyButton = (root, label) => [...root.querySelectorAll('button')].find(node => node.textContent.replace(/^… /, '').trim() === label);
const dialog = root => root.querySelector('dialog');
const writes = (calls, method) => calls.filter(call => call.method === method).length;

function guardSecrets(t) {
  const refuse = what => () => assert.fail(`must not ${what}`);
  t.mock.method(localStorage, 'setItem', refuse('persist keys')); t.mock.method(sessionStorage, 'setItem', refuse('persist keys'));
  t.mock.method(navigator.clipboard, 'readText', refuse('read the clipboard')); t.mock.method(navigator.clipboard, 'writeText', refuse('write the clipboard'));
}

function pollTimers(t) {
  const timers = new Map(), clearTimer = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
    if (ms !== 3000) return setTimer(fn, ms, ...rest);
    const id = { poll: timers.size }; timers.set(id, fn); return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => { if (!timers.delete(id)) clearTimer(id); });
  return timers;
}

async function fixture(t, initial = settings()) {
  const state = { value: initial }, calls = [], locks = [], configured = [];
  const timers = pollTimers(t); guardSecrets(t);
  const client = { api: async (route, options = {}) => {
    calls.push({ route, ...options }); assert.equal(route, '/api/memory/vector-settings');
    if (options.method) return state.write ? state.write(options) : settings({ configured: options.method === 'PUT' });
    return state.read ? state.read() : state.value;
  } };
  let props = { id: 'test-vector', client, connected: true, onBusy: value => locks.push(value), onConfigured: value => configured.push(value) };
  const view = await mount(h(MemoryVectorSettings, props)); t.after(view.unmount); await settled();
  const root = view.container;
  const change = (name, value) => type(field(root, name), value);
  const tick = async () => { const [id, fn] = timers.entries().next().value; timers.delete(id); await settled(fn); };
  const update = async next => { props = { ...props, ...next }; await view.rerender(h(MemoryVectorSettings, props)); await settled(); };
  const press = async label => { await click(button(root, label)); await settled(); };
  return { root, state, calls, locks, configured, timers, client, change, tick, update, press };
}

test('unconfigured settings load uncached, use a password and hide advanced fields by default', async t => {
  const f = await fixture(t);
  assert.equal(f.calls[0].cache, 'no-store'); assert.equal(field(f.root, 'key').type, 'password');
  assert.match(f.root.textContent, /不配也能用，只靠触发词/); assert.ok(!field(f.root, 'baseUrl'), 'advanced fields stay folded'); assert.ok(!button(f.root, '删掉'), 'nothing to delete yet');
  await f.press('高级'); assert.equal(field(f.root, 'baseUrl').value, settings().baseUrl); assert.equal(field(f.root, 'embedModel').value, settings().embedModel);
  assert.equal(button(f.root, '测试并保存').disabled, true);
  await submit(f.root.querySelector('form')); await settled(); assert.equal(f.calls.length, 1); assert.equal(f.timers.size, 0);
});

test('a real successful PUT clears the password, preserves advanced values and prevents duplicate synchronous writes', async t => {
  const f = await fixture(t), pending = deferred(); f.state.write = () => pending.promise;
  await f.press('高级'); await f.change('baseUrl', 'http://127.0.0.1:7777/v1'); await f.change('embedModel', 'test-embed'); await f.change('rerankModel', 'test-rerank'); await f.change('key', inventedKey);
  const form = f.root.querySelector('form');
  await act(async () => { form.requestSubmit(); form.requestSubmit(); });
  assert.equal(writes(f.calls, 'PUT'), 1); assert.match(f.root.textContent, /正在测试向量和重排/);
  assert.equal(field(f.root, 'key').disabled, true); await f.change('key', 'must-not-replace'); assert.equal(field(f.root, 'key').value, inventedKey);
  assert.deepEqual(f.calls.at(-1).body, { apiKey: inventedKey, baseUrl: 'http://127.0.0.1:7777/v1', embedModel: 'test-embed', rerankModel: 'test-rerank' });
  await settled(() => pending.resolve(settings({ configured: true, baseUrl: 'http://127.0.0.1:7777/v1', embedModel: 'test-embed', rerankModel: 'test-rerank', vectors: { ready: 1, missing: 2 } })));
  assert.equal(field(f.root, 'key').value, ''); assert.match(f.root.textContent, /已配好/); assert.match(f.root.textContent, /已算 1 条 · 还差 2 条/);
  assert.equal(f.root.innerHTML.includes(inventedKey), false); assert.equal(f.timers.size, 1); assert.deepEqual(f.locks, [true, false]);
});

for (const [code, expected] of [['unauthorized', 'key 不对或没额度'], ['unreachable', '连不上'], ['timeout', '太慢没回'], ['bad_response', '回的东西不对，地址或模型名可能填错了'], ['invalid_request', '地址或模型名不对'], ['key_file_write_failed', 'key 文件存不进去'], ['unexpected', '没有保存成功']]) test(`PUT ${code} translates only its code and keeps the retryable draft`, async t => {
  const f = await fixture(t); f.state.write = () => { throw Object.assign(Error(`${inventedKey} private/path provider-raw`), { code, status: 422 }); };
  await f.change('key', inventedKey); await submit(f.root.querySelector('form')); await settled();
  assert.ok(f.root.textContent.includes(expected)); assert.doesNotMatch(f.root.textContent, /invented-vector-key|private\/path|provider-raw|已配好/);
  assert.equal(field(f.root, 'key').value, inventedKey); assert.equal(button(f.root, '测试并保存').disabled, false); assert.deepEqual(f.locks, [true, false]);
});

test('composing Enter is held in the form, so it never saves', async t => {
  const f = await fixture(t); await f.change('key', inventedKey);
  const enter = await dispatch(field(f.root, 'key'), new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })); await settled();
  assert.equal(enter.defaultPrevented, true); assert.equal(f.calls.filter(call => call.method).length, 0);
});

test('unsafe file is explicitly not used; unknown backend error cannot print its raw value', async t => {
  const f = await fixture(t, settings({ error: 'key_file_unsafe' }));
  assert.match(f.root.textContent, /存 key 的文件权限不对，App 没用它，重新填一次就好/); assert.doesNotMatch(f.root.textContent, /已配好/);
  f.state.value = settings({ configured: true, error: inventedKey, vectors: { ready: 1, missing: 4 } }); await f.press('刷新状态');
  assert.match(f.root.textContent, /向量服务暂时用不了/); assert.equal(f.root.textContent.includes(inventedKey), false); assert.equal(f.timers.size, 0);
});

test('polling reads progress without overwriting advanced drafts, stops when done and cancels on disconnect', async t => {
  const f = await fixture(t, settings({ configured: true, vectors: { ready: 1, missing: 3 } }));
  await f.press('高级'); await f.change('embedModel', 'my-next-model');
  f.state.value = settings({ configured: true, vectors: { ready: 3, missing: 1 } }); await f.tick();
  assert.match(f.root.textContent, /已算 3 条 · 还差 1 条/); assert.equal(field(f.root, 'embedModel').value, 'my-next-model'); assert.equal(f.timers.size, 1);
  f.state.value = settings({ configured: true, vectors: { ready: 4, missing: 0 } }); await f.tick(); assert.equal(f.timers.size, 0);
  const pending = deferred(); f.state.read = () => pending.promise;
  await click(button(f.root, '刷新状态')); const signal = f.calls.at(-1).signal;
  await f.change('key', inventedKey); await f.update({ connected: false });
  assert.equal(signal.aborted, true); await settled(() => pending.resolve(settings()));
  assert.ok(!field(f.root, 'key'), 'the form is gone while disconnected'); assert.match(f.root.textContent, /暂时连不上向量设置/);
});

for (const error of ['unauthorized', 'unreachable', 'bad_response']) test(`backend ${error} stops polling without inventing a running state`, async t => {
  const f = await fixture(t, settings({ configured: true, error, vectors: { ready: 1, missing: 9 } }));
  assert.equal(f.timers.size, 0); assert.doesNotMatch(f.root.textContent, /每 3 秒更新|正在计算/);
});

test('failed initial read is not an unconfigured success and retries explicitly', async t => {
  const pending = deferred(), f = await fixture(t);
  f.state.read = () => pending.promise; await f.update({ connected: false }); await f.update({ connected: true });
  await settled(() => pending.reject(Error(inventedKey)));
  assert.match(f.root.textContent, /暂时读不到向量设置/); assert.ok(!field(f.root, 'key'), 'no form after a failed read'); assert.doesNotMatch(f.root.textContent, /invented-vector-key/);
  f.state.read = null; await f.press('重试'); assert.ok(field(f.root, 'key'), 'retry shows the form');
});

test('late GET cannot overwrite a successful PUT, even if abort is ignored by the transport', async t => {
  const f = await fixture(t), old = deferred(); f.state.read = () => old.promise;
  await click(button(f.root, '刷新状态')); const signal = f.calls.at(-1).signal;
  await f.change('key', inventedKey); await submit(f.root.querySelector('form')); await settled(); assert.match(f.root.textContent, /已配好/); assert.equal(signal.aborted, true);
  await settled(() => old.resolve(settings())); assert.match(f.root.textContent, /已配好/);
});

test('changing clients during a write clears the secret and rejects the old response', async t => {
  const f = await fixture(t), pending = deferred(); f.state.write = () => pending.promise;
  await f.change('key', inventedKey); await submit(f.root.querySelector('form')); const signal = f.calls.at(-1).signal;
  await f.update({ client: { api: async () => settings({ baseUrl: 'https://new-device.invalid/v1' }) } });
  assert.equal(signal.aborted, true); assert.equal(field(f.root, 'key').value, '');
  await settled(() => pending.resolve(settings({ configured: true }))); assert.doesNotMatch(f.root.textContent, /已配好/); assert.deepEqual(f.locks, [true, false]);
  await f.press('高级'); assert.equal(field(f.root, 'baseUrl').value, 'https://new-device.invalid/v1');
});

test('deletion is confirmed, cancellation never writes, pending close is locked and failure stays retryable', async t => {
  const f = await fixture(t, settings({ configured: true }));
  await f.press('删掉'); assert.equal(writes(f.calls, 'DELETE'), 0);
  assert.match(dialog(f.root).textContent, /记忆条目和已经算好的向量会保留/); await f.press('取消'); assert.ok(!dialog(f.root), 'cancel closes the dialog');
  await f.press('删掉');
  const pending = deferred(); f.state.write = () => pending.promise;
  const remove = button(f.root, '删掉 key');
  await act(async () => { remove.click(); remove.click(); });
  assert.equal(button(f.root, '取消').disabled, true); await click(button(f.root, '取消')); await dispatch(dialog(f.root), new Event('cancel', { cancelable: true }));
  assert.ok(dialog(f.root), 'a pending delete keeps the dialog'); assert.equal(writes(f.calls, 'DELETE'), 1);
  await settled(() => pending.reject(Object.assign(Error(inventedKey), { code: 'remove_failed' })));
  assert.match(dialog(f.root).textContent, /key 没删掉，请重试/); assert.equal(f.root.textContent.includes(inventedKey), false);
  f.state.write = null; await f.press('删掉 key');
  assert.ok(!dialog(f.root), 'a finished delete closes the dialog'); assert.ok(!button(f.root, '删掉'), 'nothing left to delete'); assert.doesNotMatch(f.root.textContent, /已配好/);
});

test('onboarding shares the form, waits for the result, permits skip and blocks same-frame navigation during a save', async t => {
  const saved = [], ready = [], record = { version: 1, state: 'active', step: 'vector', compactKind: 'companion' };
  const calls = [], put = deferred(), timers = pollTimers(t); guardSecrets(t);
  const client = { deviceId: 'local', api: async (route, options = {}) => { calls.push({ route, ...options }); return options.method === 'PUT' ? put.promise : settings(); } };
  const view = await mount(h(OnboardingVector, { record, client, device: { state: 'ready' }, save: value => saved.push(value), onReady: () => ready.push(true) })); t.after(view.unmount); await settled();
  const root = view.container;
  assert.equal(calls.length, 1); assert.equal(calls[0].route, '/api/memory/vector-settings'); assert.ok(root.querySelector('#onboarding-vector-key'), 'the shared form is connected and loaded');
  assert.equal(button(root, '继续').disabled, true);
  await type(root.querySelector('#onboarding-vector-key'), inventedKey);
  const form = root.querySelector('form');
  await act(async () => { form.requestSubmit(); button(root, '暂时跳过').click(); });
  assert.equal(saved.length, 0); assert.equal(button(root, '暂时跳过').disabled, true);
  await settled(() => put.resolve(settings({ configured: true })));
  assert.equal(button(root, '暂时跳过').disabled, false); await click(button(root, '暂时跳过'));
  assert.equal(saved[0].step, 'guide'); assert.equal(saved[0].compactKind, 'companion'); assert.equal(ready.length, 1);
  assert.equal(button(root, '继续').disabled, false); await click(button(root, '继续')); assert.equal(ready.length, 2);
  assert.equal(Object.hasOwn(saved[0], 'apiKey'), false); assert.equal(timers.size, 0);
});
