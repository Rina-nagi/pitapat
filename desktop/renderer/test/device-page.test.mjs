import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, replaceGlobal, settle, settled } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

failOnConsoleErrors();
const DevicePage = load('DevicePage.jsx'), DeviceLogs = load('DeviceLogs.jsx'), DeviceAgents = load('DeviceAgents.jsx');

const healthAt = capabilities => ({ ok: true, now: '2026-10-13T18:00:00Z', startedAt: '2026-10-13T17:59:00Z', capabilities });
const backend = also => async args => (await also?.(args)) || (args.route === '/api/logs' ? Response.json({ entries: [], oldest: null, newest: null }) : undefined);
// The fixture checks the device token before every reply, but /healthz is read without one (the real backend serves it open), so health is answered ahead of the fixture.
async function deviceApp(t, { capabilities = ['logs', 'agent-status-detail'], also, ...options } = {}) {
  let fixtureFetch;
  t.after(() => { if (fixtureFetch) globalThis.fetch = fixtureFetch; });
  const a = await appHarness(t, { reply: backend(also), ...options });
  fixtureFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => new URL(url).pathname === '/healthz' ? Response.json(healthAt(capabilities)) : fixtureFetch(url, init);
  return a;
}
const rosterDevice = id => ({ id, name: id, kind: id === 'local' ? 'local' : 'ssh', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'] });
const shownPanel = root => all(root, '[role="tabpanel"][id*="-device-panel-"]').find(panel => !panel.hidden)?.id;
const flush = async a => { await settled(); await (a ? a.settle() : settle()); };
const tick = async (t, ms) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };

function onboardingRecord(t, deviceId) {
  localStorage.setItem('mousecrew:onboarding', JSON.stringify({ version: 1, state: 'done', step: 'guide', deviceId, workspaceId: 'desk', mainWindowId: 'x', guide: 'receipt', tourStep: 1 }));
  t.after(() => localStorage.removeItem('mousecrew:onboarding'));
}
const timers = { async tick(ms) { await act(async () => { mock.timers.tick(ms); }); } };
async function startTour(a) {
  const app = a.app('local'), guide = all(app, 'button.dashboard-card').find(card => card.querySelector('h2')?.textContent === '用户指南');
  assert.ok(guide, 'local opens on its own dashboard: no device navigation is addressed to it yet');
  await click(guide); await a.settle();
  await click(button(app, '再看一遍引导')); await a.settle();
  await click(all(app, '.user-guides button').find(node => node.textContent.trim() === '带我认一下按钮')); await a.settle();
  const step = async () => { await timers.tick(0); await a.settle(); await timers.tick(50); await a.settle(); };
  await step();
  return { async next() { await click(document.querySelector('.driver-popover-next-btn')); await a.settle(); await step(); } };
}
const themeNames = ['--canvas', '--mono', '--term-fg', '--term-accent', '--term-selection', ...['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'].flatMap(color => [`--term-${color}`, `--term-bright-${color}`])];
// node's mock timers give a setTimeout without a delay a NaN due time, so it stays queued behind any pending timer; xterm schedules its writes that way and browsers run them at 0.
function browserTimerDelays(t) {
  let mocked;
  t.after(() => { if (mocked) globalThis.setTimeout = mocked; });
  return () => { mocked = globalThis.setTimeout; globalThis.setTimeout = (callback, delay, ...args) => mocked(callback, Math.max(0, Number(delay) || 0), ...args); };
}
function terminalTheme(t) {
  const style = document.documentElement.style;
  for (const name of themeNames) style.setProperty(name, name === '--mono' ? 'monospace' : '#123456');
  style.setProperty('--font-code', '13px'); style.setProperty('font-size', '16px');
  t.after(() => { for (const name of [...themeNames, '--font-code', 'font-size']) style.removeProperty(name); });
}

test('connection menu selects the named device page; selecting a window returns to conversation', async t => {
  const a = await deviceApp(t);
  assert.equal(a.root.querySelector('.server-status'), null);
  await a.selectDevice('local');
  const app = a.app('local');
  assert.equal(app.querySelector('.dashboard-caption').textContent, 'local');
  assert.equal(app.querySelector('.device-page').getAttribute('aria-label'), 'local的状态');
  assert.equal(app.hidden, false); assert.equal(app.querySelector('.device-page').hidden, false);
  await a.selectDevice('B');
  assert.equal(app.hidden, true, 'picking B leaves the local device page inactive');
  await a.chooseWindow('local');
  assert.equal(app.hidden, false); assert.equal(app.querySelector('.device-page'), null);
});

test('log intent follows the clicked device, not the previously selected device, and removal never redirects it', async t => {
  onboardingRecord(t, 'B');
  const a = await deviceApp(t);
  const tour = await startTour(a); await tour.next();
  await a.selectDevice('local');
  assert.equal(a.app('local').hidden, false); assert.equal(shownPanel(a.app('local')), 'local-device-panel-overview');
  await tour.next();
  assert.equal(a.app('B').hidden, false); assert.equal(a.app('local').hidden, true);
  assert.equal(shownPanel(a.app('B')), 'B-device-panel-logs');
  assert.equal(shownPanel(a.app('local')), 'local-device-panel-overview', 'the previously selected device keeps its own tab');
  const local = rosterDevice('local'), remote = rosterDevice('B');
  await a.roster([local]);
  assert.equal(a.app('B'), null); assert.equal(a.app('local').hidden, false);
  await a.roster([local, remote]);
  assert.equal(a.app('B').hidden, true); assert.equal(a.app('B').querySelector('.device-page'), null, 'B comes back without the log request it had when removed');
  await a.roster([local]);
  await tour.next();
  assert.equal(a.app('local').hidden, false); assert.equal(shownPanel(a.app('local')), 'local-device-panel-overview', 'a stale step for B never lands on the local page');
  await a.roster([local, remote]);
  assert.equal(a.app('B').hidden, true); assert.equal(a.app('B').querySelector('.device-page'), null); assert.equal(a.app('local').hidden, false);
  assert.equal(a.bridgeCalls.some(call => ['retryDevice', 'setDeviceEnabled'].includes(call[0])), false);
});

test('menu log navigation only hides the device terminal; remote heading preserves it and reopening reuses the session', async t => {
  onboardingRecord(t, 'B'); terminalTheme(t);
  const opened = [], closed = [], listeners = new Set(), emit = event => listeners.forEach(listener => listener(event)), delays = browserTimerDelays(t);
  const a = await deviceApp(t, { bridge: { styleNonce: 'fixture-nonce',
    openTerminal: async options => { opened.push(options); return { ok: true, value: { id: 'C001-synthetic-session' } }; },
    closeTerminal: async id => { closed.push(id); return { ok: true }; },
    onTerminalEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    resizeTerminal: async () => ({ ok: true }), writeTerminal: async () => ({ ok: true }) } });
  delays();
  const tour = await startTour(a); await tour.next();
  await a.selectDevice('B');
  const app = a.app('B'), page = () => app.querySelector('.device-page'), workspace = () => app.querySelector('.terminal-workspace'), rows = () => app.querySelector('.terminal-panel .xterm-rows').textContent;
  await click(button(app, '终端')); await flush(a);
  assert.deepEqual(opened, [{ cols: 80, rows: 24, scope: 'device', deviceId: 'B' }]);
  const panel = app.querySelector('.terminal-panel');
  await act(async () => emit({ id: 'C001-synthetic-session', type: 'data', data: 'output stays' }));
  for (let i = 0; i < 3; i++) { await timers.tick(20); await flush(a); }
  assert.match(rows(), /output stays/);
  assert.equal(page().hidden, true); assert.equal(workspace().hidden, false); assert.equal(panel.hidden, false);
  await click(document.querySelector('[data-sidebar-device="B"] .sidebar-device-name')); await flush(a);
  assert.equal(page().hidden, true, 'the device heading keeps the terminal in front'); assert.equal(workspace().hidden, false);
  await tour.next();
  assert.equal(page().hidden, false); assert.equal(shownPanel(app), 'B-device-panel-logs'); assert.equal(workspace().hidden, true);
  assert.equal(app.querySelector('.terminal-panel'), panel, 'the session stays mounted while the logs are in front'); assert.equal(panel.hidden, true);
  assert.deepEqual(closed, []); assert.match(rows(), /output stays/);
  await click(button(app, '终端')); await flush(a);
  assert.equal(workspace().hidden, false); assert.equal(page().hidden, true); assert.equal(panel.hidden, false);
  assert.deepEqual(all(app, '.terminal-tab').map(tab => tab.textContent), ['终端 1']); assert.equal(app.querySelector('.terminal-panel'), panel);
  assert.equal(opened.length, 1); assert.deepEqual(closed, []); assert.match(rows(), /output stays/);
});

test('device-page blocked-delete action opens the exact window in the existing brain-change login path', async t => {
  const provider = { id: 'custom-a', name: '自定义甲', custom: true, authTypes: ['api_key'], loggedIn: true, credential: 'key', baseUrl: 'https://example.invalid', api: 'openai-completions' };
  const a = await deviceApp(t, { capabilities: ['logs', 'login-key-only', 'login-custom-providers', 'agent-status-detail'], also: ({ route, options }) => {
    if (route === '/api/login/providers' && !options.method) return Response.json({ pi: { available: true }, providers: [provider] });
    if (route === '/api/login/providers/custom-a' && options.method === 'DELETE') return Response.json({ error: 'in use', code: 'provider_in_use', windows: [{ id: 'x', name: 'local window' }] }, { status: 409 });
  } });
  await a.selectDevice('local'); await flush(a);
  const app = a.app('local');
  await click(button(app, '模型登录')); await flush(a);
  await click(button(app.querySelector('.device-keys'), '删除')); await flush(a);
  await click(button(document.querySelector('.device-provider-delete-dialog'), '确认删除')); await flush(a);
  const blocked = document.querySelector('.device-provider-delete-dialog');
  assert.match(blocked.textContent, /local window/);
  await click(button(blocked, '去换模型')); await flush(a);
  assert.equal(document.querySelector('.device-provider-delete-dialog'), null);
  const login = () => document.querySelector('.login-shell');
  assert.ok(login(), 'the brain-change login dialog opens');
  assert.equal(login().querySelector('#login-title').textContent, '选怎么连', 'two devices can log in, yet the dialog skips the device question and starts past the chosen window');
  assert.equal(login().querySelector('.login-steps [aria-current="step"]').textContent, '2怎么连接');
  await click(button(login(), '返回')); await flush(a);
  assert.equal(login().querySelector('#login-title').textContent, '选择工作区和窗口');
  assert.deepEqual(all(login(), '.login-option').map(node => [node.textContent, node.getAttribute('aria-pressed')]), [['local', 'true']]);
  assert.match(login().querySelector('.login-description[role="note"]').textContent, /^给 local window 更换模型/);
});

const detail = { state: 'idle', activity: null, turn: null, process: null, processAlive: true, displayName: '甲' };
test('agents render in sidebar order with no management buttons; zero agents has no table headers; old version has a note', async t => {
  const render = async props => { const view = await mount(React.createElement(DeviceAgents, { agents: { a: detail, b: { ...detail, displayName: '乙' } }, workspaces: [{ id: 'desk', windows: ['b', 'a'] }], detailed: true, now: 0, ...props })); t.after(() => view.unmount()); return view.container; };
  const table = await render({});
  assert.deepEqual(all(table, 'tbody th[scope="row"]').map(node => node.getAttribute('aria-label')), ['乙', '甲']);
  assert.equal(all(table, 'button').length, 0);
  assert.deepEqual(all(table, 'thead th').map(node => node.textContent), ['谁', '在哪个工位', '现在', '这一轮多久了']);
  const empty = await render({ agents: {} });
  assert.match(empty.textContent, /还没有小机/); assert.equal(empty.querySelector('thead'), null);
  assert.match((await render({ detailed: false })).textContent, /这台的后台版本旧，只看得到忙不忙/);
});

function clientFixture(capabilities = ['logs', 'agent-status-detail'], deviceCapabilities = ['never-use-device-capability']) {
  const listeners = new Set(), calls = []; let device = { id: 'D', kind: 'local', name: '远处那台', state: 'ready', capabilities: deviceCapabilities }, revision = 0;
  return { calls, deviceId: 'D', device: () => device, revision: () => revision,
    bridge: { backendTail: async () => ({ log: { lines: [] } }) },
    health: async () => { calls.push('health'); return healthAt(capabilities); },
    api: async route => { calls.push(route); return { entries: [], oldest: null, newest: null }; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async change(state) { await act(async () => { device = { ...device, state, detail: '原样的连接说明' }; revision++; listeners.forEach(fn => fn()); }); await settle(); } };
}
const healthReads = client => client.calls.filter(call => call === 'health').length;
const logReads = client => client.calls.filter(call => call.startsWith('/api/logs'));
async function mountPage(t, props) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let current = props;
  const view = await mount(React.createElement(DevicePage, current)); t.after(() => view.unmount());
  await flush();
  return { root: view.container, page: () => view.container.querySelector('.device-page'),
    async render(next) { current = { ...current, ...next }; await view.rerender(React.createElement(DevicePage, current)); await flush(); },
    tick: ms => tick(t, ms), unmount: () => view.unmount() };
}
function resizeLedger(t) {
  const observers = [];
  replaceGlobal(t, 'ResizeObserver', class { constructor(resize) { this.resize = resize; this.targets = []; observers.push(this); } observe(target) { this.targets.push(target); } unobserve() {} disconnect() { this.stopped = true; } });
  return observers;
}

test('desktop navigation opens the matching tab; recovery log navigation follows the tail and stops on manual reading', async t => {
  const observers = resizeLedger(t), scrolled = [];
  t.mock.method(HTMLElement.prototype, 'scrollIntoView', function (options) { scrolled.push([this.className, options?.block]); });
  const client = clientFixture(), h = await mountPage(t, { client, agents: {}, workspaces: [], active: true });
  const page = h.page();
  assert.equal(shownPanel(h.root), 'D-device-panel-overview');
  for (const [serial, section, panel] of [[1, 'logs', 'logs'], [2, 'keys', 'login'], [3, 'usage', 'usage'], [4, undefined, 'overview']]) {
    page.scrollTop = 100; await h.render({ navigation: { serial, section } });
    assert.equal(shownPanel(h.root), `D-device-panel-${panel}`); assert.equal(page.scrollTop, 0);
  }
  assert.equal(scrolled.length, 0);
  await client.change('backend_down'); assert.equal(shownPanel(h.root), undefined);
  await h.render({ navigation: { serial: 5, section: 'logs' } });
  assert.deepEqual(scrolled, [['device-section device-recovery-tail', 'start']]);
  const observer = observers.find(item => item.targets.includes(page.firstElementChild));
  await act(async () => observer.resize()); assert.equal(scrolled.length, 2, 'content loading above the tail cannot push it out of view');
  page.scrollTop = 350; await dispatch(page, new Event('scroll', { bubbles: false })); assert.equal(observer.stopped, true);
  await act(async () => observer.resize()); assert.equal(scrolled.length, 2); assert.equal(page.scrollTop, 350);
});

test('recovery log navigation also lets go when the person touches the page', async t => {
  const observers = resizeLedger(t), scrolled = [];
  t.mock.method(HTMLElement.prototype, 'scrollIntoView', function (options) { scrolled.push([this.className, options?.block]); });
  const client = clientFixture(), h = await mountPage(t, { client, agents: {}, workspaces: [], active: true });
  const page = h.page();
  await client.change('backend_down');
  await h.render({ navigation: { serial: 1, section: 'logs' } });
  assert.deepEqual(scrolled, [['device-section device-recovery-tail', 'start']]);
  const observer = observers.find(item => item.targets.includes(page.firstElementChild));
  await dispatch(page.querySelector('.device-recovery-tail'), new Event('touchstart', { bubbles: true }));
  assert.equal(observer.stopped, true, 'a touch on a phone-sized screen ends the follow like a wheel or a click does');
  await act(async () => observer.resize()); assert.equal(scrolled.length, 1);
});

const usageGroup = { key: 'a', calls: 2, input: 100, cacheWrite: 50, cacheRead: 150, output: 20, reasoning: 7, listPriceUsd: 0.5, withoutListPrice: 0, providers: ['openai-codex'] };
test('inactive, hidden and mobile device pages never consume desktop navigation; usage detail closes on a new request', async t => {
  replaceGlobal(t, 'IntersectionObserver', undefined); // happy-dom ships an IntersectionObserver that never reports.
  const client = clientFixture(['logs', 'usage']), navigation = { serial: 1, section: 'logs' };
  client.api = async route => { client.calls.push(route); if (route.startsWith('/api/usage/balances')) return { providers: [] }; if (route.startsWith('/api/usage')) return new URL(route, 'http://fixture').pathname.endsWith('/rows') ? { rows: [], nextCursor: null } : { groups: [usageGroup] }; return { entries: [], oldest: null, newest: null }; };
  const h = await mountPage(t, { client, agents: {}, workspaces: [], active: false }), page = h.page();
  page.scrollTop = 50; await h.render({ navigation });
  assert.equal(shownPanel(h.root), 'D-device-panel-overview'); assert.equal(page.scrollTop, 50);
  await h.render({ active: true, visible: false });
  assert.equal(shownPanel(h.root), 'D-device-panel-overview'); assert.equal(page.scrollTop, 50);
  await h.render({ visible: true, mobileView: 'logs' }); assert.equal(page.scrollTop, 50);
  await h.render({ mobileView: null });
  assert.equal(shownPanel(h.root), 'D-device-panel-logs'); assert.equal(page.scrollTop, 0);
  await click(h.root.querySelector('#D-device-tab-usage')); await flush();
  const usage = h.root.querySelector('#D-device-panel-usage');
  await click(button(usage, 'API')); await flush(); await click(button(usage, '详情 ›')); await flush();
  assert.ok(usage.querySelector('[aria-label="API 调用详情"]'), 'usage details open');
  await h.render({ navigation: { serial: 2, section: 'logs' } }); await h.render({});
  assert.equal(usage.querySelector('[aria-label="API 调用详情"]'), null); assert.ok(usage.querySelector('[aria-label="花了多少"]'));
  assert.equal(shownPanel(h.root), 'D-device-panel-logs');
});

test('page reads its own health capabilities, no logs on old backend and old health no uptime', async t => {
  const client = clientFixture([], ['logs', 'agent-status-detail']), h = await mountPage(t, { client, agents: { a: detail }, workspaces: [], active: true });
  assert.match(h.root.querySelector('.device-backend-state').textContent, /在跑 · 已经起来 1 分 0 秒/);
  const logs = h.root.querySelector('#D-device-panel-logs');
  assert.match(logs.textContent, /这台的后台版本旧，还没有日志本/); assert.equal(logs.querySelector('[aria-label="设备日志"]'), null);
  assert.equal(healthReads(client), 1); assert.deepEqual(logReads(client), []);
  client.health = async () => { client.calls.push('health'); return { ok: true, capabilities: [] }; };
  await h.tick(5000);
  const backendState = h.root.querySelector('.device-backend-state').textContent;
  assert.match(backendState, /在跑/); assert.doesNotMatch(backendState, /已经起来/);
});

test('down clears all three sections and disables log reads; ready reloads without refresh; inactive stops health', async t => {
  const client = clientFixture(), h = await mountPage(t, { client, agents: { a: detail }, workspaces: [], active: true });
  const desktopSections = () => ({ keys: !!h.root.querySelector('.device-keys'), usage: !!h.root.querySelector('.device-usage') });
  assert.ok(h.root.querySelector('[aria-label="设备日志"]'));
  assert.deepEqual(desktopSections(), { keys: true, usage: true }, 'the desktop page shows keys and usage while ready');
  await client.change('backend_down');
  assert.deepEqual(desktopSections(), { keys: false, usage: false }, 'down removes keys and usage from the desktop page');
  assert.match(h.root.textContent, /这台电脑的后台没起来/); assert.ok(h.root.querySelector('.device-recovery-tail'));
  assert.equal(h.root.querySelector('[aria-label="设备日志"]'), null);
  const reads = logReads(client).length;
  await h.tick(5000); assert.equal(healthReads(client), 1); assert.equal(logReads(client).length, reads);
  await client.change('offline');
  assert.equal(h.root.querySelector('.device-recovery-tail'), null);
  const logs = h.root.querySelector('#D-device-panel-logs');
  assert.equal(logs.querySelector('[aria-label="设备日志"]'), null); assert.equal(logs.querySelector('.device-log-section .device-note').textContent, '连上以后这里接着显示');
  await client.change('ready');
  assert.equal(healthReads(client), 2); assert.ok(h.root.querySelector('[aria-label="设备日志"]'));
  await h.render({ active: false }); await h.tick(5000); assert.equal(healthReads(client), 2);
  await h.unmount(); await h.tick(60000); assert.equal(healthReads(client), 2);
  const phoneClient = clientFixture(), phone = await mount(React.createElement(DevicePage, { client: phoneClient, agents: { a: detail }, workspaces: [], active: true, mobileView: 'device' })); t.after(() => phone.unmount());
  await flush();
  assert.ok(phone.container.querySelector('[aria-label="小机状态"] .mobile-agent-card[data-agent="a"]'), 'the phone device page shows the agent card while ready');
  await phoneClient.change('backend_down');
  assert.equal(phone.container.querySelector('[aria-label="小机状态"]'), null, 'down removes the agent section from the phone device page');
  assert.ok(phone.container.querySelector('.device-recovery-tail'));
});

function logLayout(t, box, { rowHeight = 20, clientHeight = 100 } = {}) {
  let top = 0;
  const rows = () => all(box, '[data-log-seq]');
  Object.defineProperties(box, {
    clientHeight: { configurable: true, get: () => clientHeight },
    scrollHeight: { configurable: true, get: () => rows().length * rowHeight },
    scrollTop: { configurable: true, get: () => top, set: value => { top = Math.max(0, Math.min(value, box.scrollHeight - clientHeight)); } },
  });
  const rect = Element.prototype.getBoundingClientRect;
  t.mock.method(Element.prototype, 'getBoundingClientRect', function () {
    if (this === box) return { top: 0, bottom: clientHeight, height: clientHeight, left: 0, right: 0, width: 0, x: 0, y: 0 };
    const index = this.hasAttribute?.('data-log-seq') && box.contains(this) ? rows().indexOf(this) : -1;
    if (index < 0) return rect.call(this);
    const y = index * rowHeight - top;
    return { top: y, bottom: y + rowHeight, height: rowHeight, left: 0, right: 0, width: 0, x: 0, y };
  });
  return { offset: seq => box.querySelector(`[data-log-seq="${seq}"]`).getBoundingClientRect().top, bottom: () => box.scrollHeight - clientHeight };
}
const gate = () => { let open; const ready = new Promise(resolve => { open = resolve; }); return { ready, async open() { await act(async () => { open(); }); await flush(); } }; };
async function read(box, { deltaY, top }) {
  await dispatch(box, new WheelEvent('wheel', { deltaY, bubbles: true }));
  box.scrollTop = top;
  await dispatch(box, new Event('scroll'));
  await dispatch(box, new Event('scrollend'));
  await flush();
}

test('log text is escaped, warn/error distinct, deleted agents retain id; filter controls and bounded scroll restoration', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const client = clientFixture(), entries = [{ seq: 3, ts: '2026-10-13T18:00:00Z', agent: null, level: 'warn', text: '<script>no()</script>' }, { seq: 4, ts: '2026-10-13T18:00:01Z', agent: 'gone', level: 'error', text: 'raw' }];
  client.api = async route => { client.calls.push(route); return { entries, oldest: 1, newest: 4 }; };
  const view = await mount(React.createElement(DeviceLogs, { client, enabled: true, revision: 0, agents: { a: detail }, workspaces: [], message: '' })); t.after(() => view.unmount());
  await settle();
  const box = view.container.querySelector('[aria-label="设备日志"]');
  assert.match(box.innerHTML, /&lt;script&gt;/); assert.equal(box.querySelector('script'), null);
  assert.ok(box.querySelector('.log-warn')); assert.ok(box.querySelector('.log-error'));
  assert.deepEqual(all(box, '.device-log-who').map(node => node.textContent), ['后台', 'gone']);
  assert.equal(view.container.querySelector('input[type="search"]').getAttribute('aria-label'), '搜索日志');
  assert.equal(all(view.container, 'input[type="checkbox"]').filter(node => node.checked).length, 1);
  const stream = clientFixture(); let last = 200;
  stream.api = async route => {
    stream.calls.push(route);
    const after = Number(new URLSearchParams(route.split('?')[1]).get('after')), start = after ? after + 1 : Math.max(1, last - 199), end = after ? Math.min(last, after + 200) : last;
    return { entries: Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => ({ seq: start + i, text: 'row', ts: '2026-10-13T18:00:00Z' })), oldest: 1, newest: last };
  };
  const live = await mount(React.createElement(DeviceLogs, { client: stream, enabled: true, revision: 0, agents: {}, workspaces: [] })); t.after(() => live.unmount());
  const rows = live.container.querySelector('[aria-label="设备日志"]'), layout = logLayout(t, rows);
  const span = () => { const seqs = all(rows, '[data-log-seq]').map(row => Number(row.getAttribute('data-log-seq'))); return [seqs.length, seqs[0], seqs.at(-1)]; };
  await flush();
  last = 2000;
  for (let i = 0; i < 9; i++) await tick(t, 2000);
  assert.deepEqual(span(), [2000, 1, 2000]); assert.equal(rows.scrollTop, layout.bottom());
  await read(rows, { deltaY: -120, top: 20007 });
  const reading = layout.offset(1001);
  last = 2200; await tick(t, 2000);
  assert.deepEqual(span(), [2000, 201, 2200], 'new rows past the row limit drop the oldest ones');
  assert.equal(layout.offset(1001), reading, 'the row being read keeps its place when the oldest rows above it are dropped');
});

