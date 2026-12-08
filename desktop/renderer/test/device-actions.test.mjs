import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { applyAgentEvent } from '../src/messages.js';

failOnConsoleErrors();
const Agents = load('DeviceAgents.jsx'), InspectorConsole = load('InspectorConsole.jsx');
const idle = { state: 'idle', activity: null, turn: null, process: null, processAlive: true };
const running = phase => ({ ...idle, state: phase === 'waiting_approval' ? 'waiting_approval' : 'busy', activity: { phase, attempt: 4 }, turn: { startedAt: '2026-10-14T00:00:00Z' } });
const gone = reason => ({ ...idle, state: 'stopped', processAlive: false, process: { reason } });
async function row(t, agent, extra = {}) {
  const view = await mount(React.createElement(Agents, { agents: { a: agent }, workspaces: [], detailed: true, now: 0, canRestart: true, onAction() {}, ...extra }));
  t.after(() => view.unmount());
  return view.container;
}
const labels = root => all(root, 'button').map(node => node.textContent);
for (const [name, agent, expected, extra] of [
  ['idle alive', idle, ['重启']],
  ...['waking_up', 'waiting_model', 'thinking', 'tool', 'retrying', 'waiting_approval'].map(phase => [`running ${phase}`, running(phase), ['停下这一轮', '重启']]),
  ...['never-started', 'idle-shutdown', 'stopped', 'error'].map(reason => [`gone ${reason}`, gone(reason), ['现在叫起来']]),
  ...['requested-restart', 'config-change'].map(reason => [`restarting ${reason}`, gone(reason), []]),
  ['one-shot idle', gone('one-shot'), []],
  ['one-shot running', { ...running('thinking'), processAlive: false, process: { reason: 'one-shot' } }, ['停下这一轮']],
  ['old backend running', running('thinking'), ['停下这一轮'], { canRestart: false }],
  ['old backend idle', idle, [], { canRestart: false }],
  ['missing details', { state: 'busy', processAlive: true }, []],
  ['unknown process reason', gone('future'), []],
  ['no inferred liveness', { ...idle, processAlive: undefined }, []],
  ['login required', { ...running('thinking'), login: { needed: true, since: '2026-10-23T10:00:00Z' } }, []],
]) test(`action matrix: ${name}`, async t => assert.deepEqual(labels(await row(t, agent, extra)), expected));
test('runner name does not determine persistent process; no confirmation dialog', async t => {
  assert.deepEqual(labels(await row(t, { ...idle, runner: 'exec' })), ['重启']);
  const actions = [], root = await row(t, idle, { onAction: (...args) => actions.push(args) });
  await click(button(root, '重启'));
  assert.deepEqual(actions, [['a', 'restart']], 'the row hands restart straight to its caller');
  assert.equal(document.querySelector('dialog'), null); assert.doesNotMatch(root.innerHTML, /dialog|确认/);
});
for (const room of [{ wash: { phase: 'start' } }, { sessionPending: true }]) test(`session lock disables only management actions: ${JSON.stringify(room)}`, async t => {
  for (const agent of [running('thinking'), gone('stopped')]) {
    const root = await row(t, agent, { rooms: { a: room } }), shown = all(root, 'button');
    assert.ok(shown.length);
    for (const node of shown) assert.equal(node.disabled, node.textContent !== '停下这一轮', node.textContent);
    assert.match(root.textContent, /正在洗脸 \/ 换会话，完了再点/);
  }
});
test('pending request disables all buttons for that row, not another row', async t => {
  const root = await row(t, running('thinking'), { agents: { a: running('thinking'), b: idle }, pending: new Set(['a']) });
  const shown = id => { const nodes = all(root.querySelector(`tr[data-agent="${id}"]`), 'button'); assert.ok(nodes.length, id); return nodes; };
  assert.ok(shown('a').every(node => node.disabled)); assert.ok(shown('b').every(node => !node.disabled));
});

