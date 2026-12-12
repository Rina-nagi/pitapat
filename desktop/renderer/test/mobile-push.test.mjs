import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createECDH } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { controlNodes as nodes } from './control-fixture.mjs';
import { createPhonePush, pushEnvironment } from '../mobile/phonePush.js';
import { takeNotificationWindow, takeNotificationOrder, listenNotificationWindow } from '../mobile/notificationWindow.js';
import { createWebDeviceSource, phoneStorageKey } from '../mobile/webDeviceSource.js';
import { viteFileUrl } from './vite-file-url.mjs';
const tick = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const key = createECDH('prime256v1').generateKeys(), publicKey = key.toString('base64url');
function fixture(t, options = {}) {
  const calls = [], timers = new Map(), listeners = new Set(); let serial = 0, revision = 0, subscription = null, enabled = options.enabled || false;
  const browser = new EventTarget(); Object.assign(browser, { location: { origin: 'https://home.example', pathname: '/m/', search: '', hash: '' }, document: new EventTarget(), navigator: { standalone: true }, matchMedia: () => ({ matches: false }), isSecureContext: true, PushManager: function () {}, atob, setTimeout: (fn, ms) => { timers.set(++serial, { fn, ms }); return serial; }, clearTimeout: id => timers.delete(id), setInterval: (fn, ms) => { timers.set(++serial, { fn, ms }); return serial; }, clearInterval: id => timers.delete(id) }); browser.document.visibilityState = 'visible';
  browser.Notification = { permission: options.permission || 'default', requestPermission() { calls.push({ method: 'permission' }); this.permission = options.answer || 'granted'; return Promise.resolve(this.permission); } };
  const registration = { scope: 'https://home.example/m/', pushManager: { getSubscription: async () => subscription, subscribe: async value => { calls.push({ method: 'subscribe', value }); if (options.subscribeError) throw Error('subscription failed'); return subscription = { options: { applicationServerKey: value.applicationServerKey }, toJSON: () => ({ endpoint: 'https://push.example/fixture', keys: { p256dh: publicKey, auth: 'fixture-auth' }, expirationTime: null }), unsubscribe: async () => { calls.push({ method: 'unsubscribe' }); if (options.unsubscribeError) throw Error('unsubscribe failed'); subscription = null; return true; } }; } } };
  browser.navigator.serviceWorker = { register: async (...args) => { calls.push({ method: 'register', args }); return registration; }, ready: Promise.resolve(registration), getRegistration: async () => registration };
  const client = { revision: () => revision, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, connection: async () => ({ baseUrl: browser.location.origin, token: 'fixture-phone', phone: true }), api: async (route, init) => { calls.push({ method: 'GET', route, init }); if (options.readError) throw Error('offline'); if (options.readWait) await options.readWait; return { publicKey, enabled }; }, fetch: async (url, init) => { const body = init.body ? JSON.parse(init.body) : undefined; calls.push({ method: init.method, url, body, headers: init.headers }); if (options.writeStatus) return new Response(null, { status: options.writeStatus }); enabled = init.method === 'PUT'; return new Response(null, { status: 204 }); } };
  const push = createPhonePush(client, browser); t.after(push.dispose);
  return { push, browser, client, calls, timers, options, registration, setEnabled(value) { enabled = value; }, change() { revision++; listeners.forEach(fn => fn()); } };
}
test('home-screen and feature detection use capabilities, not browser brands', t => {
  const f = fixture(t); assert.equal(pushEnvironment(f.browser), 'supported'); f.browser.navigator.standalone = false; assert.equal(pushEnvironment(f.browser), 'install'); f.browser.matchMedia = () => ({ matches: true }); assert.equal(pushEnvironment(f.browser), 'supported'); delete f.browser.PushManager; assert.equal(pushEnvironment(f.browser), 'unsupported');
});
test('opening push settings only reads; permission is requested synchronously by enable, PUT uses exact contact and accepts 204', async t => {
  const f = fixture(t); f.push.start(); await tick(); assert.equal(f.push.snapshot().phase, 'off'); assert.deepEqual(f.calls.map(c => c.method), ['GET']);
  const enabling = f.push.enable(); assert.equal(f.calls.at(-1).method, 'permission'); await enabling;
  const request = f.calls.find(c => c.method === 'PUT'); assert.equal(request.url, 'https://home.example/api/v1/phone/push'); assert.equal(request.headers.Authorization, 'Bearer fixture-phone'); assert.deepEqual(request.body, { subscription: { endpoint: 'https://push.example/fixture', keys: { p256dh: publicKey, auth: 'fixture-auth' } }, contact: 'https://home.example' });
  assert.deepEqual(f.calls.find(c => c.method === 'register').args, ['/m/push-worker.js', { scope: '/m/', updateViaCache: 'none' }]); assert.equal(f.calls.find(c => c.method === 'subscribe').value.userVisibleOnly, true); assert.deepEqual(Buffer.from(f.calls.find(c => c.method === 'subscribe').value.applicationServerKey), key); assert.equal(f.push.snapshot().phase, 'on');
});
test('denied permission never repeats the prompt; dismissed permission is not enabled', async t => {
  for (const answer of ['denied', 'default']) { const f = fixture(t, { answer }); f.push.start(); await tick(); await f.push.enable(); assert.equal(f.push.snapshot().phase, answer === 'denied' ? 'denied' : 'off'); assert.equal(f.calls.some(c => c.method === 'PUT'), false); if (answer === 'denied') { await f.push.enable(); assert.equal(f.calls.filter(c => c.method === 'permission').length, 1); } }
});
test('subscription and PUT failures do not report enabled; retries reuse the real flow', async t => {
  for (const options of [{ subscribeError: true }, { writeStatus: 503 }]) { const f = fixture(t, options); f.push.start(); await tick(); await f.push.enable(); assert.equal(f.push.snapshot().phase, 'error'); assert.equal(f.push.snapshot().errorAction, 'enable'); assert.equal(f.push.snapshot().enabled, false); delete options.subscribeError; delete options.writeStatus; await f.push.enable(); assert.equal(f.push.snapshot().phase, 'on'); }
});
test('double enables consume once; closing deletes backend subscription and unsubscribes without JSON parsing', async t => {
  const f = fixture(t); f.push.start(); await tick(); await Promise.all([f.push.enable(), f.push.enable()]); assert.equal(f.calls.filter(c => c.method === 'PUT').length, 1); await Promise.all([f.push.disable(), f.push.disable()]); assert.equal(f.calls.filter(c => c.method === 'DELETE').length, 1); assert.equal(f.calls.filter(c => c.method === 'unsubscribe').length, 1); assert.equal(f.push.snapshot().phase, 'off');
});
test('DELETE failure does not pretend the subscription is off; partial browser failure remains retryable', async t => {
  const f = fixture(t); f.push.start(); await tick(); await f.push.enable(); f.options.writeStatus = 503; await f.push.disable(); assert.equal(f.push.snapshot().phase, 'error'); assert.equal(f.push.snapshot().errorAction, 'disable'); assert.equal(f.calls.some(c => c.method === 'unsubscribe'), false); delete f.options.writeStatus; f.options.unsubscribeError = true; await f.push.disable(); assert.equal(f.push.snapshot().phase, 'error'); delete f.options.unsubscribeError; await f.push.disable(); assert.equal(f.push.snapshot().phase, 'off');
});
test('GET false overrides a local subscription; focus and visible polling refresh server truth without writes', async t => {
  const f = fixture(t); f.push.start(); await tick(); await f.push.enable(); f.setEnabled(false); f.browser.dispatchEvent(new Event('focus')); await tick(); assert.equal(f.push.snapshot().phase, 'off'); assert.equal(f.calls.filter(c => c.method === 'PUT').length, 1);
  f.setEnabled(true); [...f.timers.values()].find(timer => timer.ms === 30000).fn(); await tick(); assert.equal(f.push.snapshot().phase, 'on'); f.browser.document.visibilityState = 'hidden'; const count = f.calls.length; [...f.timers.values()].find(timer => timer.ms === 30000).fn(); await tick(); assert.equal(f.calls.length, count); f.push.dispose(); assert.equal(f.timers.size, 0);
});
test('unsupported and noninstalled settings never prompt, subscribe or fetch', async t => {
  for (const unsupported of [false, true]) { const f = fixture(t); if (unsupported) delete f.browser.PushManager; else f.browser.navigator.standalone = false; const p = createPhonePush(f.client, f.browser); t.after(p.dispose); p.start(); await p.enable(); await p.disable(); await tick(); assert.equal(f.calls.length, 0); assert.equal(p.snapshot().phase, unsupported ? 'unsupported' : 'install'); }
});
test('late reads after disposal cannot publish; reconnection cancels the old operation and refreshes', async t => {
  let release; const options = { readWait: new Promise(resolve => release = resolve) }, f = fixture(t, options); f.push.start(); await tick(); f.change(); delete options.readWait; release(); await tick(); assert.equal(f.push.snapshot().phase, 'off'); assert.ok(f.calls.filter(c => c.method === 'GET').length >= 2);
  let finish; f.options.readWait = new Promise(resolve => finish = resolve); const reading = f.push.refresh(); f.push.dispose(); const before = f.push.snapshot(); finish(); await reading; assert.equal(f.push.snapshot(), before); assert.equal(f.timers.size, 0);
});
test('GET failure is unknown rather than off; timeout ends the operation', async t => {
  const f = fixture(t, { readError: true }); f.push.start(); await tick(); assert.equal(f.push.snapshot().phase, 'error'); assert.equal(f.push.snapshot().errorAction, 'read'); delete f.options.readError; f.options.readWait = new Promise(() => {}); const pending = f.push.refresh(); [...f.timers.values()].find(timer => timer.ms === 20000).fn(); await pending; assert.equal(f.push.snapshot().busy, false); assert.equal(f.push.snapshot().phase, 'error');
});
test('once the state is known, timer, focus and reconnect refreshes keep the push area still; only a changed answer changes it', async t => {
  const f = fixture(t, { enabled: true }); f.push.start(); await tick(); assert.equal(f.push.snapshot().phase, 'on');
  let release; f.options.readWait = new Promise(resolve => release = resolve);
  [...f.timers.values()].find(timer => timer.ms === 30000).fn(); await tick();
  assert.equal(f.push.snapshot().phase, 'on'); assert.equal(f.push.snapshot().busy, false);
  f.change(); await tick(); assert.equal(f.push.snapshot().phase, 'on'); assert.equal(f.push.snapshot().busy, false);
  f.browser.dispatchEvent(new Event('focus')); await tick(); assert.equal(f.push.snapshot().busy, false);
  f.setEnabled(false); delete f.options.readWait; release(); await tick();
  assert.equal(f.push.snapshot().phase, 'off'); assert.equal(f.push.snapshot().busy, false);
});
test('after a known state, a failed background read keeps later automatic refreshes quiet; only the retry button shows reading', async t => {
  const f = fixture(t, { enabled: true }); f.push.start(); await tick(); assert.equal(f.push.snapshot().phase, 'on');
  f.options.readError = true; [...f.timers.values()].find(timer => timer.ms === 30000).fn(); await tick();
  assert.equal(f.push.snapshot().phase, 'error'); assert.equal(f.push.snapshot().busy, false);
  let release; delete f.options.readError; f.options.readWait = new Promise(resolve => release = resolve);
  for (const nudge of [() => [...f.timers.values()].find(timer => timer.ms === 30000).fn(), () => f.browser.document.dispatchEvent(new Event('visibilitychange')), () => f.browser.dispatchEvent(new Event('focus')), () => f.change()]) {
    nudge(); await tick(); assert.equal(f.push.snapshot().phase, 'error'); assert.equal(f.push.snapshot().busy, false);
  }
  const retrying = f.push.retry(); assert.equal(f.push.snapshot().phase, 'checking'); assert.equal(f.push.snapshot().busy, true);
  delete f.options.readWait; release(); await retrying; assert.equal(f.push.snapshot().phase, 'on'); assert.equal(f.push.snapshot().busy, false);
});
test('turning push on or off while a background refresh is still reading goes through instead of being swallowed', async t => {
  const f = fixture(t); f.push.start(); await tick(); assert.equal(f.push.snapshot().phase, 'off');
  let release; f.options.readWait = new Promise(resolve => release = resolve);
  f.browser.dispatchEvent(new Event('focus')); await tick(); delete f.options.readWait;
  await f.push.enable(); assert.equal(f.calls.filter(c => c.method === 'PUT').length, 1); assert.equal(f.push.snapshot().phase, 'on');
  f.options.readWait = new Promise(resolve => release = resolve);
  [...f.timers.values()].find(timer => timer.ms === 30000).fn(); await tick(); delete f.options.readWait;
  await f.push.disable(); assert.equal(f.calls.filter(c => c.method === 'DELETE').length, 1); assert.equal(f.push.snapshot().phase, 'off');
  release(); await tick(); assert.equal(f.push.snapshot().phase, 'off'); assert.equal(f.push.snapshot().busy, false);
});
const source = readFileSync(new URL('../mobile/push-worker.js', import.meta.url), 'utf8');
function worker(t, windows = []) {
  const handlers = {}, notifications = [], opened = [], fetched = [];
  const self = { location: { origin: 'https://home.example' }, addEventListener: (name, fn) => handlers[name] = fn, registration: { showNotification: async (title, options) => notifications.push({ title, ...options }) }, clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async url => opened.push(url) }, skipWaiting: async () => {} };
  vm.runInNewContext(source, { self, URL, URLSearchParams, MessageChannel, setTimeout, clearTimeout, fetch: (...args) => { fetched.push(args); throw Error('worker must not fetch'); } });
  const fire = async (name, input) => { let done; handlers[name]({ ...input, waitUntil: promise => done = promise }); await done; };
  t.after(() => assert.equal(fetched.length, 0)); return { fire, notifications, opened };
}
test('worker keeps reply and approval tags, accepts login, and gives each report step its own tag', async t => {
  const w = worker(t);
  for (const [kind, body] of [['reply', '回你了'], ['approval', '等你确认'], ['login', '需要重新登录']]) {
    await w.fire('push', { data: { json: () => ({ kind, windowId: 'one', title: 'Example', body, tool: 'secret', arguments: 'private', icon: 'https://foreign.example/icon.png' }) } });
  }
  await w.fire('push', { data: { json: () => ({ kind: 'report', windowId: 'one', title: 'Example', body: '已转接', notificationId: 'notice-one' }) } });
  await w.fire('push', { data: { json: () => ({ kind: 'report', windowId: 'one', title: 'Example', body: '已处理', notificationId: 'notice-two' }) } });
  assert.deepEqual(JSON.parse(JSON.stringify(w.notifications)), [
    { title: 'Example', body: '回你了', tag: 'window:one', data: { kind: 'reply', windowId: 'one' } },
    { title: 'Example', body: '等你确认', tag: 'window:one', data: { kind: 'approval', windowId: 'one' } },
    { title: 'Example', body: '需要重新登录', tag: 'window:one', data: { kind: 'login', windowId: 'one' } },
    { title: 'Example', body: '已转接', tag: 'report:notice-one', data: { kind: 'report', windowId: 'one' } },
    { title: 'Example', body: '已处理', tag: 'report:notice-two', data: { kind: 'report', windowId: 'one' } },
  ]);
  await w.fire('push', { data: { json: () => ({ kind: 'invalid' }) } });
  await w.fire('push', { data: { json: () => ({ kind: 'report', windowId: 'one', title: 'Example', body: '缺编号' }) } });
  await w.fire('push', { data: { json: () => { throw Error('bad JSON'); } } });
  assert.equal(w.notifications.length, 5);
});
test('工单验收推送只带工单目标，冷启动进单张、暖启动收到确认后不重开页面', async t => {
  const cold = worker(t);
  await cold.fire('push', { data: { json: () => ({ kind: 'order_review', orderId: 'APP-1', title: '等你验收', body: '示例单', windowId: 'not-the-target' }) } });
  assert.deepEqual(JSON.parse(JSON.stringify(cold.notifications)), [{ title: '等你验收', body: '示例单', tag: 'order:APP-1', data: { kind: 'order_review', orderId: 'APP-1' } }]);
  await cold.fire('notificationclick', { notification: { data: cold.notifications[0].data, close() {} } });
  assert.deepEqual(cold.opened, ['https://home.example/m/#order=APP-1']);
  const messages = [], focused = [];
  const warm = worker(t, [{ url: 'https://home.example/m/', postMessage(message, [port]) { messages.push(message); port.postMessage({ accepted: true }); port.close(); }, focus: async () => focused.push(true) }]);
  await warm.fire('notificationclick', { notification: { data: { kind: 'order_review', orderId: 'APP-1' }, close() {} } });
  assert.deepEqual(JSON.parse(JSON.stringify(messages)), [{ type: 'phone-notification-order', orderId: 'APP-1' }]);
  assert.deepEqual(warm.opened, []); assert.equal(focused.length, 1);
});

