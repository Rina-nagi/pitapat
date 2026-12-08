import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import LoginFlow from '../src/LoginFlow.js';
import { createLoginTransport } from '../src/loginTransport.js';
import { createDeviceClient } from '../src/deviceClient.js';
import { createDeviceSource } from '../src/deviceSource.js';
import { loginCopy, loginErrorText, providerAuthText } from '../src/login-text.js';
import { deviceHarness, flush } from './device-harness.mjs';
import { controlNodes as nodes, controlLoader } from './control-fixture.mjs';
import { overlayFixture } from './overlay-fixture.mjs';
import { themeEnvironment } from './theme-environment.mjs';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
function mounted(file, initial) {
  const slots = [], cleanups = []; let cursor, effects, props = initial;
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useState(value) { const i = cursor++; if (!(i in slots)) slots[i] = typeof value === 'function' ? value() : value; return [slots[i], update => { slots[i] = typeof update === 'function' ? update(slots[i]) : update; }]; },
    useRef(value) { return slots[cursor++] ||= { current: value }; },
    useSyncExternalStore(subscribe, snapshot) { cursor++; return snapshot(); },
    useEffect(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((value, n) => !Object.is(value, slots[i][n]))) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const code = buildSync({ entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: controlLoader }).outputFiles[0].text;
  const module = { exports: {} };
  const overlays = overlayFixture(hooks, effect => effects.push(effect), { document: { activeElement: { focus() {} }, addEventListener() {}, removeEventListener() {} } });
  vm.runInNewContext(code, { ...themeEnvironment, module, exports: module.exports, require: name => name === 'react' ? overlays.react : require(name), AbortController, setTimeout, clearTimeout, fetch() { assert.fail('unexpected network request'); }, ...overlays.environment });
  const render = next => {
    props = { ...props, ...next }; cursor = 0; effects = [];
    const tree = overlays.render(module.exports.default(props));
    for (const node of nodes(tree)) if (node.props.ref) node.props.ref.current ||= { ownerDocument: overlays.environment.document, showModal() {}, close() {} };
    effects.forEach(effect => effect()); return tree;
  };
  return { render, close: () => { cleanups.forEach(fn => fn?.()); overlays.close(); } };
}
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const workspaces = [{ id: 'desk', displayName: 'Desk', windows: [] }];
for (const phase of ['provider models', 'model probe']) test(`${phase} can retry after an online rename before the old response arrives`, async t => {
  const entered = deferred(), late = deferred(), calls = [], listeners = new Set();
  let device = { id: 'local', kind: 'local', state: 'ready', capabilities: ['login', 'login-custom-providers'] };
  const provider = { id: 'fixture-provider', name: 'Fixture provider', authTypes: ['api_key'], loggedIn: true, credential: 'key', custom: true, baseUrl: 'https://provider.invalid/v1', api: 'openai-completions' };
  const blocked = phase === 'provider models' ? '/api/login/models' : '/api/login/models/probe';
  const source = { devices: () => [device], subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, localBridge: () => ({}), connection: async () => ({ baseUrl: 'http://127.0.0.1:3000', token: 'fixture' }) };
  const client = createDeviceClient(source, 'local', async url => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    if (pathname === blocked && calls.filter(path => path === blocked).length === 1) { entered.resolve(); await late.promise; }
    if (pathname === '/api/window-open-options') return Response.json({ workspaces: [{ workspace: 'desk' }] });
    if (pathname === '/api/login/providers') return Response.json({ providers: [provider], pi: { available: true } });
    if (pathname === '/api/login/models') return Response.json({ models: [{ id: 'saved-model' }] });
    if (pathname === '/api/login/models/probe') return Response.json({ models: ['probed-model'] });
    throw new Error(`unexpected request: ${pathname}`);
  });
  const flow = new LoginFlow({ client, transport: createLoginTransport(client, () => ({ close() {} })), workspaces, workspaceId: 'desk' });
  t.after(() => { flow.dispose(); client.dispose(); });
  await flow.connect(); await flow.next(); flow.chooseConnection('api'); await flow.next();
  if (phase === 'model probe') await flow.api.openProvider(provider.id, 'edit');
  const draft = flow.state.apiDraft;
  const read = () => phase === 'provider models' ? flow.api.openProvider(provider.id, 'edit') : flow.api.probe('');
  const first = read(); await entered.promise;
  device = { ...device, name: 'Renamed while ready' }; listeners.forEach(fn => fn());
  assert.equal(flow.state.loading, false);
  assert.equal(flow.state.apiProbing, false);
  if (phase === 'provider models') assert.equal(flow.state.error, loginCopy.modelUnavailable);
  else { assert.equal(flow.state.apiDraft, draft); assert.ok(flow.state.apiProbeError); }
  await read();
  const expected = phase === 'provider models' ? 'saved-model' : 'probed-model';
  assert.equal(flow.state.apiModels[0].id, expected);
  const settled = flow.snapshot(); late.resolve(); await first;
  assert.equal(flow.snapshot(), settled);
});
function fixture({ id = 'R', kind = 'ssh', start, read, cancel, answer, providers, open } = {}) {
  let device = { id, kind, state: 'ready', enabled: true, capabilities: ['login'] }, revision = 0, stream;
  let snapshot = { active: null, last: null, links: [] }, sequence = 0;
  const subscribers = new Set(), calls = [], completed = [], closed = [], warnings = [], disconnected = [], removed = [];
  const client = { deviceId: id, device: () => device, revision: () => revision,
    connection: async () => ({ baseUrl: 'http://127.0.0.1:12345', token: 'fixture' }),
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
    bridge: { ...Object.fromEntries(['listLoginProviders', 'listLoginModels', 'startLogin', 'respondLoginPrompt', 'cancelPrompt', 'cancelLogin', 'onLoginEvent', 'openLoginLink'].map(name => [name, () => assert.fail(`legacy preload ${name}`)])), openDeviceLoginLink: open || (async (...args) => { calls.push(['open', ...args]); return { ok: true }; }) },
    async api(route, options = {}) {
      calls.push([id, route, options]);
      if (route === '/api/window-open-options') return { workspaces: [{ workspace: 'desk' }] };
      if (route === '/api/login/providers') return providers || { pi: { available: true }, providers: [{ id: 'deepseek', name: 'DeepSeek', authTypes: ['api_key'], loggedIn: false }] };
      if (route.startsWith('/api/login/models?')) return { models: [{ id: `${id}-model`, name: id }] };
      if (route === '/api/login/state') return read ? read(snapshot) : structuredClone(snapshot);
      if (route === '/api/login') {
        const loginId = `login-${++sequence}`; snapshot = { active: { loginId, notifications: [], prompts: [] }, last: null, links: [] };
        return start ? start(loginId) : { loginId };
      }
      if (route.startsWith('/api/login/prompts/')) { if (answer) return answer(); return { ok: true }; }
      if (options.method === 'DELETE') {
        if (cancel) return cancel(route);
        emit({ type: 'login_cancelled', loginId: route.split('/').at(-1) }); return { ok: true };
      }
      assert.fail(route);
    },
  };
  const transport = createLoginTransport(client, options => { stream = options; options.onState('connected'); options.onEvent({ type: 'login_state', ...structuredClone(snapshot) }); return { close() {} }; });
  const flow = new LoginFlow({ client, transport, workspaces, workspaceId: 'desk', onCompleted: id => completed.push(id), onClosed: () => closed.push(true), onWarning: value => warnings.push(value), onDisconnected: () => disconnected.push(true), onRemoved: () => removed.push(true) });
  function emit(event) {
    if (event.loginId === snapshot.active?.loginId) {
      if (event.type === 'login_notification') snapshot.active.notifications.push(event.notification);
      if (event.type === 'login_prompt') snapshot.active.prompts.push({ promptId: event.promptId, prompt: event.prompt });
      if (event.type === 'login_prompt_closed') snapshot.active.prompts = snapshot.active.prompts.filter(p => p.promptId !== event.promptId);
      if (['login_completed', 'login_cancelled', 'login_error'].includes(event.type)) snapshot = { active: null, last: event, links: [] };
    }
    stream.onEvent(event);
  }
  return { flow, client, calls, completed, closed, warnings, disconnected, removed, emit,
    snapshot(value) { snapshot = value; }, stream: () => stream,
    async ready() { await flow.connect(); flow.update({ connectionMethod: 'account', step: 3, provider: 'deepseek', authType: 'api_key', models: [{ id: `${id}-model`, name: id }], model: `${id}-model` }); },
    change(value) { device = value === null ? undefined : { ...device, ...value }; revision++; [...subscribers].forEach(fn => fn(device)); },
    deletes: () => calls.filter(call => call[2]?.method === 'DELETE'),
  };
}

