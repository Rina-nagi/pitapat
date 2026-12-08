import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, click, dispatch, evaluateTogether, failOnConsoleErrors, listenerLedger, mount, require, settle, submit, text, type } from './dom-harness.mjs';

failOnConsoleErrors();
const { createPortal } = require('react-dom');
const { Window } = require('happy-dom');
// One bundle, as in the app: movePortal reconnects the observers BrowserPanel registered in the same module instance.
const [panelModule, stateModule, actionsModule, linkModule, portalModule] = evaluateTogether('BrowserPanel.jsx', 'useBrowserState.js', 'browserActions.js', 'useOpenLink.js', 'portalResizeObservers.js');
const { BrowserOwner, browserApprovalTitle, browserUrl, browserBounds, browserLayout, default: BrowserPanel } = panelModule;
const useBrowserState = stateModule.default, { useBrowserActions } = actionsModule, useOpenLink = linkModule.default, { movePortal } = portalModule;
const plain = x => JSON.parse(JSON.stringify(x));
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const bounds = { x: 600, y: 160, width: 300, height: 400 };
const slotRect = { left: 12.2, top: 95.2, right: 900.9, bottom: 710.5 }, noRect = { left: 0, top: 0, right: 0, bottom: 0 };
function bridge() {
  const calls = [];
  return { calls, hideBrowser: async () => calls.push('hide'), setBrowserBounds: async value => calls.push(plain(value)), showBrowser: async () => calls.push('show') };
}

function panelBridge() {
  const b = bridge(), pushes = new Set();
  return Object.assign(b, {
    pushes,
    getBrowserState: async () => ({ url: 'http://127.0.0.1/page' }), onBrowserState: fn => { pushes.add(fn); return () => pushes.delete(fn); },
    navigateBrowser: async () => {}, goBackBrowser: async () => {}, reloadBrowser: async () => {}, stopBrowser: async () => {},
  });
}

function Host({ b, portal, link }) {
  const hostWindow = portal.ownerDocument.defaultView;
  const browser = useBrowserState(b, hostWindow), actions = useBrowserActions(browser.state.loading);
  link.open = useOpenLink({ scope: 'chat', bridge: b, setNotice: message => { throw new Error(`chat notice: ${message}`); }, browse: actions.run });
  return createPortal(React.createElement(BrowserPanel, { bridge: b, state: browser.state, stateError: browser.error, actions, active: true, hostWindow }), portal);
}

async function mountedBrowser(t, b = panelBridge()) {
  const portal = document.createElement('div'), link = {};
  document.body.append(portal);
  const view = await mount(React.createElement(Host, { b, portal, link }));
  t.after(async () => { await view.unmount(); portal.remove(); });
  await settle();
  const pick = selector => portal.querySelector(selector);
  return {
    b, portal, link, unmount: view.unmount,
    input: () => pick('input[aria-label="网址"]'),
    form: () => pick('form'),
    float: () => { const frame = pick('.browser-float'); return frame ? frame.querySelector('p')?.textContent ?? '' : undefined; },
    key: () => [...portal.querySelectorAll('button')].find(node => ['刷新', '停止载入'].includes(node.getAttribute('aria-label'))),
    spinning: () => !!pick('.browser-spinner'),
    async push(state) { await act(async () => { for (const fn of b.pushes) fn(state); }); await settle(); },
    async address(value) { await type(pick('input[aria-label="网址"]'), value); await submit(pick('form')); await settle(); },
    async popOut(child) {
      await act(async () => movePortal(portal, child.document.body));
      await view.rerender(React.createElement(Host, { b, portal, link }));
      await settle();
    },
  };
}

// Registered after mountedBrowser, so node:test runs this close after the panel has unmounted.
function popoutWindow(t, width, height) {
  const child = new Window({ url: 'http://127.0.0.1/', width, height });
  const observed = [];
  // happy-dom gives every Window the same HTMLElement.prototype and ResizeObserver class; only MutationObserver is per window.
  Object.defineProperty(child, 'ResizeObserver', { configurable: true, value: class extends child.ResizeObserver { observe(node, ...rest) { observed.push(node); return super.observe(node, ...rest); } } });
  const observe = child.MutationObserver.prototype.observe;
  t.mock.method(child.MutationObserver.prototype, 'observe', function (node, ...rest) { observed.push(node); return observe.call(this, node, ...rest); });
  t.mock.method(child.HTMLElement.prototype, 'getBoundingClientRect', function () { return this.ownerDocument === child.document && this.classList.contains('browser-viewport') ? slotRect : noRect; });
  return { child, observed, close: () => child.happyDOM.close() };
}
const nextFrame = view => act(async () => { await new Promise(resolve => view.requestAnimationFrame(() => resolve())); await flush(); });

