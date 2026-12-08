import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDeviceClient } from '../src/deviceClient.js';
import { callerNames, count, createUsageReader, hitRate, money, providerName, usageRange, usageTotal, usageUpgrade } from '../src/deviceUsage.js';
import { act, all, button, click, failOnConsoleErrors, idle, listenerLedger, load, mount, replaceGlobal, settled } from './dom-harness.mjs';

failOnConsoleErrors();
const at = new Date(2026, 9, 15, 12).getTime();
const group = (key = 'a', extra = {}) => ({ key, calls: 2, input: 100, cacheWrite: 50, cacheRead: 150, output: 20, reasoning: 7, listPriceUsd: 0.5, withoutListPrice: 0, providers: ['openai-codex'], ...extra });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function fixture() {
  const calls = [], timers = new Map(); let serial = 0, revision = 0;
  const client = { revision: () => revision, api: async route => {
    calls.push(route); const url = new URL(route, 'http://fixture');
    if (url.pathname.endsWith('/rows')) return { rows: [], nextCursor: null };
    return { groups: url.searchParams.get('billing') === 'unknown' ? [group('unknown', { calls: 3 })] : [group()] };
  } };
  const reader = createUsageReader(client, { now: () => at, schedule: (fn, ms) => { const id = ++serial; timers.set(id, { fn, ms }); return id; }, cancel: id => timers.delete(id) });
  return { client, reader, calls, timers, open: (extra = {}) => reader.setView({ active: true, supported: true, revision, ...extra }), change: () => ++revision, async tick() { const items = [...timers.values()]; timers.clear(); for (const item of items) item.fn(); await idle(); } };
}
// happy-dom ships an IntersectionObserver that never reports.
async function mountUsage(t, Component, initial, { observer } = {}) {
  replaceGlobal(t, 'IntersectionObserver', observer);
  const frames = [], box = {};
  let props = initial, recording = false;
  const element = () => React.createElement(React.Profiler, { id: 'usage', onRender: () => { if (recording) frames.push(box.node.innerHTML); } }, React.createElement('div', { ref: node => { if (node) box.node = node; } }, React.createElement(Component, props)));
  const view = await mount(element());
  t.after(view.unmount);
  const update = async next => { props = { ...props, ...next }; await view.rerender(element()); };
  return {
    root: view.container, html: () => view.container.innerHTML, unmount: view.unmount, update,
    async settle(next) { if (next) await update(next); for (let i = 0; i < 3; i++) await settled(); return view.container.innerHTML; },
    mark() { frames.length = 0; recording = true; },
    frames: () => frames.slice(),
  };
}
async function ui(t, extra = {}, options = {}) {
  const f = fixture();
  if (options.api) f.client.api = options.api(f.client.api);
  const h = await mountUsage(t, load('DeviceUsage.jsx'), { client: f.client, connected: true, health: { capabilities: ['usage'] }, revision: 0, visible: true, detail: false, agents: { a: { displayName: '小甲' } }, onDetail() {}, ...extra }, options);
  t.after(f.reader.dispose); return { ...f, ...h };
}
const choose = (h, label) => click(button(h.root, label));