for (const step of [0, 1, 2, 3]) test(`B-E step ${step}: disconnect returns to device selection without a start`, async t => {
  const h = fixture(); t.after(() => h.flow.dispose()); await h.ready(); h.flow.update({ step });
  h.change({ state: 'offline' }); assert.equal(h.disconnected.length, 1); assert.equal(h.flow.state.step, 0); assert.equal(h.flow.canNext(), false); assert.equal(h.deletes().length, 0);
});
for (const state of ['offline', 'disabled']) for (const phase of ['G', 'H', 'I']) test(`${phase}: ${state} retains the login and a reconnect snapshot restores current UI`, async t => {
  const h = fixture(); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  if (phase === 'H') h.emit({ type: 'login_notification', loginId: 'login-1', notification: { type: 'device_code', userCode: 'TEST', verificationUri: 'https://example.test/device' } });
  if (phase === 'I') h.emit({ type: 'login_prompt', loginId: 'login-1', promptId: 'old', prompt: { type: 'text', message: 'old' } });
  const oldStream = h.stream(); h.change({ state, enabled: state !== 'disabled' });
  assert.equal(h.flow.state.busy, true); assert.equal(h.flow.state.disconnected, true); assert.equal(h.disconnected.length, 0);
  oldStream.onEvent({ type: 'login_completed', loginId: 'login-1', windowId: 'stale' }); assert.deepEqual(h.completed, []);
  h.snapshot({ active: { loginId: 'login-1', notifications: [{ type: 'device_code', userCode: 'NEW', verificationUri: 'https://example.test/new' }], prompts: [{ promptId: 'new', prompt: { type: 'secret', message: 'new' } }] }, last: null, links: [] });
  h.change({ state: 'ready', enabled: true }); await flush();
  assert.equal(h.flow.state.notification.userCode, 'NEW'); assert.equal(h.flow.state.prompt.id, 'new'); assert.equal(h.flow.state.disconnected, false);
});
for (const type of ['login_completed', 'login_cancelled', 'login_error']) test(`reconnect last ${type} settles the matching login`, async t => {
  const h = fixture(); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start(); h.change({ state: 'offline' });
  h.snapshot({ active: null, last: { type, loginId: 'login-1', windowId: 'new', code: 'login_failed', message: 'Login failed: Error' }, links: [] });
  h.change({ state: 'ready' }); await flush(); assert.equal(h.flow.state.busy, false);
  assert.deepEqual(h.completed, type === 'login_completed' ? ['new'] : []);
  if (type !== 'login_completed') assert.ok(h.flow.state.error);
});
test('lost login: backend restart with an empty snapshot releases normal and locked-create flows', async t => {
  for (const locked of [false, true]) {
    const h = fixture(); t.after(() => h.flow.dispose()); await h.ready();
    if (locked) { h.flow.setWorkspaces([{ ...workspaces[0], lockedMouse: 'fixture' }]); h.flow.update({ step: 0 }); await h.flow.next(); }
    else await h.flow.start();
    h.change({ state: 'backend_down' }); assert.equal(h.flow.state.busy, true); assert.equal(h.flow.loginId, 'login-1');
    h.snapshot({ active: null, last: null, links: [] }); h.change({ state: 'ready' }); await flush();
    assert.equal(h.flow.state.busy, false); assert.equal(h.flow.loginId, null); assert.equal(h.flow.cancelRequested, false);
    assert.equal(h.flow.state.starting, false); assert.equal(h.flow.state.cancelling, false); assert.equal(h.flow.state.error, loginCopy.lost);
    assert.equal(h.flow.state.step, locked ? 0 : 3); assert.deepEqual(h.completed, []); assert.equal(await h.flow.cancel(true), true);
  }
});
test('lost login: cancel then close waits for the empty snapshot and closes exactly once', async t => {
  const deletion = deferred(), reading = deferred(); let delay = false;
  const h = fixture({ cancel: () => deletion.promise, read: snapshot => delay ? reading.promise : structuredClone(snapshot) }); t.after(() => h.flow.dispose());
  await h.ready(); await h.flow.start(); delay = true;
  const cancelling = h.flow.cancel(); assert.equal(await h.flow.cancel(true), false);
  deletion.reject(Object.assign(Error('gone'), { status: 404 })); await flush();
  assert.equal(h.flow.state.busy, true); assert.equal(h.flow.state.cancelling, true); assert.equal(h.closed.length, 0);
  const snapshot = { active: null, last: null, links: [] }; reading.resolve(snapshot); await cancelling;
  assert.equal(h.closed.length, 1); assert.equal(h.flow.state.busy, false); assert.equal(h.flow.state.cancelling, false);
  assert.equal(h.flow.loginId, null); assert.equal(h.flow.cancelRequested, false); assert.equal(h.flow.state.error, loginCopy.lost);
  h.emit({ type: 'login_state', ...snapshot }); assert.equal(h.closed.length, 1); assert.deepEqual(h.completed, []); assert.equal(h.deletes().length, 1);
});
test('lost login: a different active login is not adopted or cancelled', async t => {
  const h = fixture(); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  h.snapshot({ active: { loginId: 'other', prompts: [], notifications: [] }, last: { loginId: 'older', type: 'login_completed', windowId: 'wrong' }, links: [] });
  await h.flow.syncState(); assert.equal(h.flow.state.busy, false); assert.equal(h.flow.loginId, null);
  assert.equal(h.flow.state.error, loginCopy.lost); assert.equal(h.flow.state.step, 3); assert.deepEqual(h.completed, []); assert.equal(h.deletes().length, 0);
});
test('F: cancel/close before 202 waits for its id and sends exactly one DELETE', async t => {
  const gate = deferred(), h = fixture({ start: () => gate.promise }); t.after(() => h.flow.dispose()); await h.ready(); const running = h.flow.start();
  assert.equal(h.flow.state.starting, true); await h.flow.cancel(true); await h.flow.cancel(true); assert.equal(h.deletes().length, 0);
  gate.resolve({ loginId: 'login-1' }); await running; assert.equal(h.deletes().length, 1); assert.equal(h.deletes()[0][1], '/api/login/login-1'); assert.equal(h.closed.length, 1);
});
test('F: lost device returns to A and a late 202 cannot attach or cancel elsewhere', async t => {
  const gate = deferred(), h = fixture({ start: () => gate.promise }); t.after(() => h.flow.dispose()); await h.ready(); const running = h.flow.start();
  h.change({ state: 'offline' }); gate.resolve({ loginId: 'login-1' }); await running;
  assert.equal(h.flow.state.busy, false); assert.equal(h.flow.loginId, null); assert.equal(h.disconnected.length, 1); assert.equal(h.deletes().length, 0);
});
test('F: rejected POST after close settles without inventing an id', async t => {
  const gate = deferred(), h = fixture({ start: () => gate.promise }); t.after(() => h.flow.dispose()); await h.ready(); const running = h.flow.start(); await h.flow.cancel(true);
  gate.reject(Error('failed')); await running; assert.equal(h.closed.length, 1); assert.equal(h.deletes().length, 0);
});
test('409 keeps the original id and never cancels until the explicit button action', async t => {
  const h = fixture({ start: async () => { throw Object.assign(Error('busy'), { status: 409, code: 'login_in_progress', loginId: 'other-original' }); } }); t.after(() => h.flow.dispose());
  await h.ready(); await h.flow.start(); assert.equal(h.flow.state.conflictId, 'other-original'); assert.equal(h.deletes().length, 0);
  h.snapshot({ active: { loginId: 'other-later', notifications: [], prompts: [] }, last: null });
  await h.flow.cancelConflict(); assert.equal(h.deletes().length, 1); assert.equal(h.deletes()[0][1], '/api/login/other-original');
});
for (const type of ['auth_url', 'device_code']) test(`${type}: automatic browser opening follows policy and snapshot replay never repeats it`, async t => {
  const h = fixture(); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  const notification = { type, url: 'https://example.test/auth', verificationUri: 'https://example.test/device', userCode: 'TEST' };
  h.emit({ type: 'login_notification', loginId: 'login-1', notification });
  h.emit({ type: 'login_state', active: { loginId: 'login-1', notifications: [notification], prompts: [] } }); await flush();
  assert.equal(h.calls.filter(call => call[0] === 'open').length, type === 'auth_url' ? 1 : 0);
});
test('opening failure is nonfatal and manual link retry remains available', async t => {
  let count = 0; const h = fixture({ open: async () => { count++; throw Error('browser'); } }); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  h.emit({ type: 'login_notification', loginId: 'login-1', notification: { type: 'auth_url', url: 'https://example.test/auth' } }); await flush();
  assert.equal(h.flow.state.busy, true); assert.equal(h.flow.state.linkError, loginCopy.linkFailed); await h.flow.openLink('https://example.test/auth'); assert.equal(count, 2);
});
test('newest prompt wins, old close is ignored, prompt 404 is human and answers never enter flow state', async t => {
  const h = fixture({ answer: async () => { throw Object.assign(Error('gone'), { status: 404 }); } }); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  for (const promptId of ['one', 'two']) h.emit({ type: 'login_prompt', loginId: 'login-1', promptId, prompt: { type: 'secret', message: 'enter' } });
  h.emit({ type: 'login_prompt_closed', loginId: 'login-1', promptId: 'one' }); assert.equal(h.flow.state.prompt.id, 'two');
  await h.flow.respond('two', 'fixture-secret'); assert.equal(h.flow.state.error, loginCopy.expiredPrompt); assert.equal(h.flow.state.prompt, null); assert.ok(!JSON.stringify(h.flow.state).includes('fixture-secret'));
});
for (const [code, window, expected] of [
  ['window_failed', { error: '工作区已经有人了' }, /登录成功了，但没能建窗口 \/ 换模型：工作区已经有人了/],
  ['window_failed', {}, /^登录成功了，但没能建窗口 \/ 换模型$/],
  ['window_failed', { error: 'agent roster is invalid', details: ['名字被占了', '权限不对'] }, /^登录成功了，但没能建窗口 \/ 换模型：agent roster is invalid：名字被占了；权限不对$/],
  ['pi_not_found', undefined, /这台设备上没找到 pi/], ['claude_not_installed', undefined, /尚未安装 Claude Code/], ['login_failed', undefined, /登录失败： Error/],
]) test(`error ${code} ${JSON.stringify(window)} returns to authorization`, async t => {
  const h = fixture(); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  h.emit({ type: 'login_error', loginId: 'login-1', code, window, message: 'Login failed: Error', installUrl: code === 'claude_not_installed' ? 'https://example.test/install' : undefined });
  assert.match(h.flow.state.error, expected); assert.equal(h.flow.state.step, 3); assert.equal(h.flow.state.busy, false); assert.equal(h.flow.canNext(), true);
  if (code === 'claude_not_installed') { await h.flow.openLink(h.flow.state.installUrl); assert.equal(h.calls.at(-1)[1], 'https://example.test/install'); }
});
for (const close of [false, true]) test(`G/J: cancel ${close ? 'via close' : 'button'} waits for terminal event and ignores duplicate clicks`, async t => {
  const gate = deferred(), h = fixture({ cancel: () => gate.promise }); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  const first = h.flow.cancel(close); await flush(); h.flow.cancel(close); assert.equal(h.deletes().length, 1); assert.equal(h.flow.state.busy, true);
  h.emit({ type: 'login_cancelled', loginId: 'login-1' }); gate.resolve({ ok: true }); await first;
  assert.equal(h.flow.state.busy, false); assert.equal(h.closed.length, close ? 1 : 0); assert.equal(h.flow.state.error, loginCopy.cancelled);
});
test('J: offline cancellation waits for reconnect; closing offline warns without sending elsewhere', async t => {
  const h = fixture(); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start(); h.change({ state: 'offline' });
  await h.flow.cancel(); assert.equal(h.flow.state.cancelling, true); assert.equal(h.deletes().length, 0);
  h.change({ state: 'ready' }); await flush(); assert.equal(h.deletes().length, 1); assert.equal(h.flow.state.busy, false);
  await h.flow.start(); h.change({ state: 'offline' }); assert.equal(await h.flow.cancel(true), true); h.flow.dispose(); assert.equal(h.warnings[0], loginCopy.abandoned); assert.equal(h.deletes().length, 1);
});
test('J: completion still wins while cancellation is pending', async t => {
  const gate = deferred(), h = fixture({ cancel: () => gate.promise }); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start(); const cancelling = h.flow.cancel(true);
  h.emit({ type: 'login_completed', loginId: 'login-1', windowId: 'new' }); gate.resolve({ ok: true }); await cancelling;
  assert.deepEqual(h.completed, ['new']); assert.equal(h.closed.length, 0);
});
for (const phase of ['A', 'B', 'F', 'G', 'H', 'I', 'J']) test(`${phase}: foreign login events never change this flow`, async t => {
  const gate = deferred(), h = fixture({ ...(phase === 'F' ? { start: () => gate.promise } : {}), cancel: async () => ({ ok: true }) }); t.after(() => h.flow.dispose()); await h.ready();
  if (!['A', 'B'].includes(phase)) { const pending = h.flow.start(); if (phase !== 'F') await pending; }
  if (phase === 'J') await h.flow.cancel();
  const before = JSON.stringify(h.flow.state);
  for (const type of ['login_prompt', 'login_notification', 'login_completed', 'login_error', 'login_cancelled']) h.emit({ type, loginId: 'foreign', promptId: 'x', prompt: {}, notification: { type: 'auth_url', url: 'https://example.test/foreign' }, windowId: 'wrong' });
  assert.equal(JSON.stringify(h.flow.state), before); assert.deepEqual(h.completed, []);
  if (phase === 'F') { gate.resolve({ loginId: 'login-1' }); await h.flow.running; }
});
for (const active of [false, true]) test(`removed device closes without any further request (${active ? 'running' : 'idle'})`, async () => {
  const h = fixture(); await h.ready(); if (active) await h.flow.start(); const count = h.calls.length;
  h.change(null); await flush(); assert.equal(h.removed.length, 1); assert.equal(h.calls.length, count); assert.equal(h.flow.disposed, true);
});
test('late state cannot restore an already finished login or overwrite a newer prompt', async t => {
  let delay = false; const gate = deferred(), h = fixture({ read: snapshot => delay ? gate.promise : structuredClone(snapshot) }); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  delay = true; const reading = h.flow.syncState(); h.emit({ type: 'login_completed', loginId: 'login-1', windowId: 'done' });
  gate.resolve({ active: { loginId: 'login-1', notifications: [], prompts: [{ promptId: 'stale', prompt: {} }] }, last: null }); await reading;
  assert.equal(h.flow.state.prompt, null); assert.equal(h.flow.state.busy, false); assert.deepEqual(h.completed, ['done']);
});
test('202 is not completion; a backend that completed before 202 is recovered through state', async t => {
  const gate = deferred(), h = fixture({ start: () => gate.promise }); t.after(() => h.flow.dispose()); await h.ready(); const pending = h.flow.start();
  h.emit({ type: 'login_completed', loginId: 'login-1', windowId: 'early' }); assert.deepEqual(h.completed, []);
  gate.resolve({ loginId: 'login-1' }); await pending; assert.deepEqual(h.completed, ['early']);
});
test('two real clients route providers/models/custom settings/start/prompts/cancel and SSE credentials to their own device', async () => {
  const devices = ['A', 'B'].map(id => ({ id, state: 'ready', capabilities: ['login', 'login-custom-providers'] })), calls = [], streams = [];
  const source = { devices: () => devices, subscribe: () => () => {}, localBridge: () => ({}), connection: async id => ({ baseUrl: `http://127.0.0.1:${id === 'A' ? 41001 : 41002}`, token: `fixture-${id}` }) };
  for (const device of devices) {
    const client = createDeviceClient(source, device.id, async (url, options) => { calls.push([device.id, url, options]); return Response.json({ models: [], providers: [], provider: { id: 'custom' }, loginId: device.id }); });
    const transport = createLoginTransport(client, options => { streams.push(options); return { close() {} }; });
    const off = transport.subscribe(() => {}, () => {});
    await transport.providers(); await transport.models('deepseek'); await transport.addProvider({ name: 'X' }); await transport.updateProvider('custom', { name: 'Y' }); await transport.deleteProvider('custom'); await transport.probeModels({ baseUrl: 'https://example.test', api: 'openai-completions', key: '[redacted]' }); await transport.start({ workspaceId: 'desk' }); await transport.answer('p', 'fake'); await transport.cancelPrompt('p'); await transport.cancel(device.id);
    assert.equal((await streams.at(-1).getConnection()).token, `fixture-${device.id}`); off(); client.dispose();
  }
  for (const [id, url, options] of calls) { const parsed = new URL(url); assert.equal(parsed.port, id === 'A' ? '41001' : '41002'); assert.equal(options.headers.Authorization, `Bearer fixture-${id}`); assert.ok(!url.includes('fixture-')); assert.equal(parsed.searchParams.has('key'), false); }
  assert.equal(calls.length, 20);
});
test('remote link bridge binds the selected device id and never exposes old login methods', async () => {
  const calls = [], devices = [{ id: 'L', kind: 'local' }, { id: 'R', kind: 'ssh' }];
  const source = createDeviceSource({ listDevices: async () => ({ ok: true, value: devices }), openDeviceLoginLink: (...args) => calls.push(args) }); await source.ready;
  await source.localBridge('R').openDeviceLoginLink('https://example.test/auth'); assert.deepEqual(calls, [['R', 'https://example.test/auth']]); assert.equal(source.localBridge('R').startLogin, undefined); source.dispose();
});
test('real App routes one login-expiry snapshot through sidebar, header, banner, notification and relogin entry', async t => {
  const login = { needed: true, since: '2026-10-23T10:00:00Z', message: '后台原话' };
  const h = await deviceHarness({ localAndRemote: true, statuses: { A: { state: 'busy', login } } }); t.after(h.close);
  await flush();
  const sidebar = h.sidebarNodes().find(node => node.type?.name === 'WindowRow');
  assert.equal(sidebar.props.status, 'login-required');
  assert.equal(h.notifications.length, 1); h.nodes('A'); h.nodes('A'); assert.equal(h.notifications.length, 1);
  h.notifications[0].onclick(); await flush();
  assert.deepEqual(h.bridgeCalls.filter(call => call[0] === 'focus'), [['focus']]);
  const app = h.nodes('A');
  assert.equal(app.find(node => node.type?.name === 'ConversationHeader').props.status, 'login-required');
  const notices = app.find(node => node.type?.name === 'ConversationNotices');
  const banner = React.Children.toArray(notices.type(notices.props).props.children).find(node => node.type.name === 'LoginExpiryBanner');
  assert.equal(banner.props.login.message, '后台原话'); assert.equal(banner.props.canRelogin, true);
  banner.props.onRelogin();
  const dialog = h.nodes('A').find(node => node.type?.name === 'LoginDialog');
  assert.equal(dialog.props.reloginWindowId, 'x'); assert.equal(dialog.props.selectedWindowId, 'x');
});