test('warm click uses an acknowledged page message even when Client.url retains the old pair fragment', async t => {
  const messages = [], focused = [];
  const w = worker(t, [{ url: 'https://foreign.example/m/', postMessage: () => assert.fail() }, { url: 'https://home.example/desktop/', postMessage: () => assert.fail() }, { url: 'https://home.example/m/#pair=stale', postMessage(message, [port]) { messages.push(message); port.postMessage({ accepted: true }); port.close(); }, focus: async () => focused.push(true), navigate: () => assert.fail('must preserve the document') }]); let closed = 0;
  await w.fire('notificationclick', { notification: { data: { windowId: 'one&pair=not-a-code' }, close: () => closed++ } }); assert.equal(closed, 1); assert.equal(focused.length, 1); assert.equal(w.opened.length, 0); assert.deepEqual(JSON.parse(JSON.stringify(messages)), [{ type: 'phone-notification-window', windowId: 'one&pair=not-a-code' }]);
});
test('unready or pairing pages cannot claim the click; focus rejection does not open a duplicate after acknowledgement', async t => {
  for (const answer of [false, null]) {
    const w = worker(t, [{ url: 'https://home.example/m/', postMessage(_, [port]) { if (answer !== null) port.postMessage({ accepted: answer }); port.close(); }, focus: () => assert.fail() }]);
    await w.fire('notificationclick', { notification: { data: { windowId: 'two' }, close() {} } }); assert.deepEqual(w.opened, ['https://home.example/m/#window=two']);
  }
  const w = worker(t, [{ url: 'https://home.example/m/', postMessage(_, [port]) { port.postMessage({ accepted: true }); port.close(); }, focus: async () => { throw Error('no gesture'); } }]);
  await w.fire('notificationclick', { notification: { data: { windowId: 'two' }, close() {} } }); assert.deepEqual(w.opened, []);
});
test('page accepts only its same-origin push worker, respects the live pair fragment and removes the message listener', () => {
  const browser = new EventTarget(); browser.location = { origin: 'https://home.example', hash: '' }; browser.navigator = { serviceWorker: new EventTarget() };
  const opened = [], replies = []; let closed = 0;
  const stop = listenNotificationWindow(id => opened.push(id), browser);
  const emit = (override = {}) => browser.navigator.serviceWorker.dispatchEvent(Object.assign(new Event('message'), { origin: browser.location.origin, source: { scriptURL: browser.location.origin + '/m/push-worker.js' }, data: { type: 'phone-notification-window', windowId: 'two' }, ports: [{ postMessage: value => replies.push(value), close: () => closed++ }], ...override }));
  emit({ origin: 'https://foreign.example' }); emit({ source: { scriptURL: 'https://home.example/other-worker.js' } }); emit({ data: { type: 'other', windowId: 'two' } }); assert.equal(opened.length, 0); assert.equal(replies.length, 0);
  browser.location.hash = '#pair=active'; emit(); assert.deepEqual(replies, [{ accepted: false }]); assert.equal(opened.length, 0);
  browser.location.hash = ''; emit(); assert.deepEqual(opened, ['two']); assert.deepEqual(replies, [{ accepted: false }, { accepted: true }]); assert.equal(closed, 2);
  stop(); emit(); assert.equal(opened.length, 1);
});
test('cold notification click opens the target window, while an App backend report opens mobile home', async t => {
  const w = worker(t);
  await w.fire('notificationclick', { notification: { data: { kind: 'report', windowId: 'two' }, close() {} } });
  await w.fire('notificationclick', { notification: { data: { kind: 'report', windowId: '' }, close() {} } });
  assert.deepEqual(w.opened, ['https://home.example/m/#window=two', 'https://home.example/m/']);
});
test('notification fragment is consumed once, pair wins when both are present, and hash listener is cleaned up', () => {
  const browser = new EventTarget(); browser.location = { pathname: '/m/', search: '', hash: '#window=one' }; browser.history = { replaceState(_, __, value) { browser.location.hash = value.includes('#') ? value.slice(value.indexOf('#')) : ''; } };
  assert.equal(takeNotificationWindow(browser), 'one'); assert.equal(takeNotificationWindow(browser), null); browser.location.hash = '#pair=code&window=two'; assert.equal(takeNotificationWindow(browser), null); assert.equal(browser.location.hash, '#pair=code&window=two');
  const opened = [], off = listenNotificationWindow(id => opened.push(id), browser); browser.location.hash = '#window=two'; browser.dispatchEvent(new Event('hashchange')); assert.deepEqual(opened, ['two']); off(); browser.location.hash = '#window=one'; browser.dispatchEvent(new Event('hashchange')); assert.deepEqual(opened, ['two']);
});
test('工单通知地址只消费一次且不抢配对，网页只收同源专用 worker 的工单目标', () => {
  const browser = new EventTarget();
  browser.location = { origin: 'https://home.example', pathname: '/m/', search: '', hash: '#order=APP-1&window=other' };
  browser.navigator = { serviceWorker: new EventTarget() };
  browser.history = { state: { mnav: 2 }, replaceState(state, _title, url) { assert.deepEqual(state, { mnav: 2 }); browser.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
  assert.equal(takeNotificationWindow(browser), null); assert.equal(takeNotificationOrder(browser), 'APP-1'); assert.equal(takeNotificationOrder(browser), null);
  browser.location.hash = '#pair=code&order=APP-2'; assert.equal(takeNotificationOrder(browser), null);
  const orders = [], windows = [], answers = [];
  const stop = listenNotificationWindow(id => windows.push(id), browser, id => orders.push(id));
  const emit = override => browser.navigator.serviceWorker.dispatchEvent(Object.assign(new Event('message'), { origin: browser.location.origin, source: { scriptURL: browser.location.origin + '/m/push-worker.js' }, data: { type: 'phone-notification-order', orderId: 'APP-2' }, ports: [{ postMessage: value => answers.push(value), close() {} }], ...override }));
  emit({}); assert.deepEqual(answers, [{ accepted: false }]);
  browser.location.hash = ''; emit({ origin: 'https://foreign.example' }); emit({ source: { scriptURL: 'https://home.example/other.js' } }); assert.deepEqual(orders, []);
  emit({}); assert.deepEqual(orders, ['APP-2']); assert.deepEqual(windows, []); assert.deepEqual(answers, [{ accepted: false }, { accepted: true }]);
  stop(); emit({}); assert.deepEqual(orders, ['APP-2']);
});

test('window-only entry uses existing phone storage and does not pair; pair entry still follows original exchange', async t => {
  for (const pair of [false, true]) { const f = fixture(t); const values = new Map(pair ? [] : [[phoneStorageKey, 'fixture-phone']]); f.browser.localStorage = { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) }; f.browser.document.cookie = ''; f.browser.history = { replaceState() { f.browser.location.hash = ''; } }; f.browser.location.hash = pair ? '#pair=fixture-code' : '#window=one'; const routes = []; const source = createWebDeviceSource(f.browser, async url => { routes.push(url); return Response.json(url.endsWith('/pair') ? { token: 'fixture-paired' } : { capabilities: [] }); }); t.after(source.dispose); await source.start(); await tick(); assert.equal(source.session().phase, 'connected'); assert.equal(routes.filter(url => url.endsWith('/pair')).length, pair ? 1 : 0); }
});
const require = createRequire(import.meta.url), { build, buildSync } = require('esbuild');
test('push component renders permission, support, disabled and retry controls without editable identity', () => {
  const code = buildSync({ entryPoints: [fileURLToPath(new URL('../mobile/MobilePush.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', './phonePush.js'], loader: { '.md': 'text', '.css': 'empty' } }).outputFiles[0].text;
  const text = n => ['string', 'number'].includes(typeof n) ? String(n) : React.Children.toArray(n?.props?.children).map(text).join('');
  for (const [phase, expected] of [['off', '未开启'], ['on', '已开启'], ['denied', '推送被系统关了'], ['install', '加到主屏幕以后'], ['unsupported', '这个浏览器收不了'], ['error', '开推送没成功']]) {
    const calls = [], state = { phase, enabled: phase === 'on', errorAction: 'enable' }, p = { snapshot: () => state, subscribe() {}, start() {}, dispose() {}, enable: () => calls.push('enable'), disable: () => calls.push('disable') };
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, require: name => name === 'react' ? { ...React, useState: fn => [fn()], useSyncExternalStore: (_, read) => read(), useEffect() {} } : { createPhonePush: () => p } });
    const tree = module.exports.default({ client: {}, connected: true }); assert.ok(text(tree).includes(expected)); const buttons = nodes(tree).filter(n => n.type === 'button');
    if (phase === 'denied') assert.equal(buttons.length, 0); else { assert.equal(Boolean(buttons[0].props.disabled), ['install', 'unsupported'].includes(phase)); if (!buttons[0].props.disabled) { buttons[0].props.onClick(); assert.deepEqual(calls, [phase === 'on' ? 'disable' : 'enable']); } }
    assert.match(text(tree), /不会替你允许工具/);
  }
  const calls = [], state = { phase: 'error', enabled: false, errorAction: 'read' }, p = { snapshot: () => state, subscribe() {}, start() {}, dispose() {}, retry: () => calls.push('retry'), refresh: () => calls.push('refresh') };
  const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, require: name => name === 'react' ? { ...React, useState: fn => [fn()], useSyncExternalStore: (_, read) => read(), useEffect() {} } : { createPhonePush: () => p } });
  nodes(module.exports.default({ client: {}, connected: true })).find(n => n.type === 'button').props.onClick(); assert.deepEqual(calls, ['retry']);
});

