import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createDeviceClient } from '../src/api.js';
import { createDeviceSource } from '../src/deviceSource.js';
import { addressKey } from '../src/fileAddress.js';
import notifyLoginExpiries from '../src/loginExpiryNotifications.js';
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const ok = value => ({ ok: true, value });
function fixture() {
  let devices = ['A', 'B'].map(id => ({ id, kind: 'ssh', state: 'ready' }));
  const listeners = new Set(), calls = [], values = new Map(['A', 'B'].map((id, i) => [id, { baseUrl: `http://127.0.0.1:${42001 + i}`, token: `fixture-${id}` }]));
  return { devices: () => devices, calls, values, localBridge: () => undefined,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    connection(id) { calls.push(id); return Promise.resolve(values.get(id)); },
    change(id, next) { devices = devices.map(device => device.id === id ? { ...device, ...next } : device); listeners.forEach(fn => fn()); },
  };
}

test('project API errors preserve detail and suggestion through the real device client', async t => {
  const client = createDeviceClient(fixture(), 'A', async () => ({
    ok: false, status: 409, json: async () => ({ error: 'prefix_taken', detail: 'prefix already used', suggestion: 'PJA' }),
  }));
  t.after(client.dispose);
  await assert.rejects(client.api('/api/projects', { method: 'POST', body: { name: 'demo', prefix: 'PJ' } }), error => {
    assert.equal(error.message, 'prefix_taken');
    assert.equal(error.detail, 'prefix already used');
    assert.equal(error.suggestion, 'PJA');
    assert.equal(error.status, 409);
    return true;
  });
});

test('one source reads the authoritative roster, forwards explicit IDs and preserves event detail', async () => {
  let event, removed = 0; const calls = [];
  const local = { id: 'local', kind: 'local', name: '这台电脑', state: 'ready' };
  const bridge = { listDevices: async () => ok([local]), connection: async id => { calls.push(id); return ok({ baseUrl: 'http://127.0.0.1:1', token: 'fixture' }); }, onDevicesEvent(fn) { event = fn; return () => removed++; } };
  const source = createDeviceSource(bridge), seen = [];
  source.subscribe(() => seen.push(source.devices())); await source.ready;
  assert.deepEqual(source.devices(), [local]);
  for (const state of ['connecting', 'ready', 'backend_down', 'disabled']) {
    event([local, { id: 'A', kind: 'ssh', state, detail: 'fixture detail' }]);
    assert.equal(seen.at(-1)[1].state, state); assert.equal(seen.at(-1)[1].detail, 'fixture detail');
  }
  await source.connection('local'); await source.connection('A'); assert.deepEqual(calls, ['local', 'A']);
  event([local]); assert.equal(source.devices().length, 1);
  assert.notEqual(source.localBridge('local'), bridge); assert.throws(() => source.localBridge('A'), /不在清单/);
  source.dispose(); assert.equal(removed, 1);
});

test('a late initial roster cannot erase a newer event; unchanged devices retain connection identity', async t => {
  const initial = deferred(); let event;
  const source = createDeviceSource({ listDevices: () => initial.promise, onDevicesEvent(fn) { event = fn; }, connection: async id => ok({ baseUrl: 'http://127.0.0.1:1234', token: id }) });
  t.after(source.dispose);
  const local = { id: 'local', kind: 'local', state: 'ready' }, remote = { id: 'A', kind: 'ssh', state: 'ready' };
  event([local, remote]); initial.resolve(ok([local])); await source.ready;
  assert.equal(source.devices().length, 2);
  const client = createDeviceClient(source, 'local'); t.after(client.dispose); const first = client.connection(); await first;
  event([{ ...local }, { ...remote, state: 'offline' }]); assert.equal(client.connection(), first); assert.equal(client.revision(), 0);
});