test('real App hands the model failure message to the conversation banner while the sidebar and header keep only the four words', async t => {
  const modelFailure = { message: 'stopReason: length', at: '2026-11-21T06:28:00Z' };
  const h = await deviceHarness({ localAndRemote: true, statuses: { A: { state: 'idle', modelFailure } } }); t.after(h.close);
  await flush(); await h.choose('A');
  const app = h.nodes('A');
  const notices = app.find(node => node.type?.name === 'ConversationNotices');
  const banner = React.Children.toArray(notices.type(notices.props).props.children).find(node => node.type.name === 'LoginExpiryBanner');
  assert.equal(banner.props.modelFailure.message, 'stopReason: length');
  assert.equal(app.find(node => node.type?.name === 'ConversationHeader').props.modelFailure.message, 'stopReason: length');
});

test('real App device handoff opens the target login with its own roster and completion selection', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  const text = node => typeof node === 'string' ? node : React.Children.toArray(node?.props?.children).map(text).join('');
  h.nodes('A').find(node => node.props.className === 'dashboard-card' && text(node).includes('登录')).props.onClick();
  const origin = h.nodes('A').find(node => node.type.name === 'LoginDialog'); assert.equal(origin.props.skipDevice, false);
  origin.props.onSelectDevice('B'); h.nodes('B');
  assert.equal(h.nodes('A').some(node => node.type.name === 'LoginDialog'), false);
  const destination = h.nodes('B').find(node => node.type.name === 'LoginDialog'); assert.equal(destination.props.skipDevice, true); assert.equal(destination.props.client.deviceId, 'B'); assert.equal(destination.props.workspaces[0].displayName, 'B');
  await destination.props.onCompleted('x'); await flush(); assert.ok(h.nodes('B').find(node => node.props['data-device'] === 'B' && node.props.hidden === false));
  assert.ok(h.nodes('B').find(node => node.type.name === 'ConversationHeader' && node.props.name === 'B window'));
  const recent = h.requests.filter(row => ['/api/agents/status', '/api/workspaces'].includes(row.route)).slice(-2); assert.ok(recent.every(row => row.id === 'B'));
  h.nodes('B').find(node => node.props['aria-label'] === '在B新建窗口').props.onClick(); assert.equal(h.nodes('B').find(node => node.type.name === 'LoginDialog').props.skipDevice, true);
  const dialog = h.nodes('B').find(node => node.type.name === 'LoginDialog'); await h.roster(h.source.devices().filter(d => d.id === 'A')); dialog.props.onRemoved(); h.nodes('A');
  assert.ok(h.nodes('A').some(node => node.props.className === 'live-notice' && text(node).includes(loginCopy.removed)));
});
for (const id of ['A', 'B']) test(`actual App settings on ${id} opens that busy window directly, routes reads there and does not contaminate later new-window entry`, async t => {
  const h = await deviceHarness({ localAndRemote: true }); t.after(h.close); h.select(id); await h.choose(id);
  h.event(id, { type: 'state', state: 'busy' });
  h.nodes(id).find(n => n.props['aria-label'] === '窗口设置').props.onClick();
  const settings = h.nodes(id).find(n => n.type.name === 'WindowSettings');
  assert.equal(settings.props.transport, 'local'); assert.equal(settings.props.client.deviceId, id);
  assert.equal(typeof settings.props.onChangeBrain, 'function'); settings.props.onChangeBrain();
  assert.equal(h.nodes(id).some(n => n.type.name === 'WindowSettings'), false);
  const dialog = h.nodes(id).find(n => n.type.name === 'LoginDialog');
  assert.equal(dialog.props.client.deviceId, id); assert.equal(dialog.props.skipDevice, true); assert.equal(dialog.props.selectedWorkspaceId, 'desk'); assert.equal(dialog.props.selectedWindowId, 'x');
  const html = renderToStaticMarkup(React.createElement(dialog.type, dialog.props)); assert.match(html, /选怎么连/); assert.doesNotMatch(html, /<h2[^>]*>选择工作区和窗口/);
  const before = h.requests.length, transport = createLoginTransport(dialog.props.client, () => ({ close() {} }));
  const flow = new LoginFlow({ client: dialog.props.client, transport, workspaces: dialog.props.workspaces, windows: dialog.props.windows, workspaceId: dialog.props.selectedWorkspaceId, windowId: dialog.props.selectedWindowId }); t.after(() => flow.dispose());
  await flow.connect(); const models = await transport.models('deepseek'); assert.equal(models[0].id, `${id}-model`);
  const reads = h.requests.slice(before).filter(row => row.route.startsWith('/api/login/')); assert.deepEqual(reads.map(row => [row.id, row.route]), [[id, '/api/login/providers'], [id, '/api/login/models']]);
  dialog.props.onClose(); h.nodes(id).find(n => n.props['aria-label'] === `在${id}新建窗口`).props.onClick();
  assert.equal(h.nodes(id).find(n => n.type.name === 'LoginDialog').props.selectedWindowId, '');
});