const actionLabels = { abort: '停下这一轮', restart: '重启进程（会打断这一轮）', wake: '现在叫起来' };
const consoleTests = new WeakMap();
// Each test gets one timer ledger (mock timers wrapped so live ones can be counted) and unmounts its consoles before the timers go back.
function consoleTest(t) {
  if (consoleTests.has(t)) return consoleTests.get(t);
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const mocked = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  const live = new Set(), views = new Set();
  Object.assign(globalThis, {
    setTimeout(fn, ms, ...args) { const id = mocked.setTimeout((...values) => { live.delete(id); fn(...values); }, ms, ...args); live.add(id); return id; },
    clearTimeout(id) { live.delete(id); mocked.clearTimeout(id); },
    setInterval(fn, ms, ...args) { const id = mocked.setInterval(fn, ms, ...args); live.add(id); return id; },
    clearInterval(id) { live.delete(id); mocked.clearInterval(id); },
  });
  const entry = { live, views };
  t.after(async () => {
    for (const view of views) await view.unmount();
    Object.assign(globalThis, mocked); mock.timers.reset();
  });
  consoleTests.set(t, entry);
  return entry;
}
function consoleHarness(t, response = { ok: true }, capabilities = ['agent-status-detail', 'agent-restart-wake']) {
  const { live, views } = consoleTest(t);
  let device = { state: 'ready' }, revision = 0, view;
  const listeners = new Set(), calls = [], notices = [], aborts = [], sessions = [];
  const client = { deviceId: 'D', device: () => device, revision: () => revision, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, health: async () => ({ capabilities }), api: async (route, options) => { calls.push({ route, options }); if (response instanceof Error) throw response; return typeof response === 'function' ? response() : response; } };
  let props = { client, agents: { a: idle }, rooms: {}, workspaces: [], connected: true, setNotice: value => notices.push(value), abort: async id => { aborts.push(id); }, onChangeSession: (...args) => sessions.push(args), onOpenWindow() {}, onSaveSettings() {} };
  const element = () => React.createElement(InspectorConsole, props);
  const show = async () => { view = await mount(element()); views.add(view); await settled(); };
  const card = (id = 'a') => view.container.querySelector(`.console-agent[data-agent=${JSON.stringify(id)}]`);
  const actionButton = (action, id = 'a') => card(id)?.querySelector(`button[aria-label="${actionLabels[action]}"]`) ?? null;
  return { client, calls, notices, aborts, sessions, card, actionButton,
    root: () => view.container,
    dialog: () => document.querySelector('dialog.ui-confirm-dialog'),
    timers: () => live.size,
    pending(id) {
      const shown = Object.keys(actionLabels).map(action => actionButton(action, id)).filter(Boolean);
      assert.ok(shown.length, `${id} shows its action buttons`);
      return shown.every(node => node.disabled);
    },
    async start(next) { props = { ...props, ...next }; await show(); },
    async unfold() { for (const node of all(view.container, 'button.console-group-folded')) await click(node); await settled(); },
    async render(next) { props = { ...props, ...next }; await view.rerender(element()); await settled(); },
    async confirm() { await click(button(this.dialog(), '确认')); await settled(); },
    async action(action, id = 'a') { await click(actionButton(action, id)); await settled(); if (action === 'restart') await this.confirm(); },
    async remount() { await view.unmount(); views.delete(view); await show(); },
    async change(state, sameFrame) { device = { state }; revision++; await act(async () => { listeners.forEach(fn => fn()); sameFrame?.(); }); await settled(); },
    async report(next) { capabilities = next; await act(async () => { mock.timers.tick(5000); }); await settled(); },
  };
}
for (const [name, action, response, expected] of [
  ['restart interrupts', 'restart', { ok: true, interrupted: true }, '已重启，正在跑的那一轮被打断了'],
  ['restart idle', 'restart', { ok: true, interrupted: false }, '已重启'],
  ['wake', 'wake', { ok: true }, '正在叫它起来'],
  ['already running', 'wake', { ok: false, reason: 'already-running' }, '它的进程本来就在'],
  ['already starting', 'wake', { ok: false, reason: 'already-starting' }, '它正在起来'],
  ['restarting', 'wake', { ok: false, reason: 'restarting' }, '它正在重启，起来了就好'],
  ['409', 'restart', Object.assign(new Error('HTTP 409'), { status: 409 }), '这只小机每一轮现起进程，没有能重启的'],
  ['network error', 'restart', new Error('连接失败'), '连接失败'],
  ['other refusal', 'restart', { ok: false, reason: 'future-reason' }, 'future-reason'],
]) test(`action reply: ${name}`, async t => {
  const h = consoleHarness(t, response); await h.start({ agents: { a: action === 'wake' ? gone('stopped') : idle } }); await h.unfold();
  const timers = h.timers(); await h.action(action);
  assert.deepEqual(h.notices, [expected]); assert.equal(h.calls[0].route, `/api/agent/a/${action}`); assert.equal(h.calls[0].options.method, 'POST');
  assert.equal(h.timers(), timers); assert.equal(h.pending('a'), false);
});
test('restart and new session both wait for the shared confirm; cancel sends nothing, confirm sends once', async t => {
  const h = consoleHarness(t, { ok: true }); await h.start({ agents: { a: { ...idle, compactKind: 'work' } } });
  const open = { restart: () => click(h.actionButton('restart')), session: () => click(button(h.card(), '新建')) };
  for (const opener of Object.values(open)) {
    await opener(); await settled(); assert.ok(h.dialog());
    await click(button(h.dialog(), '取消')); await settled(); assert.equal(h.dialog(), null);
  }
  assert.equal(h.calls.length, 0); assert.deepEqual(h.sessions, []);
  await open.restart(); await settled(); assert.equal(h.dialog().querySelector('#agent-confirm-title').textContent, '重启 a？'); await h.confirm();
  assert.deepEqual(h.calls.map(call => call.route), ['/api/agent/a/restart']); assert.equal(h.dialog(), null);
  await open.session(); await settled(); assert.equal(h.dialog().querySelector('#agent-confirm-title').textContent, '开新会话？'); await h.confirm();
  assert.deepEqual(h.sessions, [['a', undefined, { ifUnheld: true }]]); assert.equal(h.calls.length, 1);
});
test('new session confirmed on the held wording does not ask the backend to refuse a held window', async t => {
  const h = consoleHarness(t, { ok: true }); await h.start({ agents: { a: { ...idle, compactKind: 'work', humanReviewHold: { reason: 'session_rejected' } } } });
  await click(button(h.card(), '新建')); await settled(); assert.ok(h.dialog().textContent.includes('这个窗口被判停着')); await h.confirm();
  assert.deepEqual(h.sessions, [['a', undefined, {}]]);
});
test('console groups cards in the shared status order and folds Ready to start to names until opened', async t => {
  const h = consoleHarness(t);
  await h.start({ agents: { s: gone('stopped'), i: idle, w: running('thinking'), q: running('waiting_approval'), e: { ...idle, login: { needed: true } } } });
  const groups = () => all(h.root(), 'section.console-group'), cards = group => all(group, '.console-agent').map(node => node.dataset.agent);
  assert.deepEqual(groups().map(group => `${group.getAttribute('aria-label')}:${cards(group).join() || group.querySelector('.console-group-folded span').textContent}`), ['Error:e', 'Needs approval:q', 'Working:w', 'Idle:i', 'Ready to start:s']);
  const ready = () => groups().at(-1);
  assert.deepEqual(cards(ready()), []); assert.ok(ready().textContent.endsWith('s展开 ›'), ready().textContent);
  await click(ready().querySelector('button.console-group-folded')); await settled();
  assert.deepEqual(cards(ready()), ['s']); assert.match(ready().textContent, /收起/);
  assert.doesNotMatch(groups()[2].textContent, /收起|展开/);
});
const retrying = attempt => ({ ...running('retrying'), activity: { phase: 'retrying', attempt } });
async function statusDots(t, agent) {
  const h = consoleHarness(t); await h.start({ agents: { a: agent } });
  const mobile = await row(t, agent, { mobile: true });
  return [h.card('a').querySelector('.console-agent-head .status-dot').outerHTML, mobile.querySelector('.mobile-agent-card .status-dot').outerHTML];
}
for (const [title, agent, label, before] of [
  ['a model failure is spoken as the model error reason on the console card and the mobile device card, never as a dropped connection', { ...idle, modelFailure: { message: '400 model not found', at: '2026-10-14T00:00:00Z' } }, 'Error · 模型报错'],
  ['a model retry stuck at three is spoken as the stuck reason on the console card and the mobile device card, never as a dropped connection', retrying(3), 'Error · 连模型卡住了', retrying(2)],
]) test(title, async t => {
  for (const html of await statusDots(t, agent)) {
    assert.match(html, new RegExp(`aria-label="${label}"`)); assert.doesNotMatch(html, /连接中断/);
  }
  if (before) for (const html of await statusDots(t, before)) assert.doesNotMatch(html, new RegExp(label), 'one attempt earlier is not stuck yet');
});
test('console card leaves the usage cell empty until the model has used context', async t => {
  const h = consoleHarness(t);
  await h.start({ agents: { s: idle, i: idle }, rooms: { s: { context: { tokens: 0, limit: 200000 } }, i: { context: { tokens: 1200, window: 200000 } } } });
  const usage = id => h.card(id).querySelector('.console-agent-state > span:not(.console-agent-detail)');
  assert.equal(usage('s'), null); assert.match(usage('i').textContent, /1\.2k\/200k/);
});
test('console withdraws a confirmation whose window is removed instead of reopening it when the id comes back', async t => {
  const h = consoleHarness(t, { ok: true }); await h.start({ agents: { a: idle, b: idle } });
  await click(h.actionButton('restart', 'a')); await settled(); assert.ok(h.dialog());
  await h.render({ agents: { b: idle } }); await h.render({ agents: { a: idle, b: idle } }); assert.equal(h.dialog(), null); assert.equal(h.calls.length, 0);
});
test('abort delegates to existing crew handler once and does not make its own request/notice', async t => {
  let resolve; const h = consoleHarness(t);
  await h.start({ agents: { a: running('thinking') }, abort: id => { h.aborts.push(id); return new Promise(done => resolve = done); } });
  const stop = h.actionButton('abort');
  await act(async () => { stop.click(); stop.click(); }); await settled();
  assert.deepEqual(h.aborts, ['a']); assert.equal(h.calls.length, 0);
  assert.ok(h.pending('a')); await act(async () => resolve()); await settled(); assert.equal(h.notices.length, 0);
});
test('double click on confirm is locked before render, other rows independent, failure releases lock', async t => {
  let reject; const h = consoleHarness(t, () => new Promise((_, fail) => reject = fail));
  await h.start({ agents: { a: idle, b: idle } }); await click(h.actionButton('restart', 'a')); await settled();
  const confirm = button(h.dialog(), '确认');
  await act(async () => { confirm.click(); confirm.click(); }); await settled();
  assert.equal(h.calls.length, 1);
  assert.ok(h.pending('a')); assert.equal(h.pending('b'), false);
  await act(async () => reject(new Error('failed'))); await settled(); assert.equal(h.pending('a'), false);
});
for (const room of [{ wash: { phase: 'start' } }, { sessionPending: true }]) test(`handler guards locked restart/wake without blocking abort: ${JSON.stringify(room)}`, async t => {
  const h = consoleHarness(t); await h.start({ agents: { a: running('thinking'), b: gone('stopped') } }); await h.unfold();
  await click(h.actionButton('restart')); await settled(); const confirm = button(h.dialog(), '确认');
  await h.render({ rooms: { a: room, b: room } });
  assert.equal(h.actionButton('restart').disabled, true); assert.equal(h.actionButton('wake', 'b').disabled, true);
  await click(confirm); await settled(); await click(h.actionButton('wake', 'b')); await settled();
  assert.equal(h.calls.length, 0, 'the confirm opened before the lock does not send');
  await h.action('abort'); assert.deepEqual(h.aborts, ['a']);
});
test('pending survives leaving and reopening page; old completion does not issue a stale notice', async t => {
  let resolve; const h = consoleHarness(t, () => new Promise(done => resolve = done)); await h.start();
  await h.action('restart'); await h.remount();
  assert.ok(h.pending('a')); await click(h.actionButton('restart')); await settled();
  assert.equal(h.dialog(), null); assert.equal(h.calls.length, 1);
  await act(async () => resolve({ ok: true })); await settled();
  assert.equal(h.pending('a'), false); assert.equal(h.notices.length, 0);
});
for (const transition of ['inactive', 'backend_down', 'removed']) test(`late response after ${transition} is not shown and a confirm left open from before cannot submit`, async t => {
  let resolve; const h = consoleHarness(t, () => new Promise(done => resolve = done)); await h.start({ agents: { a: idle, b: idle } });
  await h.action('restart');
  await click(h.actionButton('restart', 'b')); await settled(); const stale = button(h.dialog(), '确认');
  // The device state is read live, so a confirm clicked in the same frame the device drops is still turned away.
  if (transition === 'backend_down') await h.change('backend_down', () => stale.click());
  else await h.render(transition === 'inactive' ? { connected: false } : { agents: {} });
  await act(async () => resolve({ ok: true })); await settled(); await click(stale); await settled();
  assert.equal(h.dialog(), null); assert.equal(h.notices.length, 0); assert.equal(h.calls.length, 1);
});
test('ready-to-ready connection revision suppresses an older management reply', async t => {
  let resolve; const h = consoleHarness(t, () => new Promise(done => resolve = done)); await h.start();
  await h.action('restart'); await h.change('ready');
  assert.ok(h.card()); await act(async () => resolve({ ok: true })); await settled();
  assert.equal(h.notices.length, 0); assert.equal(h.calls.length, 1);
});
test('old capability cannot submit management requests, row id is URL encoded', async t => {
  const old = consoleHarness(t, { ok: true }, []); await old.start();
  assert.ok(old.card()); assert.equal(old.actionButton('restart'), null); assert.equal(old.dialog(), null); assert.equal(old.calls.length, 0);
  const h = consoleHarness(t); await h.start({ agents: { 'a/b': idle } }); await h.action('restart', 'a/b'); assert.equal(h.calls[0].route, '/api/agent/a%2Fb/restart');
  await click(h.actionButton('restart', 'a/b')); await settled(); await h.report([]);
  assert.equal(h.actionButton('restart', 'a/b'), null, 'the next health read reports the old capability'); assert.ok(h.dialog());
  await h.confirm(); assert.equal(h.calls.length, 1, 'a confirm opened before the old capability came back does not send');
});
test('rotationStatus alone does not set conversation wash lock; an auto wash event does', () => {
  const room = { messages: [], wash: null, sessionPending: false };
  const snapshot = applyAgentEvent(room, { type: 'status', rotationStatus: 'pending_confirmation', context: null });
  assert.equal(snapshot.wash, null); assert.equal(snapshot.sessionPending, false);
  const washed = applyAgentEvent(snapshot, { type: 'wash', phase: 'start', auto: true });
  assert.equal(washed.wash.phase, 'start'); assert.equal(washed.wash.auto, true);
});