test('remote bridge only exposes profile, pinned terminal and recovery capabilities; all registry mutations stay at the source', async t => {
  let event; const calls = [], local = { id: 'L', kind: 'local' }, remote = { id: 'R', kind: 'ssh' };
  const methods = ['importConversation', 'navigateBrowser', 'onBrowserState', 'openTerminal', 'onTerminalEvent', 'restartBackend', 'backendTail', 'installKimiCu', 'pickLoginDirectory', 'getProfile', 'setProfileName', 'setProfileAvatar', 'clearProfileAvatar', 'getSidebarProfile', 'setSidebarName', 'setSidebarAvatar', 'clearSidebarAvatar', 'setProfileSync', 'onProfileChanged', 'getAppUpdate', 'checkAppUpdate', 'onAppUpdate', 'focusMainWindow', 'convertAvatarImage', 'addDevice', 'renameDevice', 'removeDevice', 'setDeviceEnabled', 'retryDevice'];
  const replies = new Set(['openTerminal', 'restartBackend', 'backendTail', 'addDevice', 'renameDevice', 'removeDevice', 'setDeviceEnabled', 'retryDevice']);
  const bridge = { ...Object.fromEntries(methods.map(name => [name, (...args) => { calls.push([name, ...args]); return replies.has(name) ? ok(undefined) : undefined; }])), listDevices: async () => ok([local, remote]), onDevicesEvent(fn) { event = fn; } };
  const source = createDeviceSource(bridge); t.after(source.dispose); await source.ready;
  assert.notEqual(source.localBridge('L'), bridge);
  const limited = source.localBridge('R'); assert.deepEqual(Object.keys(limited).sort(), ['backendTail', 'checkAppUpdate', 'clearProfileAvatar', 'clearSidebarAvatar', 'convertAvatarImage', 'focusMainWindow', 'getAppUpdate', 'getProfile', 'getSidebarProfile', 'onAppUpdate', 'onDeviceTerminalsClosed', 'onProfileChanged', 'onTerminalEvent', 'openTerminal', 'restartBackend', 'setProfileAvatar', 'setProfileName', 'setProfileSync', 'setSidebarAvatar', 'setSidebarName']);
  limited.setProfileName('name'); await source.add({ sshTarget: 'fixture' }); await source.rename('R', 'new'); await source.setEnabled('R', false); await source.retry('R'); await source.remove('R');
  assert.deepEqual(calls, [['setProfileName', 'name'], ['addDevice', { sshTarget: 'fixture' }], ['renameDevice', 'R', 'new'], ['setDeviceEnabled', 'R', false], ['retryDevice', 'R'], ['removeDevice', 'R']]);
  limited.setSidebarName('Independent'); limited.setProfileSync(false); limited.getSidebarProfile();
  const changed = () => {}; limited.onProfileChanged(changed);
  assert.deepEqual(calls.slice(-4), [['setSidebarName', 'Independent'], ['setProfileSync', false], ['getSidebarProfile'], ['onProfileChanged', changed]]);
  limited.getAppUpdate(); limited.checkAppUpdate(); limited.onAppUpdate(changed);
  assert.deepEqual(calls.slice(-3), [['getAppUpdate'], ['checkAppUpdate'], ['onAppUpdate', changed]]);
  const bytes = new Uint8Array([1, 2]);
  for (const capability of [source, source.localBridge('L'), limited]) {
    capability.convertAvatarImage(bytes, 2048);
    assert.deepEqual(calls.at(-1), ['convertAvatarImage', bytes, 2048]);
  }
  event([local]); assert.throws(() => source.connection('R'), /不在清单/);
});