test('money uses the fixed RMB conversion and never turns missing price into zero', () => {
  assert.equal(money(1), '¥7.20'); assert.equal(money(0), '¥0.00'); assert.equal(money(null), '—'); assert.equal(money(undefined), '—');
  const total = usageTotal([group(), group('unpriced', { listPriceUsd: null, withoutListPrice: 2 })]);
  assert.equal(total.listPriceUsd, 0.5); assert.equal(total.withoutListPrice, 2); assert.equal(money(total.listPriceUsd), '¥3.60');
  assert.equal(hitRate(total), '50.0%'); assert.equal(hitRate({}), '—'); assert.equal(hitRate({ input: 10, cacheWrite: 10, cacheRead: 80 }), '80.0%');
  assert.equal(usageTotal([]).calls, 0); assert.equal(count(1000), '1,000');
});
for (const [id, name] of [['claude', 'Claude'], ['openai-codex', 'Codex（旧登录）'], ['openai', 'OpenAI'], ['kimi-coding', 'Kimi'], ['another-provider', 'another-provider']]) test(`provider ${id} uses the shared login label`, () => assert.equal(providerName(id), name));
for (const [id, name] of [['dm', '私聊'], ['dm:telegram', 'TG 私聊'], ['group', '群'], ['group:bridge', '群'], ['order:wake', '工单'], ['order:nudge', '工单'], ['meeting', '会议'], ['heartbeat', '心跳'], ['heartbeat:bridge', '心跳'], ['wake:bridge', '拍醒'], ['wash', '洗脸'], ['self-wake', '自己醒来'], ['watch', '盯梢'], ['compaction', '压缩'], [null, undefined]]) test(`caller ${id} has its exact label`, () => assert.equal(callerNames[id], name));
test('today starts at local midnight, while week is seven rolling days', () => {
  const now = new Date(2026, 9, 15, 14, 31, 27).getTime();
  assert.deepEqual(usageRange('today', now), { from: new Date(2026, 9, 15).toISOString(), to: new Date(now).toISOString() });
  assert.equal(Date.parse(usageRange('week', now).from), now - 7 * 86400000);
});
test('probe precedes any billing summary; tab, grouping and time selections issue their own scoped requests', async t => {
  const f = fixture(); t.after(f.reader.dispose); f.open(); await idle();
  assert.equal(f.calls[0], '/api/usage/rows?limit=1');
  let query = new URL(f.calls[1], 'http://fixture').searchParams;
  assert.equal(query.get('billing'), 'subscription'); assert.equal(query.get('by'), 'agent'); assert.equal(query.get('from'), usageRange('today', at).from);
  assert.equal(f.reader.snapshot().data.unknown, 3);
  for (const view of [{ by: 'model' }, { period: 'week' }, { by: 'agent', billing: 'metered' }]) { const before = f.calls.length; f.open(view); await idle(); assert.equal(f.calls.length, before + 2); }
  query = new URL(f.calls.at(-2), 'http://fixture').searchParams;
  assert.equal(query.get('billing'), 'metered'); assert.equal(query.get('by'), 'agent'); assert.equal(query.get('from'), usageRange('week', at).from);
});
for (const status of [404, 500]) test(`real client HTML ${status}: only 404 marks legacy, never a permissive billing summary`, async t => {
  const calls = [], source = { devices: () => [{ id: 'A', state: 'ready' }], subscribe: () => () => {}, localBridge: () => undefined, connection: async () => ({ baseUrl: 'http://127.0.0.1:42001', token: 'fixture' }) };
  const client = createDeviceClient(source, 'A', async url => { calls.push(url); return url.includes('/rows') ? new Response('<html>Cannot GET</html>', { status }) : Response.json({ groups: [group('all-billing', { calls: 99 })] }); });
  const reader = createUsageReader(client); t.after(() => { reader.dispose(); client.dispose(); });
  reader.setView({ active: true, supported: true, revision: 0 }); await idle();
  assert.equal(calls.length, 1); assert.ok(calls[0].endsWith('/api/usage/rows?limit=1'));
  assert.equal(reader.snapshot().gate, status === 404 ? 'legacy' : null); assert.equal(reader.snapshot().data, null);
  assert.equal(reader.snapshot().error, status === 404 ? '' : '这一次没读出来');
  const h = await mountUsage(t, load('DeviceUsage.jsx'), { client, connected: true, health: { capabilities: ['usage'] }, revision: 0, visible: true, detail: false });
  const output = await h.settle(); assert.match(output, status === 404 ? /这台的后台还不会记/ : /这一次没读出来/); assert.doesNotMatch(output, /<table|SyntaxError|HTTP/);
});
for (const state of ['offline', 'connecting']) test(`${state}: usage says reconnect and makes no calls`, async t => {
  const h = await ui(t, { connected: false }); const output = await h.settle();
  assert.match(output, /连上以后这里接着显示/); assert.equal(h.calls.length, 0);
});
test('ready without capability paints the upgrade card without a request', async t => {
  const h = await ui(t, { health: { capabilities: [] } }); assert.ok((await h.settle()).includes(usageUpgrade)); assert.equal(h.calls.length, 0);
});
test('empty tables keep a zero total and API says no key calls; zero unknown has no warning', async t => {
  const h = await ui(t, {}, { api: () => async route => route.includes('/rows') ? { rows: [], nextCursor: null } : { groups: [] } });
  let output = await h.settle(); assert.match(output, /<table.*合计.*¥0.00/s); assert.doesNotMatch(output, /另有/);
  await choose(h, 'API'); output = await h.settle(); assert.match(output, /这段时间没有填 key 的调用/); assert.match(output, /平均命中率/);
});
test('table uses agent/provider labels, unknown count and missing-price dash; model grouping has no login column', async t => {
  const h = await ui(t, {}, { api: api => async route => {
    const result = await api(route); if (!route.includes('/rows') && !route.includes('billing=unknown')) result.groups.push(group('unpriced', { providers: ['claude'], listPriceUsd: null, withoutListPrice: 2 })); return result;
  } });
  let output = await h.settle();
  assert.match(output, /小甲/); assert.match(output, /class="usage-login">登录<\/th>/); assert.match(output, /Codex.*订阅/); assert.match(output, /另有 3 次/); assert.match(output, /有 2 次没有单价/); assert.match(output, /<td>—<\/td>/); assert.match(output, /¥3.60/);
  await choose(h, '按型号'); output = await h.settle();
  assert.doesNotMatch(output, /登录<\/th>/); assert.match(output, /scope="col">型号/); assert.equal(new URL(h.calls.at(-2), 'http://fixture').searchParams.get('by'), 'model');
});
test('failed refresh preserves previous numbers, schedules the next minute and then recovers', async t => {
  const f = fixture(); t.after(f.reader.dispose); f.open(); await idle(); const previous = f.reader.snapshot().data, api = f.client.api;
  f.client.api = async () => { throw new Error('network failure'); }; await f.tick();
  assert.equal(f.reader.snapshot().data, previous); assert.equal(f.reader.snapshot().error, '这一次没读出来'); assert.equal([...f.timers.values()][0].ms, 60000);
  f.client.api = api; await f.tick(); assert.equal(f.reader.snapshot().error, ''); assert.notEqual(f.reader.snapshot().data, previous);
});
test('hidden view stops polling, aborts in-flight work and never applies its late result', async t => {
  const f = fixture(); t.after(f.reader.dispose); f.open(); await idle(); const previous = f.reader.snapshot().data, held = deferred(); let signal;
  f.client.api = async (route, options) => { signal = options.signal; return held.promise; };
  const reading = f.reader.read(); f.reader.setView({ active: false }); assert.equal(signal.aborted, true); assert.equal(f.timers.size, 0);
  held.resolve({ groups: [group('late')] }); await reading; assert.equal(f.reader.snapshot().data, previous); assert.equal(f.timers.size, 0);
});
test('late old filter and reconnect reads cannot replace the selected data or clear its flight', async t => {
  const f = fixture(); t.after(f.reader.dispose); f.open(); await idle(); const held = deferred(), api = f.client.api;
  f.client.api = route => route.includes('billing=subscription') ? held.promise : api(route);
  const reading = f.reader.read(); f.open({ billing: 'metered' }); await idle(); const current = f.reader.snapshot().data;
  held.resolve({ groups: [group('stale')] }); await reading; assert.equal(f.reader.snapshot().data, current); assert.equal(f.reader.snapshot().loading, false);
  const before = f.calls.length; f.change(); f.open({ revision: 1 }); await idle(); assert.equal(f.calls[before], '/api/usage/rows?limit=1');
});
test('detail pagination uses nextCursor (not ts), retains the same time window and finishes once', async t => {
  const f = fixture(); t.after(f.reader.dispose); const api = f.client.api;
  f.client.api = async route => {
    if (!route.includes('/rows?') || route === '/api/usage/rows?limit=1') return api(route);
    f.calls.push(route); const p = new URL(route, 'http://fixture').searchParams;
    return { rows: [{ ts: '2026-10-15T01:00:00.000Z', agent: 'a', model: p.get('cursor') ? 'older' : 'newer' }], nextCursor: p.get('cursor') ? null : 17 };
  };
  f.open({ detail: true, billing: 'metered' }); await idle(); assert.equal(f.reader.snapshot().data.nextCursor, 17);
  await f.reader.more(); const data = f.reader.snapshot().data, p = new URL(f.calls.at(-1), 'http://fixture').searchParams;
  assert.equal(p.get('cursor'), '17'); assert.equal(p.get('from'), data.range.from); assert.equal(p.get('to'), data.range.to); assert.equal(p.get('billing'), 'metered');
  assert.deepEqual(data.rows.map(row => row.model), ['newer', 'older']); assert.equal(data.nextCursor, null);
  const before = f.calls.length; await f.reader.more(); assert.equal(f.calls.length, before);
  await f.tick(); assert.equal(f.reader.snapshot().data.rows.length, 2, 'minute refresh retains the number of already opened pages');
});
test('A and B readers never share usage even when their agent IDs match', async t => {
  const a = fixture(), b = fixture(); t.after(() => { a.reader.dispose(); b.reader.dispose(); }); b.client.api = async route => route.includes('/rows') ? { rows: [], nextCursor: null } : { groups: [group('b-only')] };
  a.open(); b.open(); await idle(); assert.equal(a.reader.snapshot().data.groups[0].key, 'a'); assert.equal(b.reader.snapshot().data.groups[0].key, 'b-only');
});
test('details render every caller, missing caller without a badge, tokens, escaped text and end marker', () => {
  const Details = load('UsageDetails.jsx');
  const html = element => renderToStaticMarkup(element);
  const rows = [...Object.keys(callerNames), null].map(caller => ({ ...group(), caller, agent: 'a', model: '<script>fixture</script>', ts: new Date(at).toISOString() }));
  const output = html(React.createElement(Details, { data: { rows, total: usageTotal([group()]), nextCursor: null }, agents: {}, enabled: false }));
  assert.equal((output.match(/class="usage-caller"/g) || []).length, 14); assert.match(output, /到头了/); assert.match(output, /命中 50.0%/); assert.match(output, /¥3.60/); assert.match(output, /&lt;script&gt;/); assert.doesNotMatch(output, /<script>/);
  for (const [error, label] of [[false, '更早的调用'], [true, '再读一次']]) {
    const paged = html(React.createElement(Details, { data: { rows: [], total: {}, nextCursor: 17 }, agents: {}, enabled: false, error, onMore() {} }));
    assert.match(paged, /data-ui-control="button"/);
    assert.match(paged, /data-variant="ghost"/);
    assert.match(paged, /data-size="compact"/);
    assert.ok(paged.includes(label));
  }
});
async function devicePage(t) {
  const f = fixture(), listeners = new Set(); let device = { id: 'A', kind: 'ssh', state: 'ready' }, balances = { providers: [] };
  const usage = f.client.api;
  Object.assign(f.client, {
    deviceId: 'A', device: () => device, health: async () => ({ capabilities: ['usage', 'logs'] }), subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    bridge: { backendTail: async () => ({}) },
    api: async (route, options) => {
      if (route.startsWith('/api/usage/balances')) { f.calls.push(route); return balances; }
      if (route.startsWith('/api/usage')) return usage(route, options);
      f.calls.push(route);
      if (route.startsWith('/api/logs?')) return { entries: [], oldest: 0, newest: 0 };
      if (route === '/api/login/providers') return { providers: [] };
      if (route === '/api/device/resources') return { disk: null, memory: null };
      throw Error(`unexpected route ${route}`);
    },
  });
  const h = await mountUsage(t, load('DevicePage.jsx'), { client: f.client, agents: {}, workspaces: [], active: true, visible: true });
  t.after(f.reader.dispose);
  return { ...f, ...h, balances(answer) { balances = answer; }, async device(state) { device = { ...device, state }; await act(async () => listeners.forEach(fn => fn())); await h.settle(); } };
}
const shown = root => all(root, '[role="tabpanel"]').filter(panel => !panel.hidden).map(panel => panel.id);
const usageReads = h => h.calls.filter(route => route.startsWith('/api/usage?')).length;