test('popout native bounds use the independent window slot and viewport rather than main', async t => {
  const { child, observed, close } = popoutWindow(t, 680, 550);
  const mainDocument = await listenerLedger(t, document), mainWindow = await listenerLedger(t, window);
  const childDocument = await listenerLedger(t, child.document), childWindow = await listenerLedger(t, child);
  const h = await mountedBrowser(t); t.after(close);
  await h.popOut(child); await nextFrame(child);
  assert.deepEqual(h.b.calls.filter(value => typeof value === 'object').at(-1), { x: 13, y: 96, width: 667, height: 454 });
  assert.equal(h.b.calls.at(-1), 'show');
  const slot = h.portal.querySelector('.browser-viewport');
  assert.ok(observed.includes(child.document.documentElement)); assert.ok(observed.includes(child.document.body)); assert.ok(observed.includes(slot));
  assert.deepEqual(childDocument(), ['scroll:true', 'toggle:true', 'visibilitychange:false']); assert.deepEqual(childWindow(), ['resize:false']);
  assert.deepEqual(mainDocument(), []); assert.deepEqual(mainWindow(), []);
  await h.unmount(); await flush();
  assert.deepEqual(childDocument(), []); assert.deepEqual(childWindow(), []);
});

test('a main-window modal does not hide the independent window browser', async t => {
  const { child, close } = popoutWindow(t, 680, 550);
  const modal = document.createElement('dialog'); modal.setAttribute('open', ''); document.body.append(modal); t.after(() => modal.remove());
  const h = await mountedBrowser(t); t.after(close);
  await h.popOut(child); await nextFrame(child);
  assert.equal(h.b.calls.at(-1), 'show');
  t.mock.method(window, 'requestAnimationFrame', () => 0);
  const style = child.document.createElement('style'); style.textContent = '.child-modal { visibility: hidden; }'; child.document.head.append(style);
  const childModal = child.document.createElement('dialog'); childModal.className = 'child-modal'; childModal.setAttribute('open', ''); child.document.body.append(childModal);
  await nextFrame(child);
  const settled = h.b.calls.length;
  assert.equal(h.b.calls.at(-1), 'show'); assert.equal(child.getComputedStyle(childModal).visibility, 'hidden');
  style.textContent = '.child-modal { visibility: visible; }';
  assert.equal(child.getComputedStyle(childModal).visibility, 'visible');
  await nextFrame(child); assert.equal(h.b.calls.length, settled);
  await dispatch(childModal, new child.Event('toggle')); await nextFrame(child);
  assert.equal(h.b.calls.at(-1), 'hide');
});

test('moving to another window ignores the old host initial browser reply', async t => {
  const { child, close } = popoutWindow(t, 680, 550), old = deferred(), b = panelBridge();
  let first = true;
  b.getBrowserState = () => { if (first) { first = false; return old.promise; } return Promise.resolve({ url: 'http://127.0.0.1/current' }); };
  const h = await mountedBrowser(t, b); t.after(close);
  await h.popOut(child);
  await act(async () => old.resolve({ url: 'http://127.0.0.1/stale' })); await settle();
  assert.equal(h.input().value, 'http://127.0.0.1/current');
});

test('addresses normalize to HTTP(S) while credentials, blank input and executable schemes are rejected', () => {
  assert.equal(browserUrl(' example.org/read?q=one '), 'https://example.org/read?q=one');
  assert.equal(browserUrl('http://127.0.0.1:4321/'), 'http://127.0.0.1:4321/');
  for (const value of ['', 'javascript:alert(1)', 'file:///private/note', 'https://user:password@example.org', 'data:text/html,test']) assert.throws(() => browserUrl(value));
  for (const value of ['exa mple', 'https://%', 'http://[::1']) assert.throws(() => browserUrl(value), { message: '找不到这个网站，看看网址有没有打错。' });
});