test('local and remote Hub capabilities share the same App implementation and preserve reply envelopes and unsubscribe', async t => {
  const calls = [], listeners = new Set(), value = { homeDeviceId: 'local', locked: null, busy: false, devices: [] };
  const bridge = {
    listDevices: async () => ok([{ id: 'local', kind: 'local' }, { id: 'R', kind: 'ssh' }]),
    getHub: async () => { calls.push(['get']); return ok(value); },
    setHub: async id => { calls.push(['set', id]); return { ok: false, error: { code: 'unknown_device', message: '设备不在清单里' } }; },
    retryHub: async () => { calls.push(['retry']); return ok(value); },
    onHubEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const source = createDeviceSource(bridge); t.after(source.dispose); await source.ready;
  assert.equal(source.localBridge('local').getHub, bridge.getHub);
  for (const id of ['local', 'R']) {
    const exposed = source.localBridge(id);
    assert.deepEqual(await exposed.getHub(), ok(value));
    assert.deepEqual(await exposed.setHub('missing'), { ok: false, error: { code: 'unknown_device', message: '设备不在清单里' } });
    assert.deepEqual(await exposed.retryHub(), ok(value));
    let received; const unsubscribe = exposed.onHubEvent(next => { received = next; });
    for (const fn of listeners) fn(value); assert.equal(received, value);
    unsubscribe(); assert.equal(listeners.size, 0);
  }
  assert.deepEqual(calls, [['get'], ['set', 'missing'], ['retry'], ['get'], ['set', 'missing'], ['retry']]);
});

test('local and remote login expiry notifications share only the App focus capability', async t => {
  let mainFocuses = 0, rendererFocuses = 0;
  const previousWindow = globalThis.window;
  globalThis.window = { focus() { rendererFocuses++; } };
  t.after(() => { globalThis.window = previousWindow; });
  const roster = [{ id: 'local', kind: 'local' }, { id: 'remote', kind: 'ssh' }];
  const source = createDeviceSource({
    listDevices: async () => ok(roster),
    onDevicesEvent: () => () => {},
    focusMainWindow() { mainFocuses++; },
  });
  t.after(source.dispose); await source.ready;
  for (const device of roster) {
    const client = createDeviceClient(source, device.id); t.after(client.dispose);
    const opened = []; let closed = false;
    const notification = notifyLoginExpiries({
      agents: { first: { login: { needed: true, since: `2026-10-23T15:00:0${device.id.length}Z` } } },
      seen: new Set(),
      createNotification: () => ({ close() { closed = true; } }),
      focusMainWindow: client.bridge?.focusMainWindow,
      onOpen: id => opened.push(id),
    });
    const before = mainFocuses;
    notification.onclick();
    assert.equal(mainFocuses - before, 1, device.id);
    assert.equal(rendererFocuses, 0, device.id);
    assert.deepEqual(opened, ['first'], device.id);
    assert.equal(closed, true, device.id);
  }
});

test('remote terminal bridge pins its device even when callers omit or forge the ID; local calls stay unchanged', async t => {
  const calls = [], callback = () => {}, removed = () => {};
  const bridge = { styleNonce: 'fixture-nonce', listDevices: async () => ok([{ id: 'local', kind: 'local' }, { id: 'A', kind: 'ssh' }, { id: 'B', kind: 'ssh' }]),
    openTerminal: async args => { calls.push(['open', args]); return ok({ id: `pty-${calls.length}` }); },
    writeTerminal: (...args) => { calls.push(['write', ...args]); return ok(undefined); }, resizeTerminal: (...args) => { calls.push(['resize', ...args]); return ok(undefined); }, closeTerminal: (...args) => { calls.push(['close', ...args]); return ok(undefined); },
    onTerminalEvent(fn) { calls.push(['listen', fn]); return removed; },
  };
  const source = createDeviceSource(bridge); t.after(source.dispose); await source.ready;
  for (const id of ['A', 'B']) {
    const remote = source.localBridge(id); assert.equal(remote.styleNonce, 'fixture-nonce'); assert.ok(Object.isFrozen(remote));
    for (const override of [{}, { deviceId: 'local' }, { deviceId: id === 'A' ? 'B' : 'A' }, { deviceId: undefined }]) {
      const args = { cwd: '/remote/desk', cols: 90, rows: 30, ...override }; const before = { ...args };
      await remote.openTerminal(args); assert.deepEqual(calls.at(-1), ['open', { ...args, deviceId: id }]); assert.deepEqual(args, before);
    }
    await remote.openTerminal(); assert.deepEqual(calls.at(-1), ['open', { deviceId: id }]);
    remote.writeTerminal(`${id}-pty`, '中文'); remote.resizeTerminal(`${id}-pty`, 100, 40); remote.closeTerminal(`${id}-pty`);
    assert.deepEqual(calls.slice(-3), [['write', `${id}-pty`, '中文'], ['resize', `${id}-pty`, 100, 40], ['close', `${id}-pty`]]);
    assert.equal(remote.onTerminalEvent(callback), removed); assert.deepEqual(calls.at(-1), ['listen', callback]);
  }
  const args = { cwd: '/local/desk', cols: 80, rows: 24 }; await source.localBridge('local').openTerminal(args);
  assert.deepEqual(calls.at(-1), ['open', args]); assert.equal(Object.hasOwn(calls.at(-1)[1], 'deviceId'), false);
});

test('one renderer adapter unwraps local and remote replies while preserving unrelated bridge fields', async t => {
  const importConversation = () => 'import';
  const bridge = {
    styleNonce: 'fixture-nonce',
    importConversation,
    listDevices: async () => ok([
      { id: 'local', kind: 'local' },
      { id: 'R', kind: 'ssh' },
    ]),
    addDevice: async () => ok({ id: 'added' }),
    renameDevice: async () => ({
      ok: false, error: { code: 'invalid_name', message: '主进程原话' },
    }),
    getPhoneDoor: async id => ({ state: 'none', url: null, message: id }),
    openPhoneDoor: async id => ({ state: 'ready', url: 'https://device:4000', message: id }),
    restartBackend: async id => id === 'local'
      ? { ok: false, error: { code: 'backend_down' } }
      : ok({ restarted: id }),
    openTerminal: async args => args.deviceId === 'R'
      ? { ok: false, error: { code: 'cwd_unavailable' } }
      : ok({ id: 'local-terminal' }),
  };
  Object.defineProperty(bridge, 'listDevices', { writable: false, configurable: false });
  const source = createDeviceSource(bridge); t.after(source.dispose); await source.ready;
  const local = source.localBridge('local');
  const remote = source.localBridge('R');

  assert.notEqual(local, bridge);
  assert.equal(local.styleNonce, 'fixture-nonce');
  assert.equal(local.importConversation, importConversation);
  assert.deepEqual(await source.add({ sshTarget: 'fixture' }), { id: 'added' });
  assert.deepEqual(await local.openTerminal({ cwd: '/local' }), { id: 'local-terminal' });
  assert.deepEqual(await remote.restartBackend(), { restarted: 'R' });
  assert.deepEqual(await remote.getPhoneDoor(), { state: 'none', url: null, message: 'R' });
  assert.deepEqual(await remote.openPhoneDoor(), { state: 'ready', url: 'https://device:4000', message: 'R' });
  await assert.rejects(source.rename('R', 'name'), error => (
    error.code === 'invalid_name' && error.message === '主进程原话'
  ));
  await assert.rejects(local.restartBackend('local'), error => (
    error.code === 'backend_down' && error.message === '设备操作失败'
  ));
  await assert.rejects(remote.openTerminal({ cwd: '/remote' }), error => (
    error.code === 'cwd_unavailable' && error.message === '终端操作失败'
  ));
});

test('source guard rejects legacy connection or status access outside deviceSource and global API exports', async () => {
  const root = new URL('../src/', import.meta.url);
  for (const file of readdirSync(root).filter(file => /\.[jt]sx?$/.test(file) && file !== 'deviceSource.js')) {
    const text = readFileSync(new URL(file, root), 'utf8');
    assert.doesNotMatch(text, /onServerStatus|mousecrew\s*(?:\?\.)?\s*\.?(?:connection|\[\s*['"]connection['"]\s*\])/u, file);
    assert.doesNotMatch(text, /\b(listDevices|onDevicesEvent)\b/u, file);
    assert.doesNotMatch(text, /(?:window|globalThis)(?:\.mousecrew|\[['"]mousecrew['"]\])/u, file);
  }
  const exports = await import('../src/api.js');
  assert.deepEqual(Object.keys(exports), ['createDeviceClient']);
});

test('connections require an explicit existing device and rejected calls can retry', async t => {
  const source = fixture(), client = createDeviceClient(source, 'A'); t.after(client.dispose);
  assert.throws(() => createDeviceClient(source), /指定设备/); assert.throws(() => createDeviceClient(source, 'missing'), /指定设备/);
  source.values.set('A', Promise.reject(new Error('not ready')));
  await assert.rejects(client.connection(), /not ready/);
  source.values.set('A', { baseUrl: 'http://127.0.0.1:42001', token: 'replacement' });
  assert.equal((await client.connection()).token, 'replacement'); assert.deepEqual(source.calls, ['A', 'A']);
});

test('A token rotation invalidates only A while B retains the same connection promise', async t => {
  const source = fixture(), a = createDeviceClient(source, 'A'), b = createDeviceClient(source, 'B'); t.after(() => { a.dispose(); b.dispose(); });
  const firstA = await a.connection(), firstB = b.connection(); await firstB;
  source.values.set('A', { ...firstA, token: 'replacement-A' }); source.change('A', { state: 'ready' });
  assert.equal((await a.connection()).token, 'replacement-A'); assert.equal(b.connection(), firstB);
  assert.deepEqual(source.calls, ['A', 'B', 'A']);
});

test('old connection failure cannot clear a newer connection and late old body is rejected', async t => {
  const source = fixture(), held = deferred(); source.values.set('A', held.promise);
  const body = deferred(), client = createDeviceClient(source, 'A', async () => ({ ok: true, json: () => body.promise })); t.after(client.dispose);
  const old = client.connection(); await Promise.resolve(); const rejection = assert.rejects(old, /old failure/);
  source.change('A', { state: 'ready' }); source.values.set('A', { baseUrl: 'http://127.0.0.1:42001', token: 'fresh' });
  const fresh = client.connection(); await fresh; held.reject(Error('old failure')); await rejection;
  assert.equal(client.connection(), fresh);
  const request = client.api('/api/status'); await Promise.resolve(); await Promise.resolve();
  source.change('A', { state: 'ready' }); body.resolve({ old: true });
  await assert.rejects(request, error => error.name === 'AbortError');
});

test('all resource adapters carry their own device credential; groups and window named group are separate', async t => {
  const source = fixture(), calls = [], clients = ['A', 'B'].map(id => createDeviceClient(source, id, async (url, options) => {
    calls.push({ id, url, options }); return Response.json({ locations: [], projects: [], project: {}, documents: [], document: {} });
  }));
  t.after(() => clients.forEach(client => client.dispose()));
  for (const client of clients) {
    await client.api('/api/status'); await client.readWindowAvatar('x'); await client.readProfile(); await client.readProfileAvatar();
    await client.readAttachment('group', { path: 'a' }); await client.readAttachment('group', { path: 'a' }, true);
    await client.fileService.locations(); await client.fileService.directory('desk', 'sub'); await client.fileService.file('desk', 'sub/a');
    await client.projectService.list(); await client.projectService.create('new'); await client.projectService.read('p', 'a.md'); await client.projectService.confirm('p', 'a.md', 'viewed');
    assert.notEqual(client.key('group', null), client.key('window', 'group'));
  }
  for (const call of calls) { assert.equal(call.options.headers.Authorization, `Bearer fixture-${call.id}`); assert.equal(new URL(call.url).port, call.id === 'A' ? '42001' : '42002'); assert.equal(call.options.redirect, 'error'); }
  assert.ok(calls.some(call => call.url.includes('/api/agent/group/attachment'))); assert.ok(calls.some(call => call.url.includes('/api/group/attachment')));
  assert.notEqual(addressKey({ deviceId: 'A', location: { id: 'desk' }, path: 'a', kind: 'file' }), addressKey({ deviceId: 'B', location: { id: 'desk' }, path: 'a', kind: 'file' }));
});

test('HTML preview adapter posts the authenticated address, returns a same-device URL and preserves refusal codes', async t => {
  const source = fixture(), calls = [], responses = [
    Response.json({ url: '/preview/0123456789abcdef0123456789abcdef', expiresAt: 'later' }),
    Response.json({ error: 'too big', code: 'too_large' }, { status: 413 }),
    Response.json({ error: 'protected', code: 'protected_path' }, { status: 403 }),
  ];
  const client = createDeviceClient(source, 'A', async (url, options) => { calls.push({ url, options }); return responses.shift(); }); t.after(client.dispose);
  const controller = new AbortController(), link = await client.fileService.preview('disk', 'tmp/page.html', { signal: controller.signal });
  assert.deepEqual(link, { url: 'http://127.0.0.1:42001/preview/0123456789abcdef0123456789abcdef', expiresAt: 'later' });
  assert.equal(calls[0].url, 'http://127.0.0.1:42001/api/preview'); assert.equal(calls[0].options.method, 'POST'); assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer fixture-A'); assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].options.body), { location: 'disk', path: 'tmp/page.html' });
  await assert.rejects(client.fileService.preview('home', 'huge.htm'), error => error.code === 'too_large' && error.status === 413);
  await assert.rejects(client.fileService.preview('disk', '.ssh/secret.html'), error => error.code === 'protected_path' && error.status === 403);
});

for (const status of [404, 500]) test(`non-JSON HTTP ${status} preserves status instead of exposing the parser error`, async t => {
  const client = createDeviceClient(fixture(), 'A', async () => new Response('<!DOCTYPE html><pre>fixture error</pre>', { status })); t.after(client.dispose);
  await assert.rejects(client.api('/api/usage/rows?limit=1'), error => error.status === status && error.message === `HTTP ${status}`);
});

for (const [status, loginId, retained] of [[409, 'original-login', true], [409, undefined, false], [409, 42, false], [500, 'not-a-conflict', false]]) test(`HTTP ${status} loginId ${loginId} is retained only for a string conflict id`, async t => {
  const client = createDeviceClient(fixture(), 'A', async () => Response.json({ error: 'fixture', code: 'login_in_progress', ...(loginId === undefined ? {} : { loginId }) }, { status })); t.after(client.dispose);
  await assert.rejects(client.api('/api/login', { method: 'POST', body: {} }), error => { assert.equal(Object.hasOwn(error, 'loginId'), retained); if (retained) assert.equal(error.loginId, loginId); return error.status === status && error.code === 'login_in_progress'; });
});

test('provider_in_use retains only safe window id/name pairs for the management dialog', async t => {
  const client = createDeviceClient(fixture(), 'A', async () => Response.json({ error: 'in use', code: 'provider_in_use', windows: [{ id: 'w1', name: 'One', secret: 'no' }, { id: 2, name: 'bad' }, null] }, { status: 409 })); t.after(client.dispose);
  await assert.rejects(client.api('/api/login/providers/custom', { method: 'DELETE' }), error => {
    assert.deepEqual(error.windows, [{ id: 'w1', name: 'One' }]);
    return error.code === 'provider_in_use';
  });
});

for (const [label, upstreamStatus, retained] of [['integer 404', 404, true], ['string 404', '404', false], ['missing', undefined, false]]) test(`upstreamStatus ${label} is retained only when it is an integer`, async t => {
  const client = createDeviceClient(fixture(), 'A', async () => Response.json({ error: 'fixture', code: 'model_list_unavailable', ...(upstreamStatus === undefined ? {} : { upstreamStatus }) }, { status: 502 })); t.after(client.dispose);
  await assert.rejects(client.api('/api/login/models/probe', { method: 'POST', body: {} }), error => { assert.equal(Object.hasOwn(error, 'upstreamStatus'), retained); if (retained) assert.equal(error.upstreamStatus, 404); return error.code === 'model_list_unavailable'; });
});

test('JSON errors preserve message, code and details; successful malformed JSON still fails parsing', async t => {
  const source = fixture(); let response = Response.json({ error: 'fixture message', code: 'fixture-code', details: { reason: 'fixture' } }, { status: 409 });
  const client = createDeviceClient(source, 'A', async () => response); t.after(client.dispose);
  await assert.rejects(client.api('/api/status'), error => error.status === 409 && error.message === 'fixture message' && error.code === 'fixture-code' && error.details.reason === 'fixture');
  response = new Response('not JSON');
  await assert.rejects(client.api('/api/status'), error => error instanceof SyntaxError && error.status === undefined);
  response = new Response('not JSON', { status: 404 }); assert.equal(await client.readWindowAvatar('absent'), null);
});

test('group name adapters use device-authenticated GET and PUT, reset names and preserve write failures', async t => {
  const calls = []; let names = { app: null, home: '原家群' }, failed = false;
  const client = createDeviceClient(fixture(), 'A', async (url, options) => {
    calls.push({ url, options });
    if (failed) return Response.json({ error: 'group_names_write_failed' }, { status: 500 });
    if (options.method === 'PUT') { const { group, name } = JSON.parse(options.body); names = { ...names, [group]: name.trim() || null }; }
    return Response.json(names);
  }); t.after(client.dispose);
  assert.deepEqual(await client.readGroupNames(), { app: null, home: '原家群' });
  assert.deepEqual(await client.renameGroupName('app', '新群名'), { app: '新群名', home: '原家群' });
  assert.deepEqual(await client.renameGroupName('home', ''), { app: '新群名', home: null });
  assert.equal(calls[0].options.cache, 'no-store');
  assert.deepEqual(calls.slice(1).map(call => JSON.parse(call.options.body)), [{ group: 'app', name: '新群名' }, { group: 'home', name: '' }]);
  for (const call of calls) { assert.equal(call.url, 'http://127.0.0.1:42001/api/group-names'); assert.equal(call.options.headers.Authorization, 'Bearer fixture-A'); }
  failed = true; await assert.rejects(client.renameGroupName('app', '没保存'), error => error.status === 500 && error.message === 'group_names_write_failed');
});

test('profile adapters separate metadata and authenticated PNG bytes, treating only avatar 404 as missing', async t => {
  const calls = []; let status = 200;
  const client = createDeviceClient(fixture(), 'A', async (url, options) => {
    calls.push({ url, options });
    return status !== 200 ? Response.json({ error: 'fixture failure' }, { status }) : url.endsWith('/avatar') ? new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } }) : Response.json({ name: 'Person', version: 'v1', avatarRevision: 'a1' });
  }); t.after(client.dispose);
  assert.equal((await client.readProfile()).name, 'Person'); const image = await client.readProfileAvatar();
  assert.equal(image.type, 'image/png'); assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], [1, 2, 3]);
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), ['/api/profile', '/api/profile/avatar']);
  for (const call of calls) { assert.equal(call.options.cache, 'no-store'); assert.equal(call.options.headers.Authorization, 'Bearer fixture-A'); }
  status = 404; assert.equal(await client.readProfileAvatar(), null); await assert.rejects(client.readProfile(), error => error.status === 404);
  status = 503; await assert.rejects(client.readProfileAvatar(), error => error.status === 503);
});

test('late malformed HTTP error still loses to the connection generation guard', async t => {
  const source = fixture(), body = deferred();
  const client = createDeviceClient(source, 'A', async () => ({ ok: false, status: 404, json: () => body.promise })); t.after(client.dispose);
  const pending = client.api('/api/usage/rows?limit=1');
  for (let i = 0; i < 10; i++) await Promise.resolve();
  source.change('A', { state: 'ready' }); body.reject(new SyntaxError('fixture'));
  await assert.rejects(pending, error => error.name === 'AbortError');
});

test('HTTP hosts other than 127.0.0.1 are rejected with a port and token before any request', async t => {
  for (const host of ['example.org', 'localhost']) {
    const source = fixture(), baseUrl = `http://${host}:42001`; let requests = 0;
    source.values.set('A', { baseUrl, token: 'fixture' });
    const client = createDeviceClient(source, 'A', async () => { requests++; return Response.json({ ok: true }); }); t.after(client.dispose);
    const results = await Promise.allSettled([client.connection(), client.api('/api/status')]);
    assert.equal(requests, 0, baseUrl);
    assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected'], baseUrl);
    for (const result of results) assert.match(result.reason.message, /not ready/, baseUrl);
  }
});

test('health is GET without authorization and leaves the API route guard intact', async t => {
  const source = fixture(), calls = [], client = createDeviceClient(source, 'A', async (...args) => { calls.push(args); return Response.json({ ok: true }); }); t.after(client.dispose);
  assert.deepEqual(await client.health(), { ok: true });
  assert.equal(calls[0][0], 'http://127.0.0.1:42001/healthz');
  assert.equal(calls[0][1].method, 'GET'); assert.equal(calls[0][1].redirect, 'error');
  assert.equal(new Headers(calls[0][1].headers).has('Authorization'), false);
  await assert.rejects(client.api('/healthz'), /Invalid API route/); assert.equal(calls.length, 1);
});

for (const host of ['localhost', 'example.org']) test(`health rejects HTTP ${host} with no fetch`, async t => {
  const source = fixture(); let requests = 0; source.values.set('A', { baseUrl: `http://${host}:42001`, token: 'fixture' });
  const client = createDeviceClient(source, 'A', () => { requests++; }); t.after(client.dispose);
  await assert.rejects(client.health(), /not ready/); assert.equal(requests, 0);
});

for (const stage of ['connection', 'response', 'body']) test(`health discards a stale ${stage}`, async t => {
  const source = fixture(), held = deferred(); let requests = 0;
  if (stage === 'connection') source.values.set('A', held.promise);
  const client = createDeviceClient(source, 'A', async () => { requests++; return stage === 'response' ? held.promise : { ok: true, json: () => held.promise }; }); t.after(client.dispose);
  const pending = client.health(); const rejected = assert.rejects(pending, error => error.name === 'AbortError');
  for (let i = 0; i < 10; i++) await Promise.resolve();
  source.change('A', { state: 'backend_down' });
  held.resolve(stage === 'connection' ? { baseUrl: 'http://127.0.0.1:42001', token: 'fixture' } : stage === 'response' ? Response.json({ old: true }) : { old: true });
  await rejected; assert.equal(requests, stage === 'connection' ? 0 : 1);
});

test('device client still refuses non-loopback credentials and non-API routes', async t => {
  const source = fixture(); source.values.set('A', { baseUrl: 'https://example.org', token: 'fixture' });
  const client = createDeviceClient(source, 'A', () => { assert.fail('no fetch'); }); t.after(client.dispose);
  await assert.rejects(client.connection(), /not ready/); await assert.rejects(client.api('//example.org/api'), /Invalid API route/);
});