const detailed = { ok: true, capabilities: ['agent-status-detail', 'agent-restart-wake'] };
// The fixture checks the device token before every reply, but /healthz is read without one (the real backend serves it open), so health is answered ahead of the fixture.
async function deviceApp(t, options, health = detailed) {
  let fixtureFetch;
  t.after(() => { if (fixtureFetch) globalThis.fetch = fixtureFetch; });
  const a = await appHarness(t, options);
  fixtureFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => new URL(url).pathname === '/healthz' ? Response.json(health) : fixtureFetch(url, init);
  return a;
}
const flush = async a => { await settled(); await a.settle(); };
test('App supplies per-window rooms, existing abort handler and shared notice area to DevicePage', async t => {
  const replies = { '/api/agent/x/restart': { ok: true, interrupted: true }, '/api/agent/x/abort': { ok: true } };
  const a = await deviceApp(t, { mobile: true, statuses: { home: { ...running('thinking'), context: { tokens: 1200, window: 200000 } } }, reply: ({ route }) => route === '/api/logs' ? Response.json({ entries: [], oldest: null, newest: null }) : replies[route] && Response.json(replies[route]) }, { ...detailed, apiVersions: ['v1'] });
  await click(button(a.root, 'Dashboard')); await flush(a);
  await act(async () => { mock.timers.tick(400); }); await flush(a);
  await click(button(a.root, '设备·状态')); await flush(a);
  const card = () => a.root.querySelector('.device-page .mobile-agent-card[data-agent="x"]');
  const control = label => card().querySelector(`button[aria-label="${label}"]`);
  const confirm = async label => { await click(button(document.querySelector('dialog'), label)); await flush(a); };
  const notice = () => a.root.querySelector('.mobile-notice span')?.textContent ?? null;
  const posts = from => a.requests.slice(from).filter(request => request.options.method === 'POST').map(request => request.route);
  assert.match(card().querySelector('.mobile-agent-context').textContent, /上下文\s*1\.2k\/200k/, 'the window room from the App reaches the card');
  let from = a.requests.length;
  await click(control(actionLabels.restart)); await flush(a); await confirm('确认');
  assert.deepEqual(posts(from), ['/api/v1/agent/x/restart']);
  assert.equal(notice(), '上一条提示：已重启，正在跑的那一轮被打断了', 'the page writes its own reply into the App notice');
  from = a.requests.length;
  await click(control(actionLabels.abort)); await flush(a); await confirm('确认停下');
  assert.deepEqual(posts(from), ['/api/v1/agent/x/abort'], 'abort goes out once, through the App crew handler');
  assert.equal(notice(), '上一条提示：Interruption requested.', 'the crew handler speaks its own reply');
});

