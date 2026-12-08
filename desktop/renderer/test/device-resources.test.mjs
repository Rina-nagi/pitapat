import test from 'node:test';
import assert from 'node:assert/strict';
import { mounted, nodes, text, flush } from './board-test-harness.mjs';

const GiB = 1024 ** 3;
const resources = (disk = {}, memory = {}) => ({ disk: { freeBytes: 86 * GiB, totalBytes: 926 * GiB, low: false, ...disk }, memory: { availableBytes: 9.5 * GiB, totalBytes: 24 * GiB, low: false, ...memory } });
function fixture(t, response = resources(), props = {}) {
  const calls = [], timers = new Map(), listeners = new Map();
  let sequence = 0, activeDocument;
  const client = { deviceId: 'A', async api(route, options) { calls.push({ route, options }); const value = typeof response === 'function' ? await response(route, options) : response; if (value instanceof Error) throw value; return value; } };
  const document = { visibilityState: 'visible', addEventListener(name, fn) { activeDocument = this; listeners.set(name, fn); }, removeEventListener: name => listeners.delete(name) };
  const h = mounted('DeviceResources.jsx', { client, connected: true, supported: true, revision: 1, ...props }, 'default', {
    document,
    setInterval(fn, ms) { const id = ++sequence; timers.set(id, { fn, ms }); return id; },
    clearInterval: id => timers.delete(id),
  });
  t.after(h.close);
  const settle = async next => { h.render(next); await flush(); return h.render(); };
  return { h, calls, client, timers, listeners, settle, setResponse: value => { response = value; }, visibility(value) { activeDocument.visibilityState = value; listeners.get('visibilitychange')?.(); } };
}

test('resource rows format binary GB, one decimal below ten and rounded whole GB otherwise', async t => {
  const f = fixture(t), tree = await f.settle();
  assert.match(text(tree), /磁盘还剩 86 GB（共 926 GB）/);
  assert.match(text(tree), /内存还能用 9.5 GB（共 24 GB）/);
  assert.equal(nodes(tree).filter(n => n.type === 'button').length, 0);
  assert.equal(f.calls[0].route, '/api/device/resources');
  assert.equal(f.calls[0].options.cache, 'no-store');
  f.setResponse(resources({ freeBytes: 85.8 * GiB, totalBytes: 926.3 * GiB }, { availableBytes: 10.5 * GiB }));
  await f.timers.values().next().value.fn();
  assert.match(text(f.h.render()), /86 GB（共 926 GB）/);
  assert.match(text(f.h.render()), /还能用 11 GB/);
});

test('warnings follow only backend low even when numbers contradict frontend thresholds', async t => {
  const f = fixture(t, resources({ low: true }, { availableBytes: 12 * GiB, low: true }));
  let tree = await f.settle();
  assert.match(text(tree), /快满了/); assert.match(text(tree), /不够了/);
  assert.equal(nodes(tree).filter(n => n.props.className === 'device-resource-warning').length, 2);
  f.setResponse(resources({ freeBytes: 0 }, { availableBytes: 0 }));
  await f.timers.values().next().value.fn(); tree = f.h.render();
  assert.doesNotMatch(text(tree), /快满了|不够了/);
  assert.match(text(tree), /0.0 GB/);
});

test('null resources and request errors say unreadable, never zero or stale data', async t => {
  const f = fixture(t, { ...resources(), disk: null });
  assert.match(text(await f.settle()), /磁盘读不到内存还能用 9.5 GB/);
  f.setResponse({ ...resources(), memory: null });
  await f.timers.values().next().value.fn(); assert.match(text(f.h.render()), /内存读不到/);
  f.setResponse(new Error('offline'));
  await f.timers.values().next().value.fn();
  assert.equal(text(f.h.render()), '这台设备磁盘读不到内存读不到');
});