test('DevicePage recovery hides the entire usage block; usage details stay inside the usage tab without pausing the logs tab, and terminal visibility reaches the reader', async t => {
  const h = await devicePage(t);
  await h.settle(); await click(h.root.querySelector('#A-device-tab-usage')); await h.settle();
  assert.deepEqual(shown(h.root), ['A-device-panel-usage']);
  const usage = h.root.querySelector('#A-device-panel-usage');
  assert.ok(button(usage, '订阅') && usage.querySelector('table'), 'the usage capability reaches the usage block');
  await click(button(usage, 'API')); await h.settle(); await click(button(usage, '详情 ›')); await h.settle();
  assert.ok(usage.querySelector('[aria-label="API 调用详情"]'), 'usage details open');
  assert.deepEqual(shown(h.root), ['A-device-panel-usage']);
  await click(h.root.querySelector('#A-device-tab-logs')); await h.settle();
  assert.deepEqual(shown(h.root), ['A-device-panel-logs']);
  assert.ok(h.root.querySelector('#A-device-panel-logs [role="log"]'), 'the logs tab keeps reading while usage details are open');
  await click(h.root.querySelector('#A-device-tab-usage')); await h.settle();
  assert.ok(usage.querySelector('[aria-label="API 调用详情"]'), 'details survive switching tabs');
  const before = usageReads(h);
  await h.settle({ visible: false }); assert.equal(usageReads(h), before, 'hidden page reads no usage');
  await h.settle({ visible: true }); assert.ok(usageReads(h) > before, 'showing the page again rereads usage');
  h.balances({ providers: [{ providerId: 'ds', status: 'found', capturedAt: at, metrics: [{ id: 'cny-total', label: 'Total balance', value: '128.60', unit: 'currency', currency: 'CNY' }] }] });
  await click(button(usage, '‹ 花了多少')); await h.settle();
  assert.deepEqual(shown(h.root), ['A-device-panel-usage']); assert.ok(usage.querySelector('[aria-label="花了多少"]'));
  assert.match(usage.textContent, /128\.60/);
  await h.settle({ visible: false }); h.balances({ providers: [] }); await h.settle({ visible: true });
  assert.doesNotMatch(usage.textContent, /128\.60/, 'hiding the page drops the retained balance');
  await h.device('backend_down');
  assert.ok(!h.root.querySelector('.device-usage, [role="tablist"]'), 'recovery hides the usage block and the tabs');
});