test('A: device rows read independently, show environment/no-pi and disable offline/old rows', async t => {
  const slow = deferred(), chosen = [], calls = [];
  const devices = [
    { id: 'A', name: 'A', state: 'ready', capabilities: ['login'] }, { id: 'B', name: 'B', state: 'ready', capabilities: ['login'] },
    { id: 'down', name: 'Down', state: 'offline', capabilities: ['login'] }, { id: 'old', name: 'Old', state: 'ready', capabilities: [] },
  ];
  const clients = new Map(devices.map(device => [device.id, { revision: () => 0, api: async () => { calls.push(device.id); return device.id === 'B' ? slow.promise : { pi: { available: false }, providers: [{ id: 'claude', name: 'Claude', loggedIn: true }, { id: 'deepseek', name: 'DeepSeek', loggedIn: true, authSource: 'environment', authLabel: 'FIXTURE_KEY' }] }; } }]));
  const login = fixture({ id: 'B' });
  const parent = mounted('LoginDialog.jsx', { flow: login.flow, workspaces, devices, deviceClient: id => clients.get(id), onSelectDevice: id => chosen.push(id), onClose() {} }); t.after(parent.close);
  const deviceProps = () => nodes(parent.render()).find(n => n.type?.name === 'LoginDevices').props;
  const h = mounted('LoginDevices.jsx', deviceProps()); t.after(h.close); h.render(); await flush();
  let tree = h.render(), html = renderToStaticMarkup(tree); assert.match(html, /Claude、DeepSeek/); assert.match(html, /FIXTURE_KEY/); assert.match(html, /没找到 pi/); assert.match(html, /正在读/); assert.deepEqual(calls, ['A', 'B']);
  const buttons = nodes(tree).filter(n => n.type === 'button'); assert.equal(buttons[2].props.disabled, true); assert.equal(buttons[3].props.disabled, true); buttons[0].props.onClick();
  nodes(parent.render()).filter(n => n.type === 'button').at(-1).props.onClick(); assert.deepEqual(chosen, ['A']);
  parent.render({ devices: devices.map(d => d.id === 'A' ? { ...d, state: 'offline' } : d) }); assert.equal(nodes(parent.render()).filter(n => n.type === 'button').at(-1).props.disabled, true);
  slow.resolve({ pi: { available: true }, providers: [] }); await flush();
});
for (const leavePicker of [true, false]) test(`device picker ${leavePicker ? 'reentry clears' : 'continuous mount retains'} its selection after disconnect and recovery`, async t => {
  let devices = ['A', 'B'].map(id => ({ id, name: id, state: 'ready', capabilities: ['login'] })), revision = 0, child;
  const subscribers = new Set(), connection = deferred();
  const client = { deviceId: 'A', device: () => devices[0], revision: () => revision, connection: () => connection.promise,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
    async api(route) { assert.equal(route, '/api/login/providers'); return { providers: [], pi: { available: false } }; },
  };
  const parent = mounted('LoginDialog.jsx', { client, devices, deviceClient: () => client, workspaces, windows: {}, onClose() {}, onSelectDevice() { assert.fail('current device must not hand off'); } });
  t.after(() => { child?.close(); parent.close(); connection.resolve({}); });
  const picker = () => nodes(parent.render({ devices })).find(n => n.type?.name === 'LoginDevices');
  const next = () => nodes(parent.render()).find(n => n.type === 'footer').props.children;
  const proceed = () => nodes(next()).find(n => n.type === 'button');
  child = mounted('LoginDevices.jsx', picker().props); child.render(); await flush();
  const rows = () => nodes(child.render(picker().props)).filter(n => n.type === 'button');
  rows()[0].props.onClick(); assert.equal(proceed().props.disabled, false);
  if (leavePicker) { proceed().props.onClick(); assert.equal(picker(), undefined); child.close(); child = null; }
  assert.equal(subscribers.size, 2);
  const change = state => { devices = devices.map(d => d.id === 'A' ? { ...d, state } : d); revision++; [...subscribers].forEach(fn => fn()); };
  change('offline'); assert.ok(picker());
  if (leavePicker) child = mounted('LoginDevices.jsx', picker().props);
  assert.equal(proceed().props.disabled, true);
  change('ready'); await flush();
  assert.deepEqual(rows().filter(n => n.props['aria-pressed']).map(n => devices.find(device => nodes(n).some(part => React.Children.toArray(part.props?.children).includes(device.name)))?.name), leavePicker ? [] : ['A']);
  assert.equal(proceed().props.disabled, leavePicker);
  rows()[0].props.onClick(); assert.equal(proceed().props.disabled, false);
});
for (const [count, skipDevice, expected] of [[2, false, true], [2, true, false], [1, false, false]]) test(`device step count=${count} workspace-entry=${skipDevice}`, async t => {
  const h = fixture(); await h.flow.connect(); t.after(() => h.flow.dispose());
  const devices = Array.from({ length: count }, (_, i) => ({ id: String(i), state: 'ready', capabilities: ['login'] }));
  const dialog = mounted('LoginDialog.jsx', { flow: h.flow, client: h.client, devices, deviceClient: () => h.client, workspaces, skipDevice, onClose() {} }); t.after(dialog.close);
  assert.equal(nodes(dialog.render()).some(node => node.type.name === 'LoginDevices'), expected);
});
test('API preset filter stays in its section and remote window settings hide Finder', async t => {
  const providers = [
    { id: 'other', name: 'Other', authTypes: ['api_key'] }, { id: 'kimi-coding', name: 'Kimi', authTypes: ['api_key', 'oauth'] }, { id: 'deepseek', name: 'DeepSeek', authTypes: ['api_key'] },
    { id: 'claude', name: 'Claude', authTypes: ['oauth'] }, { id: 'openai-codex', name: 'Codex', authTypes: ['oauth'] },
  ];
  const picker = mounted('LoginProviderChoices.jsx', { method: 'api', providers, onPreset() {}, onCustom() {}, onRelay() {}, onDirect() {}, onEdit() {} }); t.after(picker.close);
  let tree = picker.render(); const filter = nodes(tree).find(n => n.type === 'input' && n.props['aria-label'] === loginCopy.filterProviders); filter.props.onChange({ target: { value: 'deep' } });
  const html = renderToStaticMarkup(picker.render()); assert.match(html, /DeepSeek/); assert.doesNotMatch(html, />Other</); assert.match(html, /Claude API|自定义/);
  const h = fixture({ providers: { pi: { available: true }, providers } }); await h.flow.connect(); t.after(() => h.flow.dispose());
  h.flow.update({ connectionMethod: 'account', step: 3, provider: 'deepseek', authType: 'api_key', models: [{ id: 'R-model' }], model: 'R-model' });
  const dialog = mounted('LoginDialog.jsx', { flow: h.flow, workspaces, client: h.client, onClose() {} }); t.after(dialog.close); tree = dialog.render();
  assert.equal(nodes(tree).some(n => n.props['aria-label'] === '选择工作文件夹'), false); assert.match(renderToStaticMarkup(tree), /填那台设备上的路径/);
});
test('no pi leaves only Claude and no fabricated subscription choices', async t => {
  const h = fixture({ providers: { pi: { available: false }, providers: [{ id: 'claude', name: 'Claude', authTypes: ['oauth'], installed: false }] } }); t.after(() => h.flow.dispose()); await h.flow.connect();
  assert.deepEqual(h.flow.state.providers.map(p => p.id), ['claude']); assert.equal(h.flow.state.pi.available, false);
});
for (const id of ['A', 'B']) test(`ModelControls asks window device ${id} and failure keeps manual entry`, async t => {
  const calls = [], client = { revision: () => 0, api: async route => { calls.push([id, route]); return { models: [{ id: `${id}-model`, name: `${id} model` }] }; } };
  const h = mounted('ModelControls.jsx', { client, runner: 'pi', provider: 'deepseek', capabilities: { modelSelection: true, modelRequired: true }, ready: true, onSave: async () => ({}) }); t.after(h.close);
  const click = () => nodes(h.render()).find(n => n.props['aria-label'] === '选择模型').props.onClick(); await click();
  assert.deepEqual(calls, [[id, '/api/login/models?provider=deepseek']]); assert.match(renderToStaticMarkup(h.render()), new RegExp(`${id} model`));
  await click(); client.api = async () => { throw Object.assign(Error('old'), { status: 404 }); }; await click(); assert.match(renderToStaticMarkup(h.render()), /模型列表暂时不可用，可以手动填写/);
});
for (const code of ['forbidden', 'unknown_device', 'invalid_login_link', 'device_offline', 'login_unsupported', 'unknown_login_link']) test(`structured refusal ${code} is not treated as success`, async t => {
  const h = fixture({ open: async () => ({ ok: false, error: { code, message: 'fixture' } }) }); t.after(() => h.flow.dispose()); await h.ready(); await h.flow.start();
  h.emit({ type: 'login_notification', loginId: 'login-1', notification: { type: 'auth_url', url: 'https://example.test/auth' } }); await flush(); assert.equal(h.flow.state.linkError, loginCopy.linkFailed); assert.equal(h.flow.state.busy, true);
});
for (const [provider, expected] of [[{ installed: false }, '尚未安装 Claude Code'], [{ loggedIn: true }, '已登录'], [{ loggedIn: true, authSource: 'environment', authLabel: 'FIXTURE_KEY' }, '已配置（环境变量 FIXTURE_KEY）'], [{ loggedIn: false }, '登录后连接']]) test(`provider annotation ${expected}`, () => assert.equal(providerAuthText(provider), expected));