test('unsupported backend has no block, request or timer; disconnected hides prior numbers', async t => {
  const old = fixture(t, resources(), { supported: false });
  assert.equal(await old.settle(), null); assert.equal(old.calls.length, 0); assert.equal(old.timers.size, 0);
  const offline = fixture(t, resources(), { connected: false });
  assert.match(text(await offline.settle()), /连上以后/); assert.equal(offline.calls.length, 0); assert.equal(offline.timers.size, 0);
  const f = fixture(t); await f.settle();
  assert.doesNotMatch(text(f.h.render({ connected: false })), /86 GB/);
  await f.settle(); assert.equal(f.timers.size, 0); assert.equal(f.listeners.size, 0);
  f.setResponse(new Promise(() => {}));
  assert.doesNotMatch(text(await f.settle({ connected: true })), /86 GB/);
});

test('60 second polling has one in-flight request and is removed on page departure', async t => {
  let resolve;
  const f = fixture(t, () => new Promise(r => { resolve = r; }));
  await f.settle();
  assert.equal(f.calls.length, 1); assert.equal(f.timers.size, 1);
  const timer = f.timers.values().next().value; assert.equal(timer.ms, 60000);
  await timer.fn(); assert.equal(f.calls.length, 1);
  resolve(resources()); await flush();
  f.setResponse(resources()); await timer.fn(); assert.equal(f.calls.length, 2);
  f.h.close(); assert.equal(f.timers.size, 0); assert.equal(f.listeners.size, 0);
});

test('document hidden stops polling and late responses; visible starts a fresh read', async t => {
  let resolve;
  const f = fixture(t, () => new Promise(r => { resolve = r; })); await f.settle();
  f.visibility('hidden'); assert.equal(f.timers.size, 0);
  resolve(resources()); await flush(); assert.doesNotMatch(text(f.h.render()), /86 GB/);
  f.setResponse(resources()); f.visibility('visible'); await flush();
  assert.equal(f.calls.length, 2); assert.equal(f.timers.size, 1); assert.match(text(f.h.render()), /86 GB/);
});

test('device and revision changes do not show prior numbers or accept late old replies', async t => {
  let resolveA, resolveB;
  const f = fixture(t, () => new Promise(r => { resolveA = r; })); await f.settle();
  const other = { deviceId: 'B', api: () => new Promise(r => { resolveB = r; }) };
  assert.doesNotMatch(text(await f.settle({ client: other })), /86 GB/);
  resolveB(resources({ freeBytes: 40 * GiB })); await flush();
  resolveA(resources()); await flush(); assert.match(text(f.h.render()), /40 GB/); assert.doesNotMatch(text(f.h.render()), /86 GB/);
  assert.doesNotMatch(text(f.h.render({ revision: 2 })), /40 GB/);
  await f.settle(); assert.doesNotMatch(text(f.h.render()), /40 GB/);
});

test('DevicePage wires resources below backend for desktop and mobile device only, with capability and visibility, paused only by a usage detail that covers the page', async t => {
  const client = { deviceId: 'A', device: () => ({ name: 'A', state: 'ready' }), revision: () => 1, subscribe: () => () => {}, health: async () => ({ now: new Date().toISOString(), capabilities: ['device-resources'] }) };
  const h = mounted('DevicePage.jsx', { client, agents: {}, workspaces: [], active: true }, 'default', { performance, AbortController, document: { addEventListener() {}, removeEventListener() {} } });
  t.after(h.close); h.render(); await flush();
  const resource = tree => nodes(tree).find(n => n.type?.name === 'DeviceResources');
  const tree = h.render(), all = nodes(tree);
  assert.equal(resource(tree).props.supported, true); assert.equal(resource(tree).props.connected, true);
  assert.equal(resource(tree).props.prerequisitesSupported, false);
  assert.ok(all.findIndex(n => n.props.className?.includes('device-backend')) < all.findIndex(n => n.type?.name === 'DeviceResources'));
  assert.equal(resource(h.render({ mobileView: 'device' })).props.connected, true);
  assert.equal(resource(h.render({ mobileView: 'logs' })), undefined);
  assert.equal(resource(h.render({ mobileView: 'usage' })), undefined);
  assert.equal(resource(h.render({ mobileView: null, visible: false })).props.connected, false);
  assert.equal(resource(h.render({ visible: true, active: false })).props.connected, false);
  h.render({ active: true });
  nodes(h.render()).find(n => n.type?.name === 'DeviceUsage').props.onDetail(true);
  assert.equal(resource(h.render()).props.connected, true);
  assert.equal(resource(h.render({ mobileView: 'device' })).props.connected, false);
});