test('a new connection revision hides old numbers even before effects probe its version', async t => {
  const h = await ui(t); assert.match(await h.settle(), /<table/);
  const held = deferred(); h.client.api = () => held.promise;
  h.mark(); await h.update({ revision: 1 });
  assert.ok(h.frames().length > 0); for (const frame of h.frames()) assert.doesNotMatch(frame, /<table/);
  h.mark(); await h.update({ health: { capabilities: [] } });
  assert.ok(h.frames().length > 0); for (const frame of h.frames()) assert.doesNotMatch(frame, /<table/);
  held.resolve({ rows: [], nextCursor: null }); await h.settle();
});

test('first week shows the labelled today table until parameters resolve, then cached days switch on the next render', async t => {
  const h = await ui(t), week = deferred(), laterToday = deferred(), api = h.client.api;
  await h.settle();
  h.client.api = route => !route.startsWith('/api/usage?') || route.includes('billing=unknown') ? api(route)
    : Date.parse(new URL(route, 'http://fixture').searchParams.get('from')) < Date.now() - 86400000 ? week.promise : laterToday.promise;
  h.mark(); await choose(h, '这一周');
  const pending = [...h.frames(), await h.settle()];
  assert.ok(pending.length > 1);
  for (const output of pending) {
    assert.match(output, /下方仍显示「今天 · 订阅 · 按小机」/);
    assert.match(output, /正在读用量… 这一周 · 订阅 · 按小机/);
    assert.match(output, /<table.*小甲/s);
  }
  week.resolve({ groups: [group('week-only', { calls: 79 })] });
  let output = await h.settle();
  assert.match(output, /<table.*week-only/s);
  assert.doesNotMatch(output, /下方仍显示|正在读用量/);
  await choose(h, '今天'); output = h.html();
  assert.match(output, /<table.*小甲/s);
  assert.match(output, /正在读用量… 今天/);
  assert.doesNotMatch(output, /下方仍显示|week-only/);
  laterToday.resolve({ groups: [group('today-refreshed')] });
  assert.match(await h.settle(), /<table.*today-refreshed/s);
});