test('bounds round inward and clip at the window edges, hidden slots produce no native rectangle', () => {
  assert.deepEqual(plain(browserBounds({ left: 12.2, top: 44.8, right: 900.9, bottom: 710.5 }, 900, 700)), { x: 13, y: 45, width: 887, height: 655 });
  assert.equal(browserBounds({ left: 0, top: 0, right: 0, bottom: 0 }, 900, 700), null);
  assert.equal(browserBounds({ left: 920, top: 0, right: 940, bottom: 100 }, 900, 700), null);
});

test('native layout hides before moving and shows only after the rectangle succeeds', async () => {
  const b = bridge(), errors = [], layout = browserLayout(b, error => errors.push(error));
  layout.update({ visible: true, bounds }); await flush();
  assert.deepEqual(b.calls, ['hide', bounds, 'show']);
  layout.update({ visible: true, bounds }); await flush(); assert.equal(b.calls.length, 3);
  layout.update({ visible: false, bounds: null }); await flush(); assert.equal(b.calls.at(-1), 'hide');
  layout.dispose(); await flush(); assert.equal(b.calls.at(-1), 'hide'); assert.deepEqual(errors, ['', '']);
});

test('closing or opening an overlay during setBounds cannot reveal the obsolete native slot', async () => {
  const b = bridge(), wait = deferred(); b.setBrowserBounds = async value => { b.calls.push(plain(value)); await wait.promise; };
  const layout = browserLayout(b, () => {});
  layout.update({ visible: true, bounds }); await flush();
  layout.update({ visible: false, bounds: null }); wait.resolve(); await flush();
  assert.deepEqual(b.calls, ['hide', bounds, 'hide']);
});

test('resize bursts coalesce to the final rectangle before show', async () => {
  const b = bridge(), wait = deferred(); let first = true;
  b.setBrowserBounds = async value => { b.calls.push(plain(value)); if (first) { first = false; await wait.promise; } };
  const layout = browserLayout(b, () => {});
  layout.update({ visible: true, bounds }); await flush();
  layout.update({ visible: true, bounds: { ...bounds, width: 320 } });
  layout.update({ visible: true, bounds: { ...bounds, width: 340 } });
  wait.resolve(); await flush();
  assert.deepEqual(b.calls, ['hide', bounds, 'hide', { ...bounds, width: 340 }, 'show']);
});

test('a failed bounds write leaves the page hidden and supports an explicit retry', async () => {
  const b = bridge(), errors = []; let fail = true;
  b.setBrowserBounds = async value => { b.calls.push(plain(value)); if (fail) throw new Error('Unavailable'); };
  const layout = browserLayout(b, error => errors.push(error));
  layout.update({ visible: true, bounds }); await flush();
  assert.equal(b.calls.includes('show'), false); assert.equal(errors.at(-1), 'Unavailable');
  fail = false; layout.update({ visible: true, bounds }, true); await flush();
  assert.equal(b.calls.at(-1), 'show'); assert.equal(errors.at(-1), '');
});

test('unmount while show is pending finishes with hide and no post-unmount error updates', async () => {
  const b = bridge(), wait = deferred(), errors = [];
  b.showBrowser = async () => { b.calls.push('show'); await wait.promise; };
  const layout = browserLayout(b, error => errors.push(error));
  layout.update({ visible: true, bounds }); await flush(); layout.dispose(); wait.resolve(); await flush();
  assert.equal(b.calls.at(-1), 'hide'); assert.deepEqual(errors, []);
});

test('browser content keeps manual navigation and empty state while the shared side panel owns its shell', async t => {
  const element = active => React.createElement(BrowserPanel, { active, state: { url: '', title: '', canGoBack: false }, actions: { notice: '', run() {}, dismiss() {} } });
  const view = await mount(element(true)); t.after(view.unmount);
  const root = view.container, section = root.querySelector('section');
  assert.equal(section.className, 'browser-content'); assert.ok(root.querySelector('input[aria-label="网址"]')); assert.equal(root.querySelector('button[aria-label="网页后退"]').disabled, true); assert.match(text(root), /从一个网址开始/);
  assert.doesNotMatch(root.innerHTML, /browser-divider|browser-panel|收起浏览器面板|正在使用|没有鼠在用/);
  assert.equal(section.hidden, false);
  await view.rerender(element(false));
  assert.equal(root.querySelector('section.browser-content').hidden, true);
  const closed = await mount(element(false)); t.after(closed.unmount); assert.equal(closed.container.querySelector('section.browser-content').hidden, true);
});