const prerequisites = value => route => route === '/api/device/prerequisites' ? value : resources();
const prerequisitesNode = tree => nodes(tree).find(node => node.type?.name === 'DevicePrerequisites');

test('the shared prerequisites block names what is missing and says nothing when nothing is', () => {
  const rendered = data => text(mounted('DevicePrerequisites.jsx', { data, className: 'device-note device-resource-warning' }).render());
  const missing = rendered({ platform: 'win32', gitBash: { found: false }, python: { state: 'missing' } });
  assert.match(missing, /还没装 Git for Windows/);
  assert.match(missing, /这台还没有 Python 3\.9 以上/);
  assert.match(missing, /git-scm\.com\/download\/win/);
  assert.match(missing, /python\.org\/downloads/);
  const old = rendered({ platform: 'darwin', gitBash: null, python: { state: 'old', version: '3.8.10' } });
  assert.match(old, /这台的 Python 是 3\.8\.10，要 3\.9 以上/);
  assert.match(old, /xcode-select --install/);
  assert.doesNotMatch(old, /Git for Windows/);
  assert.match(rendered({ platform: 'linux', gitBash: null, python: { state: 'broken' } }), /找得到 Python，但它跑不起来.*包管理器/);
  for (const quiet of [
    { platform: 'win32', gitBash: { found: true }, python: { state: 'ok', version: '3.9.6' } },
    { platform: 'win32', gitBash: { found: true }, python: { state: 'unknown' } },
    null,
  ]) assert.equal(rendered(quiet), '');
});

test('the device section reads prerequisites once per open, drops failures and stays out when unsupported', async t => {
  const answered = fixture(t, prerequisites({ platform: 'win32', gitBash: { found: false }, python: { state: 'missing' } }), { prerequisitesSupported: true });
  const tree = await answered.settle();
  assert.deepEqual(prerequisitesNode(tree).props.data.python, { state: 'missing' });
  const timer = answered.timers.values().next().value;
  assert.equal(timer.ms, 60000);
  for (let i = 0; i < 3; i++) await timer.fn();
  assert.equal(answered.calls.filter(call => call.route === '/api/device/prerequisites').length, 1);
  assert.deepEqual(prerequisitesNode(answered.h.render()).props.data.gitBash, { found: false });

  const failing = fixture(t, prerequisites(new Error('旧后台 404')), { prerequisitesSupported: true });
  assert.equal(prerequisitesNode(await failing.settle()).props.data, null);
  assert.doesNotMatch(text(failing.h.render()), /读不到/);

  const unsupported = fixture(t, resources());
  await unsupported.settle();
  assert.equal(unsupported.calls.filter(call => call.route === '/api/device/prerequisites').length, 0);
});

test('DevicePage passes the prerequisites capability only when the backend lists it', async t => {
  const api = async route => route === '/api/device/prerequisites'
    ? { platform: 'darwin', gitBash: null, python: { state: 'ok', version: '3.9.6' } }
    : resources();
  const client = { deviceId: 'A', device: () => ({ name: 'A', state: 'ready' }), revision: () => 1, subscribe: () => () => {}, api,
    health: async () => ({ now: new Date().toISOString(), capabilities: ['device-resources', 'device-prerequisites'] }) };
  const h = mounted('DevicePage.jsx', { client, agents: {}, workspaces: [], active: true }, 'default', { performance, AbortController, document: { addEventListener() {}, removeEventListener() {} } });
  t.after(h.close); h.render(); await flush();
  const resource = nodes(h.render()).find(n => n.type?.name === 'DeviceResources');
  assert.equal(resource.props.prerequisitesSupported, true);
});