test('today → week → today ignores out-of-order replies without erasing the active read or caching stale data', async t => {
  const f = fixture(); t.after(f.reader.dispose); f.open(); await idle();
  const held = [], api = f.client.api;
  f.client.api = (route, options) => {
    if (route.includes('billing=unknown')) return api(route, options);
    const pending = { ...deferred(), signal: options.signal }; held.push(pending); return pending.promise;
  };
  const original = f.reader.snapshot().data;
  const first = f.reader.read(); f.open({ period: 'week' }); f.open({ period: 'today' });
  assert.equal(held.length, 3);
  assert.ok(held[0].signal.aborted && held[1].signal.aborted && !held[2].signal.aborted);
  assert.equal(f.reader.snapshot().data, original);
  held[1].resolve({ groups: [group('stale-week')] }); await idle();
  assert.equal(f.reader.snapshot().loading, true);
  assert.equal(f.reader.snapshot().data, original);
  held[2].resolve({ groups: [group('latest-today')] }); await idle();
  held[0].resolve({ groups: [group('stale-today')] }); await first;
  assert.equal(f.reader.snapshot().data.groups[0].key, 'latest-today');
  assert.equal(f.reader.snapshot().loading, false);
  f.open({ period: 'week' });
  const state = f.reader.snapshot();
  assert.equal(state.data.groups[0].key, 'latest-today');
  assert.notEqual(state.dataSelection, state.selection);
  assert.equal(state.readingSelection, state.selection);
});