test('a slow page A replaced by B: only B can float a failure, stop floats nothing, the typed address stays', async t => {
  const b = panelBridge(), replies = new Map(), calls = [];
  b.getBrowserState = async () => ({ url: 'https://example.test/', title: 'Example', canGoBack: true, loading: false });
  b.navigateBrowser = url => { calls.push(url); const reply = deferred(); replies.set(url, reply); return reply.promise; };
  b.stopBrowser = async () => { calls.push('stop'); return { ok: true }; };
  const h = await mountedBrowser(t, b);
  await h.address('a.test'); await h.push({ url: 'https://example.test/', title: 'Example', canGoBack: true, loading: true }); await h.address('b.test');
  assert.deepEqual(calls, ['https://a.test/', 'https://b.test/']);
  await act(async () => replies.get('https://a.test/').resolve({ ok: false, error: { message: 'A 的那句' } })); await settle();
  assert.equal(h.float(), undefined);
  await act(async () => replies.get('https://b.test/').resolve({ ok: false, error: { message: '找不到这个网站，看看网址有没有打错。' } })); await settle();
  assert.equal(h.float(), '找不到这个网站，看看网址有没有打错。');
  assert.equal(h.input().value, 'b.test');
  await h.address('c.test'); assert.equal(h.float(), undefined);
  assert.equal(h.key().getAttribute('aria-label'), '停止载入');
  await click(h.key()); await settle();
  await act(async () => replies.get('https://c.test/').resolve({ ok: false, error: { message: 'C 的那句' } })); await settle();
  assert.equal(h.float(), undefined);
  assert.deepEqual(calls, ['https://a.test/', 'https://b.test/', 'https://c.test/', 'stop']);
});

test('a chat link opened after an address-bar load wins: the earlier late failure never floats, the link failure floats in the browser', async t => {
  const b = panelBridge(), replies = new Map();
  b.getBrowserState = async () => ({ url: 'https://example.test/', canGoBack: true, loading: false });
  b.navigateBrowser = url => { const reply = deferred(); replies.set(url, reply); return reply.promise; };
  const h = await mountedBrowser(t, b);
  await h.address('a.test');
  let link; await act(async () => { link = h.link.open('https://b.test/'); }); await settle();
  await act(async () => replies.get('https://a.test/').resolve({ ok: false, error: { message: 'A 的那句' } })); await settle();
  assert.equal(h.float(), undefined);
  await act(async () => { replies.get('https://b.test/').resolve({ ok: false, error: { message: '连不上这个网站，过一会儿再试。' } }); await link; }); await settle();
  assert.equal(h.float(), '连不上这个网站，过一会儿再试。');
});

test('focusing, pressing on the already focused field, or typing drops the float at once and keeps the typed text', async t => {
  const b = panelBridge();
  b.getBrowserState = async () => ({ url: 'https://example.test/', canGoBack: true, loading: false });
  b.navigateBrowser = async () => ({ ok: false, error: { message: '找不到这个网站，看看网址有没有打错。' } });
  const h = await mountedBrowser(t, b);
  const fail = async () => { await submit(h.form()); await settle(); assert.equal(h.float(), '找不到这个网站，看看网址有没有打错。'); };
  await type(h.input(), 'exampel.test'); await fail();
  assert.equal(document.activeElement === h.input(), false);
  await act(async () => h.input().focus()); assert.equal(h.float(), undefined); assert.equal(h.input().value, 'exampel.test');
  await fail();
  assert.equal(document.activeElement === h.input(), true);
  await dispatch(h.input(), new PointerEvent('pointerdown', { bubbles: true })); assert.equal(h.float(), undefined); assert.equal(h.input().value, 'exampel.test');
  await fail();
  await type(h.input(), 'example.test'); assert.equal(h.float(), undefined); assert.equal(h.input().value, 'example.test');
});

