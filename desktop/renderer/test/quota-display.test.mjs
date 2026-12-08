import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import vm from 'node:vm';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { clockSample } from '../src/deviceClock.js';
import { quotaDate } from '../src/quotaDate.js';
import { controlChildren, controlReact } from './control-fixture.mjs';
import { randomUUID } from 'node:crypto';
import { button, click, dispatch, failOnConsoleErrors, listenerLedger, load, mount } from './dom-harness.mjs';
import { themeEnvironment } from './theme-environment.mjs';

failOnConsoleErrors();
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(controlChildren(tree)).flatMap(nodes)];
const window = { minutes: 300, usedPercent: 17, resetsAt: '2030-01-02T08:00:00Z' };
const quota = (extra = {}) => ({ provider: 'codex', billing: 'subscription', windows: [window], observedAt: '2030-01-02T03:00:00Z', now: '2030-01-02T03:12:00Z', ...extra });
const usageCode = buildSync({ entryPoints: [fileURLToPath(new URL('../src/Usage.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text;
const module = { exports: {} }; vm.runInNewContext(usageCode, { module, exports: module.exports, require });
const Usage = module.exports.default;
const html = value => renderToStaticMarkup(React.createElement(Usage, { quota: value }));

test('quota footer uses backend clock for minute/hour/day age, clamps clock skew, distinguishes metered and absent', () => {
  for (const [minutes, expected] of [[0, null], [12, '12 分钟前'], [180, '3 小时前'], [2880, '2 天前'], [-30, null]]) {
    const sample = quota({ now: new Date(Date.parse(quota().observedAt) + minutes * 60000).toISOString() });
    const markup = html({ ...sample, clock: clockSample({ now: sample.now }, Date.now()) });
    assert.match(markup, /17%/);
    if (expected) assert.ok(markup.includes(expected)); else assert.doesNotMatch(markup, /分钟前|小时前|天前|分钟[^<]*前|小时[^<]*前/);
  }
  const fable = html(quota({ windows: [{ minutes: 10080, usedPercent: 40, model: 'fable' }] }));
  assert.match(fable, /Fable/); assert.doesNotMatch(fable, /7 天/, 'a window that names its model is called by the model, not by its length');
  assert.match(html(quota({ billing: 'metered' })), /按量计费/);
  assert.doesNotMatch(html(quota({ billing: 'metered' })), /额度：|17%/);
  assert.match(html(quota({ windows: [], observedAt: null })), /额度：—/);
  assert.match(html(undefined), /额度：—/);
  assert.match(html({ windows: [window] }), /17%/);
  assert.doesNotMatch(html({ windows: [window] }), /分钟前|分钟[^<]*前/);
});

test('terminal board status bar uses the usage footer words for context, quota windows, age and metered billing', () => {
  const code = buildSync({ entryPoints: [fileURLToPath(new URL('../src/BoardStatus.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'] }).outputFiles[0].text;
  const board = { exports: {} }; vm.runInNewContext(code, { module: board, exports: board.exports, require });
  const right = value => renderToStaticMarkup(React.createElement(board.exports.default, { agent: { model: 'm', effort: 'high' }, context: { tokens: 120000, window: 1000000 }, quota: value })).match(/<span>([^<]*)<\/span><\/footer>$/)[1];
  const aged = (minutes, extra) => { const sample = quota({ now: new Date(Date.parse(quota().observedAt) + minutes * 60000).toISOString(), ...extra }); return { ...sample, clock: clockSample({ now: sample.now }, Date.now()) }; };
  const windows = [window, { minutes: 10080, usedPercent: 41.2 }, { minutes: 10080, usedPercent: 8, model: 'fable' }, { minutes: 0, usedPercent: 3 }];
  assert.equal(right(aged(12, { windows })), 'Context: 120k/1M · 5h: 17% used · 7d: 41.2% used · Fable: 8% used · Window: 3% used · 12 分钟前');
  for (const [minutes, expected] of [[0, ''], [180, ' · 3 小时前'], [2880, ' · 2 天前']]) assert.equal(right(aged(minutes)), `Context: 120k/1M · 5h: 17% used${expected}`);
  assert.equal(right(aged(12, { billing: 'metered', windows: [] })), 'Context: 120k/1M · 计费：按量计费');
  const footer = html(aged(12)); for (const words of ['5 小时', '17%', '12 分钟前']) assert.ok(footer.includes(words), words);
  assert.ok(html(quota({ billing: 'metered' })).includes('计费：按量计费'));
});

function appHarness(initial, consume) {
  let statuses = initial, cursor = 0, effects = [], serial = 0, subscriber;
  const slots = [], streams = new Map(), intervals = new Map();
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; },
    useEffect(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || deps.some((value, index) => value !== prior.deps[index])) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  }; hooks.useLayoutEffect = hooks.useEffect;
  const entry = fileURLToPath(new URL('../src/main.jsx', import.meta.url));
  const code = buildSync({ stdin: { contents: fs.readFileSync(entry, 'utf8').replace("createRoot(document.getElementById('root')).render(<DeviceHost Component={App} />);", 'export default App;'), resolveDir: fileURLToPath(new URL('../src/', import.meta.url)), loader: 'jsx' }, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom', 'react-dom/client', './sse.js'], loader: { '.css': 'empty', '.md': 'text' } }).outputFiles[0].text;
  const client = { deviceId: 'fixture', device: () => ({ id: 'fixture', state: 'ready', kind: 'ssh', capabilities: ['agent-live-feed', 'login'] }), revision: () => 0,
    key: (...parts) => parts.join(':'), subscribe: fn => { subscriber = fn; return () => {}; }, readWindowAvatar: async () => null,
    connection: async () => ({ baseUrl: 'http://127.0.0.1:41000', token: 'fixture' }),
    async api(route, options) {
      if (route === '/api/quota/codex/reset-credit') return consume(route, options);
      if (route === '/api/side-windows') return { sides: [], workspaces: [] };
      if (route === '/api/agents/status' || route === '/api/agents/status?scope=active') return statuses;
      if (route === '/api/home-group') return { enabled: false };
      if (route === '/api/workspaces') return { workspaces: [{ id: 'desk', displayName: 'Example Desk', windows: Object.keys(initial) }] };
      if (route.startsWith('/api/orders?')) return [];
      if (route === '/api/login/providers') return { providers: [{ id: 'claude', loggedIn: true, accounts: [
        { id: 'account-x', name: 'Max 5x', loggedIn: true }, { id: 'account-y', name: 'Ultra', loggedIn: true }] },
      { id: 'openai-codex', loggedIn: true, models: [] }] };
      if (route === '/api/browser/owner') return { available: false };
      if (route.includes('/history')) return { messages: [] };
      if (route.includes('/meeting-requests')) return { requests: [] };
      if (route.endsWith('/todo')) return { items: [] };
      if (route.endsWith('/background-tasks')) return { sessionId: null, updatedAt: null, tasks: [] };
      if (route.endsWith('/sessions')) return { sessions: [] };
      if (route.endsWith('/seat')) { const id = route.split('/')[3]; return { runner: 'pi', modelProvider: id === 'metered' ? 'example-api' : 'openai-codex', capabilities: { modelSelection: true, modelRequired: true }, pi: { provider: id === 'metered' ? 'example-api' : 'openai-codex' }, displayName: id, workspace: 'desk' }; }
      throw Error(route);
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, { ...themeEnvironment, module, exports: module.exports, URL, Blob, AbortController, crypto: { randomUUID }, setTimeout, clearTimeout,
    setInterval: fn => { const id = ++serial; intervals.set(id, fn); return id; }, clearInterval: id => intervals.delete(id),
    window: { innerWidth: 1400, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    require: name => name === 'react' ? controlReact(hooks) : name === './sse.js' ? { subscribeSSE(options) {
      const key = typeof options.route === 'function' ? options.route() : options.route, record = { ...options, route: key };
      streams.set(key, record);
      if (key === '/api/agents/events') queueMicrotask(() => { record.onState('connected'); record.onEvent({ type: 'hello', server: 'fixture', seq: 0, reset: true }); });
      else queueMicrotask(() => record.onState('connected'));
      return { close() { streams.delete(key); } };
    } } : require(name),
  });
  const render = () => { cursor = 0; effects = []; const tree = module.exports.default({ client }); effects.forEach(fn => fn()); return tree; };
  const usage = () => nodes(render()).find(node => node.type?.name === 'Usage');
  let feedSeq = 0;
  return { render, streams, usage, setStatus(value) { statuses = value; }, poll() { for (const fn of intervals.values()) fn(); },
    event(id, value) { feedSeq += 1; [...streams].find(([key]) => key.startsWith('/api/agents/events'))?.[1].onEvent({ ...value, windowId: id, seq: feedSeq }, String(feedSeq)); },
    async choose(id) { nodes(render()).find(node => node.props.id === id && node.props.onSelect).props.onSelect(); render(); await flush(); render(); await flush(); },
    chooseGroup() { nodes(render()).find(node => node.type?.name === 'Button' && React.Children.toArray(node.props.children)[0] === 'group').props.onClick(); nodes(render()).find(node => node.type === 'button' && node.props.className?.split(' ').includes('session')).props.onClick(); render(); },
    quota() { return usage().props.quota; },
    quotas() { return usage().props.quotas; },
    close() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

test('actual App restores quota on open and switch, shares new events, ignores stale status, renders metered without its own event', async t => {
  const local = value => ({ transport: 'local', state: 'unspawned', runner: 'pi', quota: value });
  const status = { one: local(quota()), two: local(quota()), metered: local(quota({ provider: null, billing: 'metered', windows: [], observedAt: null })) };
  const h = appHarness(status); t.after(h.close); h.render(); await flush(); h.render(); await flush();
  await h.choose('two'); assert.match(html(h.quota()), /17%/); assert.match(html(h.quota()), /12 分钟前/);
  await h.choose('one');
  h.event('one', { type: 'quota', ...quota({ observedAt: '2030-01-02T03:10:00Z', windows: [{ ...window, usedPercent: 27 }] }) });
  h.poll(); await flush(); assert.match(html(h.quota()), /27%/);
  await h.choose('two'); assert.match(html(h.quota()), /27%/);
  await h.choose('metered'); assert.match(html(h.quota()), /按量计费/);
});

test('actual App with an old backend waits for its existing quota event without errors', async t => {
  const h = appHarness({ one: { transport: 'local', state: 'idle', runner: 'pi' } }); t.after(h.close);
  h.render(); await flush(); h.render(); await flush(); await h.choose('one');
  assert.match(html(h.quota()), /额度：—/);
  h.event('one', { type: 'quota', provider: 'codex', windows: [window] });
  assert.match(html(h.quota()), /17%/);
});

async function mountUsage(t, props) {
  const view = await mount(React.createElement(load('Usage.jsx'), props));
  t.after(view.unmount);
  const region = () => view.container.querySelector('.usage-details'), toggle = () => view.container.querySelector('.usage-toggle');
  return { ...view, region, toggle, update: next => view.rerender(React.createElement(load('Usage.jsx'), { ...props, ...next })) };
}

test('usage disclosure keeps context/session outside the hidden region and only shows known compaction counts', async t => {
  const h = await mountUsage(t, { context: { tokens: 12000, window: 200000, sessionBytes: 65536 }, quota: quota(), compactions: 0 });
  assert.equal(h.region().hidden, true); assert.equal(h.toggle().getAttribute('aria-expanded'), 'false');
  const summary = h.container.querySelector('.conversation-usage-summary');
  assert.ok(!h.region().contains(summary), 'context and session stay outside the disclosure');
  assert.match(summary.textContent, /Context: 12k\/200k.*Session: 64 KB/);
  assert.doesNotMatch(summary.outerHTML, / hidden(?:=|>)/);
  await click(h.toggle());
  assert.equal(h.region().hidden, false); assert.equal(h.toggle().getAttribute('aria-expanded'), 'true');
  assert.match(h.region().textContent, /17%.*压缩0 次/);
  await h.update({ compactions: 3 }); assert.match(h.region().textContent, /压缩3 次/);
  for (const value of [null, undefined, -1]) { await h.update({ compactions: value }); assert.doesNotMatch(h.region().textContent, /压缩/); }
  await h.update({ compactions: 3 }); await click(h.toggle()); assert.equal(h.region().hidden, true);
});

test('usage menu keeps inside clicks, dismisses outside clicks and cleans listeners on close and unmount', async t => {
  const phases = { pointerdown: true, focusin: true, keydown: false };
  const open = Object.entries(phases).map(([type, capture]) => `${type}:${capture}`).sort();
  const listeners = await listenerLedger(t);
  const h = await mountUsage(t, {}), outside = document.createElement('div');
  document.body.append(outside); t.after(() => outside.remove());
  const press = target => dispatch(target, new Event('pointerdown', { bubbles: true }));
  assert.equal(h.toggle().getAttribute('aria-expanded'), 'false'); assert.deepEqual(listeners(), []);
  await click(h.toggle()); assert.equal(h.toggle().getAttribute('aria-expanded'), 'true'); assert.deepEqual(listeners(), open);
  assert.doesNotMatch(h.container.innerHTML, /▸|▾/);
  await press(h.region().firstElementChild); assert.equal(h.toggle().getAttribute('aria-expanded'), 'true');
  await press(outside); assert.equal(h.toggle().getAttribute('aria-expanded'), 'false'); assert.deepEqual(listeners(), []);
  await click(h.toggle()); assert.equal(h.toggle().getAttribute('aria-expanded'), 'true');
  await click(h.toggle()); assert.equal(h.toggle().getAttribute('aria-expanded'), 'false'); assert.deepEqual(listeners(), []);
  await click(h.toggle()); assert.deepEqual(listeners(), open);
  await h.unmount(); assert.deepEqual(listeners(), []);
});

const credit = (id, expiresAt) => ({ id, expiresAt, title: null });
const credits = { availableCount: 2, cards: [credit('first', '2030-12-01T04:32:00'), credit('second', '2030-12-02T06:59:00')], observedAt: '2030-01-02T03:00:00Z' };
const creditCode = buildSync({ entryPoints: [fileURLToPath(new URL('../src/ResetCreditRow.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text;
function creditHarness(props) {
  let cursor = 0; const slots = [], hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; },
  };
  const module = { exports: {} };
  vm.runInNewContext(creditCode, { module, exports: module.exports, crypto: { randomUUID }, require: name => name === 'react' ? hooks : require(name) });
  const render = () => { cursor = 0; return module.exports.default(props()); };
  return { render, markup: () => renderToStaticMarkup(render()),
    button: label => nodes(render()).find(node => node.type?.name === 'Button' && node.props.children === label),
    dialog: () => nodes(render()).find(node => node.type?.name === 'ConfirmDialog'),
  };
}
const rowText = markup => markup.replace(/<[^>]+>/g, '');
const appCreditProps = h => { const { quota, onConsumeResetCredit, resetCreditTarget, resetCreditPending } = h.usage().props; return { credits: quota?.resetCredits, onConsume: onConsumeResetCredit, getTarget: resetCreditTarget, pending: resetCreditPending }; };
function disclosedCreditHarness(h) {
  let cursor = 0, row = null, childProps; const slots = [], hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(), useEffect() {}, useRef: initial => ({ current: initial }),
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
  };
  const module = { exports: {} }; vm.runInNewContext(usageCode, { module, exports: module.exports, require: name => name === 'react' ? hooks : require(name) });
  const render = () => { cursor = 0; const tree = module.exports.default(h.usage().props);
    const child = nodes(tree).find(node => node.type?.name === 'ResetCreditRow');
    childProps = child?.props;
    if (!child) row = null;
    else if (!row) row = creditHarness(() => { render(); return childProps; });
    return tree;
  };
  return { row() { render(); return row; }, toggle() { nodes(render()).find(node => node.props.className === 'usage-toggle').props.onClick(); render(); } };
}

test('reset dates use local day and padded 24-hour time, including tomorrow, new year and invalid values', () => {
  const today = new Date(); today.setHours(5, 4, 0, 0);
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
  const pad = value => String(value).padStart(2, '0');
  const display = resetsAt => rowText(html(quota({ windows: [{ ...window, resetsAt }] })));
  assert.match(display(today.toISOString()), /05:04 重置/);
  assert.ok(display(tomorrow.toISOString()).includes(`${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())} 05:04 重置`));
  assert.equal(quotaDate('2031-01-01T05:04:00', new Date('2030-12-31T23:59:00')), '01-01 05:04');
  assert.equal(quotaDate('2031-01-01T05:04:00', new Date('2031-01-01T23:59:00')), '05:04');
  assert.doesNotMatch(display('bad'), /重置/);
  assert.equal(quotaDate(null, today), '—');
});

test('credit row handles absent, zero, known cards, count-only, no expiry and more than three cards', async t => {
  const row = async props => { const view = await mount(React.createElement(load('ResetCreditRow.jsx'), { onConsume() {}, getTarget: card => card, ...props })); t.after(view.unmount); return view.container; };
  const h = value => row({ credits: value });
  assert.equal((await h(undefined)).innerHTML, ''); assert.equal((await h({ ...credits, availableCount: 0 })).innerHTML, '');
  assert.equal((await row({ pending: true })).innerHTML, '');
  assert.match((await h(credits)).textContent, /2 张 · 12-01 04:32 到期、12-02 06:59 到期/);
  assert.ok(button(await h(credits), '用一张'));
  const count = await h({ ...credits, cards: [] });
  assert.match(count.textContent, /2 张/);
  assert.ok(!button(count, '用一张'), 'no card listed means no use button');
  assert.match((await h({ ...credits, cards: [credit('forever', null)] })).textContent, /不过期/);
  const many = (await h({ ...credits, availableCount: 5, cards: [...credits.cards, credit('third', '2030-12-03T04:32:00'), credit('fourth', '2030-12-04T04:32:00'), credit('fifth', null)] })).textContent;
  assert.match(many, /12-03 04:32 到期.*还有 2 张/); assert.doesNotMatch(many, /12-04|不过期/);
  const current = new Date(); current.setHours(4, 32, 0, 0);
  assert.ok((await h({ ...credits, cards: [credit('today', current.toISOString())] })).textContent.includes(quotaDate(current.toISOString(), null)));
});

test('actual device API only runs after confirmation, locks in flight, merges quota and retains last result after cards run out', async t => {
  const calls = []; let resolve;
  const h = appHarness({ one: { transport: 'local', state: 'idle', quota: quota({ resetCredits: credits }) } }, (route, options) => { calls.push({ route, options }); return new Promise(done => { resolve = done; }); });
  t.after(h.close); h.render(); await flush(); h.render(); await flush(); await h.choose('one');
  const row = creditHarness(() => appCreditProps(h));
  row.button('用一张').props.onClick(); assert.equal(calls.length, 0);
  assert.match(renderToStaticMarkup(row.dialog().props.children), /12-01 04:32 到期.*马上重置 Codex.*用掉就回不来/);
  row.dialog().props.onCloseRequest(); assert.equal(row.dialog(), undefined); assert.equal(calls.length, 0);
  row.button('用一张').props.onClick(); const confirm = row.dialog().props.onConfirm;
  const pending = confirm(); confirm(); assert.equal(calls.length, 1);
  assert.equal(row.button('用一张').props.busy, true); assert.match(row.markup(), /disabled=""/);
  assert.equal(calls[0].route, '/api/quota/codex/reset-credit'); assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(Object.keys(calls[0].options.body).sort(), ['creditId', 'idempotencyKey']);
  assert.equal(calls[0].options.body.creditId, 'first');
  assert.match(calls[0].options.body.idempotencyKey, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  resolve({ outcome: 'reset', quota: quota({ observedAt: '2030-01-02T04:00:00Z', resetCredits: { ...credits, availableCount: 0, cards: [] }, windows: [{ ...window, usedPercent: 0 }] }) });
  await pending;
  assert.match(row.markup(), /0 张.*重置了/); assert.match(html(h.quota()), /0%/);
  assert.equal(row.button('用一张'), undefined);
  assert.equal(creditHarness(() => ({ credits: h.quota().resetCredits })).render(), null);
});

test('four outcomes and request errors have truthful text; ambiguous failures retry the same card and key', async t => {
  const cases = [
    ['reset', '重置了'], ['nothingToReset', '现在不需要重置，卡没扣'], ['noCredit', '没有卡了'], ['alreadyRedeemed', '这次已经用过了'],
    ['reset_in_progress', '已经在用了，等一下', 409, false], ['codex_not_installed', '本机没找到 codex 命令行', 503, false],
    ['codex_rejected', 'codex 没让用（多半是没登录）', 502, false], ['codex_timeout', '没等到回话，卡可能已经用掉了，过一会儿看张数', 504, true],
    ['codex_response_invalid', '出错了，可以重试', 502, true], ['network', '出错了，可以重试', 0, true],
    ['unknown', '出错了，可以重试', 500, true], ['malformed', '出错了，可以重试', 200, true],
    [undefined, '出错了，可以重试', 400, true], ['codex_rejected', '出错了，可以重试', 400, true],
    ['codex_timeout', '出错了，可以重试', 400, true], ['codex_rejected', '出错了，可以重试', 500, true],
  ];
  const calls = []; let scenario;
  const h = appHarness({ one: { transport: 'local', state: 'idle', quota: quota({ resetCredits: credits }) } }, (route, options) => {
    calls.push(JSON.parse(JSON.stringify(options.body)));
    const [code, , status] = scenario;
    if (code === 'malformed') return { outcome: 'somethingElse', quota: null };
    if (status !== undefined) throw Object.assign(new Error('fixture'), { code, status });
    return { outcome: code, quota: null };
  });
  t.after(h.close); h.render(); await flush(); h.render(); await flush(); await h.choose('one');
  for (const entry of cases) {
    const [code, text, , retry] = entry;
    scenario = entry;
    const row = creditHarness(() => appCreditProps(h));
    row.button('用一张').props.onClick(); await row.dialog().props.onConfirm();
    assert.ok(row.markup().includes(text), code); assert.equal(Boolean(row.button('重试')), Boolean(retry), code);
    const first = calls.at(-1);
    if (retry) {
      scenario = ['reset']; await row.button('重试').props.onClick();
      assert.deepEqual(calls.at(-1), first, 'retry keeps both identity fields'); assert.match(row.markup(), /重置了/);
      assert.equal(row.button('重试'), undefined);
    }
    scenario = ['nothingToReset']; row.button('用一张').props.onClick(); await row.dialog().props.onConfirm();
    assert.notEqual(calls.at(-1).idempotencyKey, first.idempotencyKey, 'completed or rejected operation releases the key');
    assert.equal(h.quota().resetCredits.availableCount, 2, 'null quota keeps current count');
  }
});

test('speed snapshot is available on window switch, events replace it and unknown stays a dash', async t => {
  const h = appHarness({ one: { transport: 'local', state: 'idle', speed: { tokensPerSecond: 37.44, steps: 20 } }, two: { transport: 'local', state: 'idle', speed: null }, old: { transport: 'local', state: 'idle' } });
  t.after(h.close); h.render(); await flush(); h.render(); await flush(); await h.choose('one');
  const speedText = () => renderToStaticMarkup(React.createElement(Usage, h.usage().props));
  assert.match(speedText(), /37.4 tok\/s（最近 20 步）/);
  h.event('one', { type: 'speed', tokensPerSecond: 42, steps: 3 });
  assert.match(speedText(), /42.0 tok\/s（最近 3 步）/);
  let resolve;
  h.setStatus(new Promise(done => { resolve = done; })); h.poll(); await flush();
  assert.deepEqual(nodes(h.render()).filter(node => node.props.id && node.props.onSelect).map(node => node.props.id), ['one', 'two', 'old']);
  h.event('one', { type: 'speed', tokensPerSecond: 50, steps: 4 });
  const fresh = { one: { transport: 'local', state: 'idle', speed: { tokensPerSecond: 50, steps: 4 } }, two: { transport: 'local', state: 'idle', speed: null }, old: { transport: 'local', state: 'idle' } };
  h.setStatus(fresh); resolve({ ...fresh, one: { ...fresh.one, speed: { tokensPerSecond: 1, steps: 1 } } }); await flush();
  assert.match(speedText(), /50.0 tok\/s（最近 4 步）/);
  await h.choose('two'); assert.match(rowText(speedText()), /速度—/);
  await h.choose('old'); assert.match(rowText(speedText()), /速度—/);
  h.chooseGroup(); assert.equal(h.usage().props.speed, null); assert.equal(h.usage().props.quota, null); assert.equal(h.usage().props.onConsumeResetCredit, null);
  assert.match(rowText(speedText()), /额度：—速度—/);
});

for (const leave of ['collapse', 'switch']) test(`unresolved credit identity survives ${leave} while result text clears`, async t => {
  const calls = []; let fail = true;
  const status = { transport: 'local', state: 'idle', quota: quota({ resetCredits: credits }) };
  const h = appHarness({ one: status, two: status }, (route, options) => {
    calls.push(JSON.parse(JSON.stringify(options.body)));
    if (fail) throw Object.assign(new Error('timeout'), { code: 'codex_timeout', status: 504 });
    return { outcome: 'alreadyRedeemed', quota: null };
  });
  t.after(h.close); h.render(); await flush(); h.render(); await flush(); await h.choose('one');
  let disclosure = disclosedCreditHarness(h); disclosure.toggle();
  let row = disclosure.row(); row.button('用一张').props.onClick(); await row.dialog().props.onConfirm();
  assert.match(row.markup(), /卡可能已经用掉了/);
  const currentQuota = quota({ resetCredits: { ...credits, availableCount: 1, cards: [credits.cards[1]], observedAt: '2030-01-02T04:00:00Z' } });
  h.event('one', { type: 'quota', ...currentQuota });
  h.setStatus({ one: { ...status, quota: currentQuota }, two: { ...status, quota: currentQuota } });
  if (leave === 'collapse') { disclosure.toggle(); assert.equal(disclosure.row(), null); disclosure.toggle(); }
  else { await h.choose('two'); await h.choose('one'); disclosure = disclosedCreditHarness(h); disclosure.toggle(); }
  row = disclosure.row(); assert.doesNotMatch(row.markup(), /卡可能已经用掉了/);
  row.button('用一张').props.onClick();
  assert.match(renderToStaticMarkup(row.dialog().props.children), /12-01 04:32 到期/);
  assert.doesNotMatch(renderToStaticMarkup(row.dialog().props.children), /12-02/);
  fail = false; await row.dialog().props.onConfirm();
  assert.deepEqual(calls[1], calls[0]); assert.equal(calls[1].creditId, 'first');
  row.button('用一张').props.onClick(); assert.match(renderToStaticMarkup(row.dialog().props.children), /12-02 06:59 到期/);
  await row.dialog().props.onConfirm(); assert.notEqual(calls[2].idempotencyKey, calls[0].idempotencyKey); assert.equal(calls[2].creditId, 'second');
});

test('credit request stays locked across row unmounts and independent devices do not share attempts', async t => {
  const calls = []; let resolve;
  const status = { one: { transport: 'local', state: 'idle', quota: quota({ resetCredits: credits }) } };
  const h = appHarness(status, (route, options) => { calls.push(options.body); return new Promise(done => { resolve = done; }); });
  const otherCalls = [], other = appHarness(status, (route, options) => { otherCalls.push(options.body); return { outcome: 'reset', quota: null }; });
  t.after(h.close); t.after(other.close);
  for (const app of [h, other]) { app.render(); await flush(); app.render(); await flush(); await app.choose('one'); }
  const disclosure = disclosedCreditHarness(h); disclosure.toggle(); let row = disclosure.row();
  row.button('用一张').props.onClick(); const pending = row.dialog().props.onConfirm();
  disclosure.toggle(); disclosure.toggle(); row = disclosure.row(); assert.equal(row.button('用一张').props.busy, true);
  const duplicate = h.usage().props.onConsumeResetCredit(credits.cards[1]); assert.equal(calls.length, 1);
  await other.usage().props.onConsumeResetCredit(credits.cards[0]); assert.notEqual(otherCalls[0].idempotencyKey, calls[0].idempotencyKey);
  resolve({ outcome: 'reset', quota: null }); await Promise.all([pending, duplicate]);
  assert.equal(row.button('用一张').props.busy, false);
});

for (const entry of ['status', 'event', 'post']) for (const scenario of ['same window old cards', 'new window old cards', 'old window new cards', 'new window absent cards', 'new window empty cards']) {
  test(`quota clocks stay independent through ${entry}: ${scenario}`, async t => {
    const at = hour => `2030-01-02T0${hour}:00:00Z`;
    const currentCards = { availableCount: 1, cards: [credits.cards[1]], observedAt: at(4) };
    const emptyCards = { availableCount: 0, cards: [], observedAt: at(5) };
    const newerWindow = scenario.startsWith('new window'), newerCards = scenario.endsWith('new cards') || scenario.endsWith('empty cards');
    const incoming = quota({ observedAt: at(newerWindow ? 5 : scenario.startsWith('old window') ? 2 : 3), windows: [{ ...window, usedPercent: scenario.startsWith('same window') ? 17 : 9 }],
      ...(scenario.endsWith('absent cards') ? {} : { resetCredits: newerCards ? emptyCards : credits }) });
    const initial = { one: { transport: 'local', state: 'idle', quota: quota({ resetCredits: credits }) } };
    const h = appHarness(initial, () => ({ outcome: 'reset', quota: incoming })); t.after(h.close);
    h.render(); await flush(); h.render(); await flush(); await h.choose('one');
    let release;
    h.setStatus(new Promise(resolve => { release = resolve; }));
    if (entry === 'status') { h.poll(); await flush(); }
    h.event('one', { type: 'quota', ...quota({ resetCredits: currentCards }) });
    assert.equal(h.quota().resetCredits.availableCount, 1);
    h.setStatus(new Promise(() => {}));
    if (entry === 'status') { release({ one: { ...initial.one, quota: incoming } }); await flush(); }
    else if (entry === 'event') h.event('one', { type: 'quota', ...incoming });
    else await h.usage().props.onConsumeResetCredit(credits.cards[1]);
    const result = h.quota(), expectedCards = newerCards ? emptyCards : currentCards;
    assert.equal(result.resetCredits.availableCount, expectedCards.availableCount);
    assert.deepEqual(Array.from(result.resetCredits.cards, card => card.id), expectedCards.cards.map(card => card.id));
    assert.equal(result.resetCredits.observedAt, expectedCards.observedAt);
    assert.equal(result.observedAt, at(newerWindow ? 5 : 3));
    assert.equal(result.windows[0].usedPercent, newerWindow ? 9 : 17);
  });
}

test('actual App passes room compactions and a distinct usage key for each window', async t => {
  const h = appHarness({ one: { transport: 'local', state: 'idle', runner: 'pi', compactions: 0 }, two: { transport: 'local', state: 'idle', runner: 'pi' } }); t.after(h.close);
  h.render(); await flush(); h.render(); await flush(); await h.choose('one');
  assert.equal(h.usage().props.compactions, 0); const key = h.usage().key;
  h.event('one', { type: 'compaction', phase: 'end', count: 3, ok: true });
  assert.equal(h.usage().props.compactions, 3);
  await h.choose('two'); assert.notEqual(h.usage().key, key); assert.equal(h.usage().props.compactions == null, true);
});

const groupQuota = (account, percent, observedAt = '2030-01-02T03:00:00Z') => quota({
  provider: 'claude', ...(account ? { account } : {}), observedAt,
  windows: [{ minutes: 10080, usedPercent: percent, resetsAt: '2030-01-09T08:00:00Z' }] });

test('two Claude accounts share new events without overwriting each other and each window keeps its own numbers', async t => {
  const local = value => ({ transport: 'local', state: 'idle', runner: 'claude', quota: value });
  const status = { plain: local(groupQuota(null, 96)), named: local(groupQuota('account-x', 3)) };
  const h = appHarness(status); t.after(h.close);
  h.render(); await flush(); h.render(); await flush();
  await h.choose('plain');
  assert.match(html(h.quota()), /96%/);
  const stamped = (account, percent, at) => ({ type: 'quota', ...groupQuota(account, percent, at) });
  h.event('named', stamped('account-x', 5, '2030-01-02T03:10:00Z'));
  h.event('plain', stamped(null, 97, '2030-01-02T03:20:00Z'));
  assert.deepEqual(Object.keys(h.quotas()).sort(), ['claude', 'claude/account-x']);
  assert.equal(h.quotas().claude.windows[0].usedPercent, 97);
  assert.equal(h.quotas()['claude/account-x'].windows[0].usedPercent, 5);
  assert.match(html(h.quota()), /97%/);
  await h.choose('named');
  assert.match(html(h.quota()), /5%/);
  assert.doesNotMatch(html(h.quota()), /97%/);
});

test('the Claude footer shows one group per account, its own first, named from the login list or the directory', async t => {
  const local = value => ({ transport: 'local', state: 'idle', runner: 'claude', quota: value });
  const status = { plain: local(groupQuota(null, 96)), named: local(groupQuota('account-y', 3)) };
  const h = appHarness(status); t.after(h.close);
  h.render(); await flush(); h.render(); await flush();
  h.event('named', { type: 'quota', ...groupQuota('account-y', 3, '2030-01-02T03:10:00Z') });
  h.event('plain', { type: 'quota', ...groupQuota(null, 96, '2030-01-02T03:11:00Z') });
  await h.choose('plain');
  const popup = () => rowText(renderToStaticMarkup(React.createElement(Usage, h.usage().props)));
  const own = popup();
  assert.match(own, /默认号.*96%.*Ultra.*3%/, 'its own account comes first, then the other one by its login name');
  assert.match(own, /默认号这个窗口在用/, 'the account this window is on says so once, beside its name');
  await h.choose('named');
  assert.match(popup(), /Ultra.*3%.*默认号.*96%/, 'the same two groups ordered by the account this window is on');
  const unnamed = rowText(renderToStaticMarkup(React.createElement(Usage, { ...h.usage().props, providers: [] })));
  assert.match(unnamed, /account-y/, 'with no login list the directory name stands in');
});

test('other providers and an old backend without accounts keep one plain block', () => {
  const codex = quota();
  const usage = props => rowText(renderToStaticMarkup(React.createElement(Usage, props)));
  const mixed = usage({ quota: codex, quotas: { 'claude/account-x': groupQuota('account-x', 3) }, providers: [] });
  assert.match(mixed, /17%/);
  assert.doesNotMatch(mixed, /默认号|account-x/);
  const old = usage({ quota: groupQuota(null, 96), quotas: { claude: groupQuota(null, 96) }, providers: [] });
  assert.match(old, /96%/);
  assert.doesNotMatch(old, /默认号/, 'an account-less backend looks exactly as it did before');
  const only = usage({ quota: groupQuota('account-x', 3), quotas: {}, providers: [] });
  assert.match(only, /account-x.*3%/);
});