test('failed selection never labels cached subscription numbers as API and its tabs still permit going back', async t => {
  const h = await ui(t); await h.settle(); const api = h.client.api;
  h.client.api = route => route.includes('billing=metered') ? Promise.reject(new Error('fixture')) : api(route);
  await choose(h, 'API'); let output = await h.settle(); assert.match(output, /下方仍显示「今天 · 订阅 · 按小机」.*API · 按小机：这一次没读出来/s); assert.match(output, /<table.*按量付的话约/s); assert.ok(button(h.root, '订阅'));
  await choose(h, '订阅'); output = await h.settle(); assert.match(output, /<table/);
});

test('visibility observers and document hiding control reads, and all observers are removed', async t => {
  const observers = [];
  class Observer { constructor(fn) { this.fn = fn; observers.push(this); } observe() {} disconnect() { this.closed = true; } }
  let visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  t.after(() => { delete document.visibilityState; });
  const listeners = await listenerLedger(t);
  const h = await ui(t, {}, { observer: Observer }); await h.settle(); assert.equal(h.calls.length, 0);
  assert.deepEqual(listeners(), ['visibilitychange:false']);
  await act(async () => observers[0].fn([{ isIntersecting: true }])); await h.settle(); assert.equal(h.calls.length, 3);
  visibility = 'hidden'; await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await h.settle(); const before = h.calls.length;
  await h.settle({ visible: false }); assert.equal(h.calls.length, before);
  await h.unmount(); assert.deepEqual(listeners(), []);
  assert.ok(observers.every(value => value.closed));
});