// —— 待拍板推送 ——
import { askForNotification } from '../mobile/useMobileNotifications.js';
import { takeNotificationAsk } from '../mobile/notificationWindow.js';

test('待拍板推送：一条通知、tag 按件，点开冷启动进 /m/#ask=…、暖启动交给页面', async t => {
  const cold = worker(t);
  await cold.fire('push', { data: { json: () => ({ kind: 'ask', askId: '12', title: '待拍板 · 线甲', body: '要不要开？', windowId: 'not-the-target' }) } });
  assert.deepEqual(JSON.parse(JSON.stringify(cold.notifications)), [{ title: '待拍板 · 线甲', body: '要不要开？', tag: 'ask:12', data: { kind: 'ask', askId: '12' } }]);
  await cold.fire('notificationclick', { notification: { data: cold.notifications[0].data, close() {} } });
  assert.deepEqual(cold.opened, ['https://home.example/m/#ask=12']);
  const messages = [], focused = [];
  const warm = worker(t, [{ url: 'https://home.example/m/', postMessage(message, [port]) { messages.push(message); port.postMessage({ accepted: true }); port.close(); }, focus: async () => focused.push(true) }]);
  await warm.fire('notificationclick', { notification: { data: { kind: 'ask', askId: '12' }, close() {} } });
  assert.deepEqual(JSON.parse(JSON.stringify(messages)), [{ type: 'phone-notification-ask', askId: '12' }]);
  assert.deepEqual(warm.opened, []); assert.equal(focused.length, 1);
  const missing = worker(t);
  await missing.fire('push', { data: { json: () => ({ kind: 'ask', title: '待拍板 · 线甲', body: '缺 id' }) } });
  await missing.fire('push', { data: { json: () => ({ kind: 'ask', askId: '', title: '待拍板 · 线甲', body: '空 id' }) } });
  assert.equal(missing.notifications.length, 0);
});