const detail = '这台设备上没有正在运行的后台';
const devices = state => ['local', 'B'].map(id => ({ id, name: id, kind: id === 'local' ? 'local' : 'ssh', enabled: true, capabilities: ['login', 'agent-live-feed'], ...(id === 'B' ? state : { state: 'ready' }) }));
const notice = a => a.app('B').querySelector('.live-notice span')?.textContent ?? null;
test('设备状态带来的提示在状态恢复后撤掉，别处放的提示不动', async t => {
  const restarts = [], restarted = '已经让那台重启后台了，起来以后这一页会自己接上。';
  const a = await deviceApp(t, { bridge: { restartBackend: async id => { restarts.push(id); return { ok: true, value: { ok: true } }; } } });
  await a.selectDevice('B');
  await a.roster(devices({ state: 'backend_down', reason: 'no_backend', detail }));
  assert.equal(notice(a), detail);
  await a.roster(devices({ state: 'ready', detail: null }));
  assert.equal(notice(a), null);
  await click(button(a.app('B'), '重启后台')); await flush(a);
  await click(button(document.querySelector('dialog.device-restart-dialog'), '确认重启')); await flush(a);
  assert.deepEqual(restarts, ['B']); assert.equal(notice(a), restarted);
  await a.roster(devices({ state: 'connecting', detail: null }));
  await a.roster(devices({ state: 'ready', detail: null }));
  assert.equal(notice(a), restarted);
});

test('设备页另写了和设备状态同一句，状态恢复后这句照旧留着', async t => {
  const restarts = [];
  const a = await deviceApp(t, { bridge: { restartBackend: async id => { restarts.push(id); return { ok: false, error: { message: detail } }; } } });
  await a.selectDevice('B');
  await a.roster(devices({ state: 'backend_down', reason: 'no_backend', detail }));
  assert.equal(notice(a), detail);
  await click(button(a.app('B'), '重启后台')); await flush(a);
  assert.deepEqual(restarts, ['B'], 'the device page wrote the failed restart reply, the same sentence');
  await a.roster(devices({ state: 'ready', detail: null }));
  assert.equal(notice(a), detail);
});