test('API balance lifecycle is separate from period changes and every minute usage refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await ui(t);
  const api = h.client.api, balances = () => h.calls.filter(route => route.startsWith('/api/usage/balances'));
  h.client.api = async route => { if (!route.startsWith('/api/usage/balances')) return api(route); h.calls.push(route); return { providers: [{ providerId: 'ds', status: 'found', capturedAt: at, metrics: [{ id: 'cny-total', label: 'Total balance', value: '128.60', unit: 'currency', currency: 'CNY' }] }] }; };
  await h.settle(); assert.equal(balances().length, 0);
  await choose(h, 'API'); await h.settle(); assert.equal(balances().length, 1);
  await choose(h, '这一周'); await h.settle(); assert.equal(balances().length, 1);
  const reads = usageReads(h); await act(async () => t.mock.timers.tick(60000)); await h.settle();
  assert.ok(usageReads(h) > reads, 'the minute tick refreshed usage'); assert.equal(balances().length, 1, 'minute tick must never query balances');
  await choose(h, '再查一次'); await h.settle();
  assert.equal(balances().at(-1), '/api/usage/balances?fresh=1'); assert.equal(balances().length, 2);
  await choose(h, '订阅'); await h.settle(); await choose(h, 'API'); await h.settle();
  assert.equal(balances().length, 3); assert.equal(balances().at(-1), '/api/usage/balances');
  await h.settle({ visible: false }); await h.settle({ visible: true }); assert.equal(balances().length, 4);
});

test('slow balances never delay usage; losing the visible device clears retained balance numbers', async t => {
  const h = await ui(t), pending = deferred(), api = h.client.api; let answer = pending.promise;
  h.client.api = route => route.startsWith('/api/usage/balances') ? answer : api(route);
  await h.settle(); await choose(h, 'API'); let output = await h.settle();
  assert.match(output, /正在读取这台设备的余额/); assert.match(output, /<table/);
  pending.resolve({ providers: [{ providerId: 'ds', status: 'found', capturedAt: at, metrics: [{ id: 'cny-total', label: 'Total balance', value: '128.60', unit: 'currency', currency: 'CNY' }] }] });
  assert.match(await h.settle(), /128.60/);
  await h.settle({ visible: false }); answer = Promise.resolve({ providers: [] }); output = await h.settle({ visible: true });
  assert.doesNotMatch(output, /128.60/); assert.match(output, /这次读不到余额/);
});

test('balance block intersection, not the whole usage table, gates entry reads', async t => {
  const observers = [];
  class Observer { constructor(fn) { this.fn = fn; observers.push(this); } observe() {} disconnect() {} }
  const h = await ui(t, {}, { observer: Observer }); await h.settle(); await act(async () => observers[0].fn([{ isIntersecting: true }]));
  await h.settle(); await choose(h, 'API'); await h.settle();
  assert.equal(h.calls.filter(route => route.startsWith('/api/usage/balances')).length, 0);
  await act(async () => observers.at(-1).fn([{ isIntersecting: true }])); await h.settle();
  assert.equal(h.calls.filter(route => route.startsWith('/api/usage/balances')).length, 1);
});

test('subscription agent/model rows and total reuse weighted hitRate; API table has no rate column', async t => {
  const h = await ui(t, {}, { api: () => async route => route.includes('/rows') ? { rows: [], nextCursor: null } : route.startsWith('/api/usage/balances') ? { providers: [] } : { groups: route.includes('billing=unknown') ? [] : [group('a', { input: 10000, cacheWrite: 10000, cacheRead: 80000 }), group('b', { input: 120000, cacheWrite: 0, cacheRead: 80000 }), group('empty', { input: 0, cacheRead: 0, cacheWrite: 0 })] } });
  await h.settle();
  for (const by of ['按小机', '按型号']) {
    await choose(h, by); const output = await h.settle();
    assert.match(output, /平均命中率<\/th>/); assert.match(output, /80.0%/); assert.match(output, /40.0%/);
    assert.match(output, /<tfoot>.*53.3%.*<\/tfoot>/); assert.doesNotMatch(output, /60.0%/);
    assert.match(output, /class="usage-hit-rate">—<\/td>/); assert.match(output, /不是订阅账号在所有地方的实时缓存率/);
  }
  await choose(h, 'API'); await h.settle();
  assert.doesNotMatch(h.root.querySelector('table').outerHTML, /平均命中率|usage-hit-rate/);
});