test('prepend restores the same visible row offset rather than total height (including capped history)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const client = clientFixture(), newest = 2400, first = gate(); let held = first;
  client.api = async route => {
    client.calls.push(route);
    const before = Number(new URLSearchParams(route.split('?')[1]).get('before')) || newest + 1, start = Math.max(1, before - 200);
    if (held) { const page = held; held = null; await page.ready; }
    return { entries: Array.from({ length: before - start }, (_, i) => ({ seq: start + i, text: 'row', ts: '2026-10-13T18:00:00Z' })), oldest: 1, newest };
  };
  const view = await mount(React.createElement(DeviceLogs, { client, enabled: true, revision: 0, agents: {}, workspaces: [] })); t.after(() => view.unmount());
  const box = view.container.querySelector('[aria-label="设备日志"]'), layout = logLayout(t, box);
  const seqs = () => all(box, '[data-log-seq]').map(row => Number(row.getAttribute('data-log-seq')));
  await first.open();
  assert.equal(box.scrollTop, layout.bottom());
  const olderHeld = async () => { const page = held = gate(); await read(box, { deltaY: -120, top: 3 }); return page; };
  let page = await olderHeld();
  assert.deepEqual([seqs().length, seqs()[0]], [200, 2201], 'the older page is still in flight');
  const offset = layout.offset(2201);
  await page.open();
  assert.deepEqual([seqs().length, seqs()[0]], [400, 2001], 'the older page is prepended');
  assert.equal(layout.offset(2201), offset, 'the row read before the prepend keeps its place');
  for (let i = 0; i < 8; i++) await read(box, { deltaY: -120, top: 3 });
  page = await olderHeld();
  assert.deepEqual([seqs().length, seqs()[0], seqs().at(-1)], [2000, 401, 2400], 'the older page at the row limit is still in flight');
  const capped = layout.offset(401);
  await page.open();
  assert.deepEqual([seqs().length, seqs()[0], seqs().at(-1)], [2000, 201, 2200], 'at the row limit the older page stays and the newest rows are dropped');
  assert.equal(layout.offset(401), capped, 'with the tail trimmed the total height is unchanged, yet the row read before the prepend keeps its place');
});

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'} log upward reading survives refresh and resumes only at the bottom or follow control`, async t => {
  const client = clientFixture(), first = gate();
  let count = 0, release, hold = true;
  client.api = async route => {
    client.calls.push(route);
    if (!route.startsWith('/api/logs')) return {};
    count++;
    if (count === 1) { await first.ready; return { entries: Array.from({ length: 200 }, (_, i) => ({ seq: i + 1, text: 'old', ts: '2026-11-05T00:00:00Z' })), oldest: 1, newest: 200 }; }
    if (hold) return new Promise(resolve => { release = resolve; });
    return { entries: [{ seq: 200 + count, text: 'new', ts: '2026-11-05T00:00:00Z' }], oldest: 1, newest: 200 + count };
  };
  const h = await mountPage(t, { client, agents: {}, workspaces: [], active: true, mobileView: mobile ? 'logs' : null });
  if (!mobile) { await click(h.root.querySelector('#D-device-tab-logs')); await flush(); }
  const box = h.root.querySelector('[aria-label="设备日志"]'), layout = logLayout(t, box);
  const following = () => all(h.root, '.device-log-filters label').find(label => label.textContent === '跟着最新的').querySelector('input');
  await first.open();
  assert.equal(box.scrollTop, layout.bottom());
  await h.tick(2000); assert.equal(typeof release, 'function');
  await read(box, { deltaY: -120, top: 500 });
  const offset = layout.offset(27);
  assert.equal(following().checked, false, 'upward reading must disable follow on both platforms');
  await act(async () => { release({ entries: [{ seq: 201, text: 'late refresh', ts: '2026-11-05T00:00:00Z' }], oldest: 1, newest: 201 }); hold = false; }); await flush();
  assert.match(box.textContent, /late refresh/);
  await h.tick(2000); assert.equal(layout.offset(27), offset); assert.equal(count, 3);
  await read(box, { deltaY: 120, top: layout.bottom() });
  await h.tick(2000); assert.equal(following().checked, true); assert.equal(box.scrollTop, layout.bottom()); assert.equal(count, 4);
  await read(box, { deltaY: -5, top: layout.bottom() - 5 });
  assert.equal(following().checked, true, 'within the shared bottom threshold stays in follow mode');
  await click(following()); await flush(); const paused = box.scrollTop;
  await h.tick(2000); assert.equal(box.scrollTop, paused); assert.equal(count, 5);
  await click(following()); await flush(); assert.equal(box.scrollTop, layout.bottom()); assert.equal(count, 5);
});