test('the spinner and the reload / stop key follow only the pushed loading state; a new load clears the old float', async t => {
  const b = panelBridge(), calls = [];
  b.getBrowserState = async () => ({ url: 'https://example.test/', canGoBack: false, loading: false });
  b.reloadBrowser = async () => { calls.push('reload'); return { ok: false, error: { message: '连不上这个网站，过一会儿再试。' } }; };
  const h = await mountedBrowser(t, b);
  assert.equal(h.key().getAttribute('aria-label'), '刷新'); assert.equal(h.spinning(), false);
  await click(h.key()); await settle();
  assert.deepEqual(calls, ['reload']); assert.equal(h.float(), '连不上这个网站，过一会儿再试。');
  await h.push({ url: 'https://example.test/', canGoBack: false, loading: true });
  assert.equal(h.key().getAttribute('aria-label'), '停止载入'); assert.equal(h.spinning(), true); assert.doesNotMatch(h.portal.innerHTML, /连不上这个网站/);
  await h.push({ url: 'https://example.test/', canGoBack: false, loading: false });
  assert.equal(h.key().getAttribute('aria-label'), '刷新'); assert.equal(h.spinning(), false);
});

test('browser navigation failures arriving as {ok:false} float the Chinese message and keep the typed address', async t => {
  const b = panelBridge(), first = deferred(), calls = [];
  b.getBrowserState = async () => ({ url: 'https://example.test/', canGoBack: true, loading: false });
  b.navigateBrowser = url => { calls.push(url); return first.promise; };
  const h = await mountedBrowser(t, b);
  await h.address('example.test/missing');
  assert.deepEqual(calls, ['https://example.test/missing']);
  await act(async () => first.resolve({ ok: false, error: { code: 'ERR_NAME_NOT_RESOLVED', message: '找不到这个网站，看看网址有没有打错。' } })); await settle();
  assert.equal(h.input().value, 'example.test/missing');
  assert.equal(h.float(), '找不到这个网站，看看网址有没有打错。');
});

test('browser approval titles require the exact MCP server and tool identity for both runners', () => {
  for (const tool of ['mcp__mousecrew_browser__navigate', 'mousecrew_browser_navigate']) {
    const request = { source: 'mcp', server: 'mousecrew_browser', tool, input: JSON.stringify({ url: 'https://example.org/path?key=hidden' }) };
    assert.equal(browserApprovalTitle(request, '鼠鼠'), '鼠鼠想打开 example.org');
    assert.equal(browserApprovalTitle({ ...request, server: 'another_server' }, '鼠鼠'), null);
    assert.equal(browserApprovalTitle({ ...request, source: 'builtin' }, '鼠鼠'), null);
    assert.equal(browserApprovalTitle({ ...request, tool: `${tool}_other` }, '鼠鼠'), null);
    assert.equal(browserApprovalTitle({ ...request, input: '{"url":' }, '鼠鼠'), '鼠鼠想打开网页');
    assert.equal(browserApprovalTitle({ ...request, input: { url: 'https://name:secret@example.org:8443/path?q=secret' } }, '鼠鼠'), '鼠鼠想打开 example.org:8443');
    assert.equal(browserApprovalTitle({ ...request, input: { url: 'file:///private' } }, '鼠鼠'), '鼠鼠想打开网页');
  }
  assert.equal(browserApprovalTitle({ source: 'mcp', server: 'mousecrew_browser', tool: 'mousecrew_browser_click' }, '鼠鼠'), '鼠鼠想点击网页上的元素');
  assert.equal(browserApprovalTitle({ source: 'mcp', server: 'mousecrew_browser', tool: 'mousecrew_browser', input: { tool: 'navigate' } }, '鼠鼠'), null);
});


test('owner badge uses window identity and portrait; collapsed notice opens only for a known owner', async t => {
  const props = { state: { available: true, owner: 'two', displayName: 'Snapshot name' }, agents: { two: { displayName: 'Current name' } }, avatars: { two: 'blob:portrait' } };
  const shown = async extra => { const view = await mount(React.createElement(BrowserOwner, { ...props, ...extra })); t.after(view.unmount); return view.container; };
  const badge = await shown();
  assert.match(text(badge), /Current name正在浏览/); assert.equal(badge.querySelector('img').getAttribute('src'), 'blob:portrait'); assert.doesNotMatch(badge.innerHTML, /Snapshot name/);
  let opens = 0; const notice = await shown({ onOpen: () => opens++ });
  assert.equal(notice.querySelectorAll('button').length, 1);
  await click(notice.querySelector('button')); assert.equal(opens, 1);
  for (const state of [null, { available: false }, { available: true, owner: null }]) {
    assert.equal((await shown({ state, onOpen() {} })).innerHTML, '');
  }
  for (const state of [null, { available: false }, { available: true, owner: null }]) assert.equal((await shown({ state, agents: {}, avatars: {} })).innerHTML, '');
});