test('待拍板地址只消费一次、不抢配对，窗口那一口不把它当窗口吞掉', () => {
  const browser = new EventTarget();
  browser.location = { origin: 'https://home.example', pathname: '/m/', search: '', hash: '#ask=12&window=other' };
  browser.navigator = { serviceWorker: new EventTarget() };
  browser.history = { state: { mnav: 2 }, replaceState(state, _title, url) { assert.deepEqual(state, { mnav: 2 }); browser.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
  assert.equal(takeNotificationWindow(browser), null);
  assert.equal(takeNotificationAsk(browser), '12');
  assert.equal(takeNotificationAsk(browser), null);
  browser.location.hash = '#pair=code&ask=13'; assert.equal(takeNotificationAsk(browser), null);
  const windows = [], orders = [], asks = [], answers = [], closed = [];
  const stop = listenNotificationWindow(id => windows.push(id), browser, id => orders.push(id), id => asks.push(id));
  const emit = override => browser.navigator.serviceWorker.dispatchEvent(Object.assign(new Event('message'), { origin: browser.location.origin, source: { scriptURL: browser.location.origin + '/m/push-worker.js' }, data: { type: 'phone-notification-ask', askId: '14' }, ports: [{ postMessage: value => answers.push(value), close: () => closed.push(true) }], ...override }));
  browser.location.hash = ''; emit();
  assert.deepEqual([asks, orders, windows], [['14'], [], []]);
  emit({ origin: 'https://foreign.example' }); emit({ source: { scriptURL: 'https://home.example/other-worker.js' } }); emit({ data: { type: 'phone-notification-ask' } });
  assert.deepEqual(asks, ['14']);
  assert.deepEqual(answers, [{ accepted: true }]); assert.equal(closed.length, 1);
  stop();
});

test('这件不在 /api/asks 里、读不到、读回的形状不对 ⇒ 落点退回待拍板那一栏（拿不到那件）', async () => {
  const api = async () => ({ asks: [{ id: 7, text: '要不要开？' }, { id: '8', text: '另一件' }] });
  assert.deepEqual(await askForNotification(api, '7'), { id: 7, text: '要不要开？' });
  assert.deepEqual(await askForNotification(api, 8), { id: '8', text: '另一件' });
  assert.equal(await askForNotification(api, '9'), null, '收了的 / 不在列表里的');
  assert.equal(await askForNotification(async () => { throw Error('家里连不上'); }, '7'), null);
  assert.equal(await askForNotification(async () => ({}), '7'), null);
});

// —— 落点：真 MobileApp，点开一条待拍板推送落进哪一页 ——
import { testElectron } from './test-electron.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const LANDING_ENTRY = `import React from 'react';
import { createRoot } from 'react-dom/client';
import MobileApp from './mobile/MobileApp.jsx';
import './src/theme.css';
import './src/typography.css';
import './src/conversation.css';
import './src/image-viewer.css';
import './src/files.css';
import './src/document.css';
import './src/side-panel.css';
import './src/approval.css';
import './src/meeting-approval.css';
import './src/home-group.css';
import './src/inspector.css';
import './mobile/page-transition.css';
import './mobile/mobile.css';
import './mobile/mobile-conversation.css';
import './mobile/mobile-window.css';
import './mobile/mobile-groups.css';
import './mobile/mobile-dashboard.css';
import './mobile/mobile-board.css';
import './mobile/mobile-controls.css';
import './mobile/mobile-files.css';
import { mobileSourceFixture } from './test/mobile-source-fixture.mjs';
const SESSION = { phase: 'connected', revision: 1, message: '' };
const base = mobileSourceFixture(), listeners = new Set();
const fakeSource = { ...base,
  devices: () => globalThis.__homeDown ? [{ id: 'home', name: 'Home', kind: 'web', state: 'unavailable', capabilities: [] }] : base.devices(),
  subscribe: listen => { listeners.add(listen); return () => listeners.delete(listen); },
  session: () => SESSION, pair() {}, start() {} };
globalThis.__setHome = down => { globalThis.__homeDown = down; for (const listen of listeners) listen(); };
createRoot(document.getElementById('root')).render(<MobileApp source={fakeSource} />);`;

const LANDING_CREW = `export default function useCrew() {
  return {
    agents: { one: { displayName: 'One', state: 'idle', transport: 'local', runner: 'pi' } },
    rooms: { one: { messages: [], disconnected: false, approvalsReady: true, approvals: {} } },
    workspaces: [{ id: 'desk', displayName: '桌子', windows: ['one'], workDir: '/tmp' }],
    avatars: {}, profile: { name: '你' }, transport: 'ready', projectsReady: true, agentsReady: true, approvalStream: 'one',
    group: [], meetingUpdates: { connection: 0, ids: {} }, meetingRequests: [], meetingRequestsReady: true, orders: [], quotas: {}, sessions: {}, notice: '', setNotice() {},
    send: async () => true, sendCommand: async () => ({ ok: false }), listCommands: async () => [], loadAttachment: async () => new Blob(),
    answerApproval() {}, answerMeeting() {}, loadSessions() {}, saveSettings: async () => {}, abort() {},
  };
}`;

const LANDING_CLIENT = `import { makeBoardApi } from './test/mobile-board-fixtures.mjs';
const boardApi = makeBoardApi();
const pending = () => new Promise(() => {});
const files = Object.assign(pending, { preview: async () => ({ url: '/preview/fixture' }) });
const api = async (route, options) => { const delay = route === '/api/asks' ? (globalThis.__askDelay || 0) : 0; if (delay) await new Promise(resolve => setTimeout(resolve, delay)); if (route === '/api/orders') return []; if (/^\\/api\\/orders\\/[^/]+$/.test(route)) return { id: decodeURIComponent(route.split('/').pop()) }; return boardApi(route, options); };
export const createDeviceClient = () => ({ deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 1, device: () => ({ capabilities: [], state: 'ready', kind: 'local' }), subscribe: () => () => {}, dispose() {}, api, health: () => Promise.resolve({ capabilities: [], agents: {}, canRestart: false }), fileService: files, projectService: pending, bridge: { restartBackend: pending } });`;

const LANDING_DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2], scene = process.argv[3];
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async (source, rounds = 400) => { for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); } throw Error('Timed out: ' + source); };
app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('Electron home/userData 隔离没生效');
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  const errors = []; win.webContents.on('console-message', event => { if (event.level === 3) errors.push(String(event.message).slice(0, 200)); });
  const R = { checks: [], errors }, check = (name, pass, info) => { R.checks.push({ name, pass: !!pass, info }); if (!pass) throw Error(name + ' — ' + JSON.stringify(info)); };
  await win.loadFile(dir + '/index.html', { hash: scene === 'ask' ? 'ask=ASK-2' : 'ask=ASK-404' });
  if (scene === 'reconnect' || scene === 'reconnect-ask') {
    await win.loadFile(dir + '/index.html');
    await wait('!!document.querySelector(".mobile-windows")');
    await js('window.__askDelay = 900; location.hash = "#ask=ASK-2"');
    await delay(150);
    await js('window.__setHome(true)');
    await delay(50);
    await js(scene === 'reconnect' ? 'location.hash = "#order=ORD-1"' : 'location.hash = "#ask=ASK-3"');
    await delay(900);
    check('断着的时候前一件读回来不开页', !(await js('!!document.querySelector(".mobile-ask-reply")')), await js('document.body.textContent.slice(0, 200)'));
    await js('window.__setHome(false)');
    await (scene === 'reconnect'
      ? wait('document.body.textContent.includes("ORD-1")')
      : wait('(document.querySelector(".mobile-ask-reply blockquote strong")?.textContent || "") === "菜谱线按章节还是按菜系分？"'));
    check(scene === 'reconnect' ? '连回来先落地后点的那张工单' : '连回来落的是后点的那件待拍板', true);
    await delay(600);
    check('落地之后前一件也没把它顶走', (await js(scene === 'reconnect'
      ? '!document.querySelector(".mobile-ask-reply")'
      : '(document.querySelector(".mobile-ask-reply blockquote strong")?.textContent || "") === "菜谱线按章节还是按菜系分？"')), await js('document.body.textContent.slice(0, 200)'));
    check('地址抹掉了', (await js('location.hash')) === '', await js('location.hash'));
  } else if (scene === 'two-asks' || scene === 'ask-then-window') {
    await win.loadFile(dir + '/index.html');
    await wait('!!document.querySelector(".mobile-windows")');
    await js('window.__askDelay = 900; location.hash = "#ask=ASK-2"');
    await delay(150);
    await js(scene === 'two-asks' ? 'window.__askDelay = 0; location.hash = "#ask=ASK-3"' : 'window.__askDelay = 0; location.hash = "#window=one"');
    if (scene === 'two-asks') {
      await wait('(document.querySelector(".mobile-ask-reply blockquote strong")?.textContent || "") === "菜谱线按章节还是按菜系分？"');
      check('后点的那件先落地', true);
      await delay(1200);
      check('慢回来的那件没顶掉后点的那件', (await js('document.querySelector(".mobile-ask-reply blockquote strong")?.textContent || ""')) === '菜谱线按章节还是按菜系分？', await js('document.body.textContent.slice(0, 200)'));
    } else {
      await wait('!!document.querySelector(".mobile-conversation")');
      check('后点的窗口先落地', true);
      await delay(1200);
      check('慢回来的待拍板没把窗口顶走', !(await js('!!document.querySelector(".mobile-ask-reply")')) && (await js('!!document.querySelector(".mobile-conversation")')));
      check('地址抹掉了', (await js('location.hash')) === '', await js('location.hash'));
    }
  } else if (scene === 'ask') {
    await wait('!!document.querySelector(".mobile-ask-reply")');
    check('落在回复页', true);
    check('回复页上是这件的问题', (await js('document.querySelector(".mobile-ask-reply blockquote strong")?.textContent || ""')) === '第一套先画听歌还是做饭的鼠鼠？', await js('document.querySelector(".mobile-ask-reply")?.textContent?.slice(0, 200)'));
    check('地址抹掉了这件的 id', (await js('location.hash')) === '', await js('location.hash'));
    check('待拍板那一栏没被当成窗口吞下来', !(await js('!!document.querySelector(".mobile-header .mobile-side-identity")')), await js('document.body.textContent.slice(0,120)'));
  } else {
    await wait('!!document.querySelector(".mobile-board")');
    check('落在待拍板那一栏', true);
    check('不弹回复页、也不报这件的错', !(await js('!!document.querySelector(".mobile-ask-reply")')) && !(await js('[...document.querySelectorAll("[role=alert]")].some(node => node.textContent.includes("待拍板"))')), await js('document.body.textContent.slice(0, 200)'));
    check('地址抹掉了这件的 id', (await js('location.hash')) === '', await js('location.hash'));
    check('待拍板那栏里是现有的几件', (await js('document.querySelectorAll(".mobile-pending-card").length')) === 3, await js('document.querySelectorAll(".mobile-pending-card").length'));
  }
  check('控制台没报错', errors.length === 0, errors);
  fs.writeFileSync(dir + '/result-' + scene + '.json', JSON.stringify({ scene, pass: true, checks: R.checks }));
} catch (error) {
  try { fs.writeFileSync(dir + '/result-' + scene + '.json', JSON.stringify({ scene, pass: false, error: String(error.stack).slice(0, 4000), text: await win.webContents.executeJavaScript('document.body.textContent.slice(0, 400)') })); }
  catch (inner) { fs.writeFileSync(dir + '/result-' + scene + '.json', JSON.stringify({ scene, pass: false, error: String(error.stack).slice(0, 4000) + ' / ' + inner.message })); }
} finally { app.quit(); } });`;

test('点开待拍板推送落进这件的问题页；这件的列表里没有 ⇒ 落在待拍板那一栏', { timeout: 180000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-ask-push-'));
  const renderer = fileURLToPath(new URL('..', import.meta.url));
  try {
    await build({
      stdin: { contents: LANDING_ENTRY, loader: 'jsx', resolveDir: renderer },
      bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
      loader: { '.md': 'text', '.ttf': 'file', '.otf': 'file', '.webp': 'file' },
      plugins: [viteFileUrl, { name: 'fixtures', setup(builder) {
        builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: which }) => ({ contents: which === 'crew' ? LANDING_CREW : which === 'client' ? LANDING_CLIENT : 'export default () => ({ enabled: false });', loader: 'js', resolveDir: renderer }));
        builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) }));
      } }],
    });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), LANDING_DRIVER);
    const failures = [];
    for (const scene of ['ask', 'gone', 'two-asks', 'ask-then-window', 'reconnect', 'reconnect-ask']) {
      const started = Date.now();
      const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, scene], { encoding: 'utf8', timeout: 120000 });
      const report = JSON.parse(readFileSync(path.join(dir, 'result-' + scene + '.json'), 'utf8'));
      if (!report.pass || result.status !== 0) { failures.push(scene + ' (' + (Date.now() - started) + 'ms): ' + JSON.stringify(report)); continue; }
      assert.equal(report.scene, scene);
      assert.ok(report.checks.length >= (['ask', 'gone'].includes(scene) ? 4 : 3), scene + ': ' + JSON.stringify(report.checks));
    }
    assert.deepEqual(failures, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
