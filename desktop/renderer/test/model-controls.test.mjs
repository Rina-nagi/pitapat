import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const codes = new Map();
function load(file, hooks = React, environment = {}) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text);
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { module, exports: module.exports, AbortController, require: name => name === 'react' ? hooks : require(name), document: { activeElement: { focus() {} }, addEventListener() {}, removeEventListener() {} }, ...environment });
  return module.exports.default;
}
const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];
const text = node => typeof node === 'string' ? node : React.Children.toArray(node?.props?.children).map(text).join('');
function mounted(file, initial) {
  const frames = new Map(), listeners = new Map(); let frame, effects = [], props = { capabilities: { modelSelection: true, modelRequired: initial.runner === 'pi' }, provider: initial.runner === 'claude' ? 'claude' : 'provider-a', client: { revision: () => 0, api: async () => ({ models: [{ id: 'provider-model', name: 'Provider model' }] }) }, onReadKimiCu: async () => ({ installed: false }), ...initial };
  const hooks = { ...React,
    useContext: context => context._currentValue,
    useState(value) {
      const slots = frame.slots, i = frame.cursor++;
      if (!(i in slots)) {
        const state = { value: typeof value === 'function' ? value() : value };
        state.set = update => { state.value = typeof update === 'function' ? update(state.value) : update; };
        slots[i] = state;
      }
      return [slots[i].value, slots[i].set];
    },
    useRef(value) { const i = frame.cursor++; return frame.slots[i] ||= { current: value }; },
    useEffect(fn, deps) { const slots = frame.slots, i = frame.cursor++, previous = slots[i]; if (!previous || !deps || deps.some((item, at) => !Object.is(item, previous.deps[at]))) effects.push(() => { previous?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
    useCallback(fn, deps) { const slots = frame.slots, i = frame.cursor++, previous = slots[i]; if (!previous || deps.some((item, at) => !Object.is(item, previous.deps[at]))) slots[i] = { deps, value: fn }; return slots[i].value; },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const timers = new Map(); let now = 0, serial = 0;
  const document = { activeElement: { focus() {} }, addEventListener() {}, removeEventListener() {} };
  const Component = load(file, hooks, { document, setTimeout(fn, ms) { const id = ++serial; timers.set(id, { fn, at: now + ms }); return id; }, clearTimeout(id) { timers.delete(id); }, window: { mousecrew: { listLoginModels: async () => [{ id: 'provider-model', name: 'Provider model' }] }, addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) } });
  function expand(node) {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      if (!frames.has(node.type)) frames.set(node.type, { slots: [], cursor: 0 });
      frame = frames.get(node.type); frame.cursor = 0;
      return expand(node.type(node.props));
    }
    return React.cloneElement(node, undefined, React.Children.map(node.props?.children, expand));
  }
  function render(next) {
    if (next) props = { ...props, ...next }; effects = [];
    const tree = expand(React.createElement(Component, props));
    for (const node of nodes(tree)) if (node.props?.ref) node.props.ref.current ||= { ownerDocument: document, showModal() {}, close() {}, focus() {}, querySelector() { return null; } };
    for (const effect of effects) effect();
    return tree;
  }
  return { render, advance(ms) { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } }, timerCount: () => timers.size, focus: () => listeners.get('focus')?.(), close: () => { for (const { slots } of frames.values()) for (const slot of slots) slot?.cleanup?.(); }, button: label => nodes(render()).find(node => node.type === 'button' && (text(node) === label || node.props['aria-label'] === label)), switch: id => nodes(render()).find(node => node.props?.['aria-labelledby'] === id) };
}

const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
const field = h => nodes(h.render()).find(node => node.type === 'input');
for (const runner of ['claude', 'pi']) test(`${runner} composer menus save patches, protect failed input and keep busy notice`, async () => {
  let fail = true, calls = [];
  const h = mounted('ModelControls.jsx', { runner, provider: runner === 'claude' ? 'claude' : 'provider-a', model: 'original', effort: 'high', ready: true,
    onSave: async values => { calls.push(values); if (fail) throw new Error('Save failed'); return { ...values, restart: { queued: true } }; } });
  h.render(); await h.button('选择模型').props.onClick(); await flush();
  assert.equal(field(h).props.value, 'original');
  if (runner === 'pi') assert.ok(h.button('Provider model'));
  field(h).props.onChange({ target: { value: ' custom[1m] ' } });
  h.render({ model: 'background-refresh' }); assert.equal(field(h).props.value, ' custom[1m] ');
  await h.button('保存型号').props.onClick(); assert.match(text(h.render()), /Save failed/);
  assert.equal(field(h).props.value, ' custom[1m] ');
  fail = false; await h.button('保存型号').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { model: 'custom[1m]' });
  assert.match(text(h.render()), /等这一轮结束后生效/); assert.equal(field(h), undefined);
  await h.button('选择推理档位').props.onClick();
  const levels = nodes(h.render()).filter(node => node.props?.className === 'choice-option').map(text);
  assert.deepEqual(levels, runner === 'claude' ? ['默认', 'low', 'medium', 'high✓', 'xhigh', 'max'] : ['默认', 'off', 'minimal', 'low', 'medium', 'high✓', 'xhigh', 'max']);
  await h.button('默认').props.onClick(); assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { effort: '' });
  await h.button('选择模型').props.onClick(); field(h).props.onChange({ target: { value: '' } });
  assert.equal(h.button('保存型号').props.disabled, runner === 'pi'); h.close();
});

test('supplier models are grouped, reopen selects the current supplier and reads a fresh list', async t => {
  const models = JSON.parse(readFileSync(new URL('./fixtures/magpie-models.json', import.meta.url), 'utf8')).models.map(item => ({ ...item, supplierName: item.supplier === 'codex' ? null : item.supplierName }));
  const devin = models.find(item => item.supplier === 'devin'), selected = [];
  let reads = 0;
  const h = mounted('ModelControls.jsx', { runner: 'pi', model: devin.id, ready: true, onSave: async values => { selected.push(values.model); return values; },
    client: { revision: () => 0, api: async () => { reads++; return { models }; } } });
  t.after(h.close); h.render(); await h.button('选择模型').props.onClick();
  const supplier = () => nodes(h.render()).find(node => node.type === 'select');
  assert.equal(supplier().props.value, 'devin');
  assert.ok(h.button(devin.name + '✓')); assert.equal(h.button(models[0].name), undefined);
  const names = nodes(supplier()).filter(node => node.type === 'option').map(text);
  assert.ok(names.includes('自动路由')); assert.ok(names.includes('codex')); assert.equal(names.includes('routing group'), false);
  supplier().props.onChange({ target: { value: 'codearts' } });
  assert.ok(h.button(models[0].name)); assert.equal(h.button(devin.name + '✓'), undefined);
  await h.button(models[0].name).props.onClick(); assert.deepEqual(selected, [models[0].id]);
  await h.button('选择模型').props.onClick(); assert.equal(supplier().props.value, 'devin'); assert.equal(reads, 2);
});

test('a supplier with more than ten models gets a search box over name and id that clears on supplier change; ten or fewer get none', async t => {
  const models = JSON.parse(readFileSync(new URL('./fixtures/magpie-models.json', import.meta.url), 'utf8')).models;
  const h = mounted('ModelControls.jsx', { runner: 'pi', model: 'auto/kimi-k3', ready: true, onSave: async values => values, client: { revision: () => 0, api: async () => ({ models }) } });
  t.after(h.close); h.render(); await h.button('选择模型').props.onClick();
  const search = () => nodes(h.render()).find(node => node.type === 'input' && node.props.type === 'search');
  const choices = () => nodes(h.render()).filter(node => node.type === 'button' && node.props.className?.split(' ').includes('choice-option')).map(text);
  assert.equal(choices().length, models.filter(item => item.supplier === 'auto').length);
  search().props.onChange({ target: { value: ' KIMI ' } }); assert.deepEqual(choices(), ['Kimi K3✓', 'Kimi K3.1 Pro']);
  search().props.onChange({ target: { value: 'auto/grok' } }); assert.deepEqual(choices(), ['Grok 4.7']);
  const enter = { key: 'Enter', prevented: 0, stopped: 0, preventDefault() { this.prevented++; }, stopPropagation() { this.stopped++; } };
  search().props.onKeyDown(enter); assert.deepEqual([enter.prevented, enter.stopped], [1, 1]);
  search().props.onChange({ target: { value: 'no-such-model' } }); assert.deepEqual(choices(), []); assert.match(text(h.render()), /没有匹配的型号/);
  nodes(h.render()).find(node => node.type === 'select').props.onChange({ target: { value: 'codex' } });
  assert.equal(search(), undefined); assert.equal(choices().length, models.filter(item => item.supplier === 'codex').length);
  nodes(h.render()).find(node => node.type === 'select').props.onChange({ target: { value: 'auto' } });
  assert.equal(search().props.value, ''); assert.equal(choices().length, models.filter(item => item.supplier === 'auto').length);
});

for (const file of ['ModelControls.jsx', 'WindowSettings.jsx']) test(`phone supplier models stay flat through ${file}`, async t => {
  const models = JSON.parse(readFileSync(new URL('./fixtures/magpie-models.json', import.meta.url), 'utf8')).models;
  const selected = [], devin = models.find(item => item.supplier === 'devin');
  let reads = 0;
  const h = mounted(file, { mobile: true, name: 'Example', runner: 'pi', transport: 'local', windowId: 'example', provider: 'local-magpie', model: models[0].id, ready: true, onClose() {},
    onSave: async values => { selected.push(values.model); return values; }, client: { device: () => ({ kind: 'local' }), revision: () => 0, api: async () => { reads++; return { models }; } } });
  t.after(h.close); h.render(); await h.button('选择模型').props.onClick();
  assert.equal(nodes(h.render()).find(node => node.type === 'select'), undefined, 'phone model list must not show a supplier selector');
  assert.equal(nodes(h.render()).filter(node => node.type === 'button' && node.props.className?.split(' ').includes('choice-option')).length, models.length);
  assert.ok(h.button(models[0].name + '✓')); assert.ok(h.button(devin.name));
  await h.button(devin.name).props.onClick(); assert.deepEqual(selected, [devin.id]);
  await h.button('选择模型').props.onClick(); assert.equal(reads, 2);
});

test('model writes are exclusive, Enter does not send a chat and late saves cannot affect another window', async () => {
  let resolve, count = 0, states = [], selected = false, prevented = false, stopped = false;
  const h = mounted('ModelControls.jsx', { runner: 'claude', model: '', ready: true, onSaving: value => states.push(value),
    onSave: () => { count++; return new Promise(done => resolve = done); } });
  h.render(); await h.button('选择模型').props.onClick();
  field(h).props.onKeyDown({ metaKey: true, key: 'a', preventDefault() { prevented = true; }, currentTarget: { select() { selected = true; } } });
  assert.ok(selected && prevented);
  field(h).props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {}, stopPropagation() { stopped = true; } });
  const button = h.button('保存型号'); await button.props.onClick(); assert.equal(count, 1); assert.ok(stopped);
  assert.equal(h.button('选择推理档位').props.disabled, true);
  h.close(); resolve({ restart: { queued: false } }); await flush(); assert.deepEqual(states, [true]);
});

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'} model list ignores older requests and connection revisions`, async () => {
  let revision = 0; const requests = [], client = { revision: () => revision, api: route => new Promise(resolve => requests.push({ route, resolve })) };
  const h = mounted('ModelControls.jsx', { mobile, runner: 'pi', provider: 'provider/a', model: 'original', ready: true, client }); h.render();
  const first = h.button('选择模型').props.onClick(); await h.button('选择模型').props.onClick();
  const second = h.button('选择模型').props.onClick();
  assert.equal(requests[0].route, '/api/login/models?provider=provider%2Fa');
  requests[1].resolve({ models: [{ id: 'newest-model' }] }); await second;
  requests[0].resolve({ models: [{ id: 'stale-model' }] }); await first;
  assert.ok(h.button('newest-model')); assert.equal(h.button('stale-model'), undefined);
  await h.button('选择模型').props.onClick(); const third = h.button('选择模型').props.onClick(); revision++;
  requests[2].resolve({ models: [{ id: 'other-connection' }] }); await third;
  assert.equal(h.button('other-connection'), undefined); h.close();
});

test('mobile save ignores a late receipt from the replaced connection and preserves the input', async () => {
  let revision = 0, finish;
  const h = mounted('ModelControls.jsx', { mobile: true, runner: 'claude', model: 'original', ready: true, client: { revision: () => revision, api: async () => ({ models: [] }) }, onSave: () => new Promise(resolve => { finish = resolve; }) });
  h.render(); await h.button('选择模型').props.onClick(); field(h).props.onChange({ target: { value: 'new-model' } });
  const saving = h.button('保存型号').props.onClick(); revision++; finish({ model: 'new-model' }); await saving;
  assert.equal(field(h).props.value, 'new-model'); assert.doesNotMatch(text(h.render()), /已保存/); h.close();
});

test('mobile effort requires its own receipt and a failed save keeps the authoritative value', async () => {
  const h = mounted('ModelControls.jsx', { mobile: true, runner: 'pi', model: 'original', effort: 'low', ready: true, onSave: async () => ({ model: 'original' }) });
  h.render(); await h.button('选择推理档位').props.onClick(); await h.button('high').props.onClick();
  assert.equal(text(h.button('选择推理档位')), 'low'); assert.match(text(h.render()), /没有收到档位回执/); assert.doesNotMatch(text(h.render()), /已保存/); h.close();
});

test('desktop model controls keep their default DOM when mobile is explicitly false', () => {
  const Component = load('ModelControls.jsx'), props = { runner: 'pi', capabilities: { modelSelection: true, modelRequired: true }, model: 'example', effort: 'high', ready: true };
  assert.equal(renderToStaticMarkup(React.createElement(Component, props)), renderToStaticMarkup(React.createElement(Component, { ...props, mobile: false })));
});

test('group and unsupported runners have no editable selectors; unloaded identity disables saves', () => {
  for (const runner of [undefined, 'exec']) assert.equal(renderToStaticMarkup(React.createElement(load('ModelControls.jsx'), { runner })), '');
  const h = mounted('ModelControls.jsx', { runner: 'claude', ready: false }); h.render();
  assert.equal(h.button('选择模型').props.disabled, true); h.close();
});

for (const queued of [false, true]) test(`success notice expires after five seconds and repeat saves restart it (queued=${queued})`, async t => {
  const h = mounted('ModelControls.jsx', { runner: 'claude', effort: 'low', ready: true, onSave: async values => ({ ...values, restart: { queued } }) }); t.after(h.close);
  const save = async () => { await h.button('选择推理档位').props.onClick(); await h.button('high').props.onClick(); };
  await save(); assert.match(text(h.render()), queued ? /等这一轮结束后生效/ : /下一轮对话生效/);
  h.advance(4999); assert.match(text(h.render()), /已保存/);
  h.advance(1); assert.doesNotMatch(text(h.render()), /已保存/);
  await save(); h.advance(4000); await save();
  h.advance(1000); assert.match(text(h.render()), /已保存/);
  h.advance(3999); assert.match(text(h.render()), /已保存/);
  h.advance(1); assert.doesNotMatch(text(h.render()), /已保存/);
  await save(); assert.equal(h.timerCount(), 1); h.close(); assert.equal(h.timerCount(), 0);
});

test('failed save notice remains beyond five seconds and cancels the earlier success timer', async t => {
  let fail = false;
  const h = mounted('ModelControls.jsx', { runner: 'claude', effort: 'low', ready: true, onSave: async () => { if (fail) throw Error('Save failed'); return {}; } }); t.after(h.close);
  await h.button('选择推理档位').props.onClick(); await h.button('high').props.onClick(); h.advance(4000);
  fail = true; await h.button('选择推理档位').props.onClick(); await h.button('high').props.onClick();
  h.advance(6000); assert.match(text(h.render()), /Save failed/); assert.doesNotMatch(text(h.render()), /已保存/);
  assert.equal(h.timerCount(), 0);
});

const favoriteA = { id: 'favorite-a', brain: { runner: 'pi', provider: 'openai', model: 'model-a' } };
const favoriteB = { id: 'favorite-b', brain: { runner: 'pi', provider: 'openai', model: 'model-b' } };
const favoriteClaude = { id: 'favorite-claude', brain: { runner: 'claude', provider: 'claude', model: 'sonnet', account: 'second' } };
const favoriteKiro = { id: 'favorite-kiro', brain: { runner: 'acp', provider: 'kiro', model: '' } };
const favoriteProviders = [
  { runner: 'pi', provider: 'openai', name: 'OpenAI', models: [{ id: 'model-a', name: 'A' }, { id: 'model-b', name: 'B' }] },
  { runner: 'claude', provider: 'claude', name: 'Claude', models: [], defaultLoggedIn: true, accounts: [{ id: 'second', subscriptionType: 'Max' }] },
  { runner: 'acp', provider: 'kiro', name: 'Kiro', models: [] },
];
const loginProviders = [{ id: 'claude', accounts: [{ id: 'second', name: '第二个号' }] }];
function favoritesHarness(overrides = {}) {
  const calls = []; let favorites = [favoriteA, favoriteClaude], candidates = favoriteProviders, hidden = 0, fail = '', finish;
  const client = { device: () => ({ kind: 'local' }), revision: () => 0, api: async (route, options = {}) => {
    calls.push({ route, ...options });
    if (route.includes('/login/models')) return { models: [] };
    if (options.method === 'POST' && route.endsWith('/switch')) {
      if (fail === 'wait') return new Promise(resolve => { finish = resolve; });
      if (fail) throw { code: fail, status: 409 };
      return { ok: true };
    }
    if (options.method === 'POST') {
      if (fail) throw typeof fail === 'string' ? { code: fail, status: 400 } : fail;
      const brain = options.body.brain;
      if (!favorites.some(row => JSON.stringify(row.brain) === JSON.stringify(brain))) favorites = [...favorites, [favoriteA, favoriteB, favoriteClaude, favoriteKiro].find(row => JSON.stringify(row.brain) === JSON.stringify(brain)) || { id: 'favorite-manual', brain }];
      return { ok: true };
    }
    if (options.method === 'DELETE') {
      if (fail && fail !== 'not_favorite') throw { code: fail, status: 400 };
      favorites = favorites.filter(row => row.id !== decodeURIComponent(route.split('/').at(-1)));
      if (fail === 'not_favorite') throw { code: fail, status: 404 };
      return { ok: true };
    }
    return { favorites, candidates, hidden };
  } };
  const currentWindow = { transport: 'local', runner: 'pi', provider: 'openai', model: 'model-a' };
  const h = mounted('ModelControls.jsx', { client, providers: loginProviders, windowId: 'window/a', currentWindow, runner: 'pi', provider: 'openai', model: 'model-a', ready: true, ...overrides });
  return { ...h, calls, favorite: line => nodes(h.render()).find(node => node.type === 'button' && node.props['aria-description'] === line), fill(count) { hidden = count; favorites = [favoriteA, favoriteClaude, ...Array.from({ length: 10 - count }, (_, index) => index === 0 ? favoriteB : { id: `other-${index}`, brain: { runner: 'pi', provider: 'openai', model: `other-${index}` } })]; }, empty(claude) { favorites = []; candidates = favoriteProviders.map(row => row.provider === 'claude' ? { ...row, ...claude } : row); }, fail(value) { fail = value; }, finish: result => finish(result), async open() { h.render(); await h.button('选择模型').props.onClick(); h.render(); await flush(); } };
}

test('favorite same-runner switch sends no carry and closes only on a receipt', async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open();
  assert.equal(h.favorite('OpenAI · A').props['aria-pressed'], true);
  h.fail('wait'); const request = h.favorite('OpenAI · A').props.onClick();
  await h.favorite('OpenAI · A').props.onClick(); assert.equal(h.calls.filter(row => row.method === 'POST').length, 1);
  assert.equal(h.button('添加常用模型').props.disabled, true); assert.equal(h.button('保存型号').props.disabled, true);
  assert.doesNotMatch(text(h.render()), /这段对话怎么接/);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.at(-1))), { route: '/api/agents/window%2Fa/brain-favorites/switch', method: 'POST', body: { brain: favoriteA.brain } });
  h.finish({ ok: true }); await request; assert.equal(h.button('添加常用模型'), undefined);
});

test('favorite cross-runner uses shared carry choices, defaults to handoff and sends transcribe when selected', async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); await h.favorite('Claude · 第二个号 · sonnet').props.onClick();
  assert.equal(h.calls.filter(row => row.method === 'POST').length, 0);
  const radios = () => nodes(h.render()).filter(node => node.type === 'input' && node.props.type === 'radio');
  assert.equal(radios().find(node => node.props.value === 'handoff').props.checked, true);
  radios().find(node => node.props.value === 'transcribe').props.onChange();
  await h.button('更换模型').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.at(-1).body)), { brain: favoriteClaude.brain, carry: 'transcribe' });
});

for (const code of ['agent_busy', 'transcribe_unreadable', 'transcribe_size_unknown', 'transcribe_unsupported']) test(`favorite ${code} stays open with human-readable error`, async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); h.fail(code);
  await h.favorite('Claude · 第二个号 · sonnet').props.onClick(); await h.button('更换模型').props.onClick();
  assert.match(text(h.render()), code === 'agent_busy' ? /窗口还在忙，请等这一轮结束后再换模型/ : /什么都没换。可以改选/);
  assert.equal(text(h.render()).includes(code), false); assert.ok(h.button('更换模型'));
});

test('favorite additions and removals address one entry, mark existing entries and retain failed writes', async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); await h.button('添加常用模型').props.onClick();
  assert.equal(h.button('OpenAI · A已添加').props.disabled, true);
  await h.button('OpenAI · B').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.find(row => row.method === 'POST'))), { route: '/api/brain-favorites', method: 'POST', body: { brain: favoriteB.brain } });
  await h.button('删除常用模型 Claude · 第二个号 · sonnet').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.find(row => row.method === 'DELETE'))), { route: '/api/brain-favorites/favorite-claude', method: 'DELETE' });
  h.fail('write_failed'); await h.button('删除常用模型 OpenAI · B').props.onClick();
  assert.ok(h.button('删除常用模型 OpenAI · B')); assert.match(text(h.render()), /列表保持原样/);
  assert.equal(h.button('删除常用模型 Claude · 第二个号 · sonnet'), undefined);
});

test('the default-model entry does not count toward the search threshold: ten real models get none, eleven get one', async t => {
  for (const count of [10, 11]) {
    const models = Array.from({ length: count }, (_, i) => ({ id: `s/m${i}`, name: `M${i}`, supplier: 's' }));
    const h = mounted('ModelControls.jsx', { runner: 'kiro', model: '', ready: true, client: { revision: () => 0, api: async () => ({ models }) } });
    t.after(h.close); h.render(); await h.button('选择模型').props.onClick();
    const choices = nodes(h.render()).filter(node => node.type === 'button' && node.props.className?.split(' ').includes('choice-option')).map(text);
    assert.equal(choices[0], '默认模型✓'); assert.equal(choices.length, count + 1);
    assert.equal(nodes(h.render()).some(node => node.type === 'input' && node.props.type === 'search'), count > 10, `${count} real models`);
  }
});

test('adding a favorite folds the picker once the reread lists it; a full list keeps it open with the error', async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); await h.button('添加常用模型').props.onClick();
  const picker = () => nodes(h.render()).find(node => node.props?.['aria-label'] === '可添加的模型');
  await h.button('OpenAI · B').props.onClick(); await flush(); h.render();
  assert.equal(h.button('添加常用模型').props['aria-expanded'], false); assert.equal(picker(), undefined);
  assert.ok(h.button('删除常用模型 OpenAI · B'));
  await h.button('删除常用模型 OpenAI · B').props.onClick(); await flush();
  h.fail('favorites_full'); await h.button('添加常用模型').props.onClick();
  await h.button('OpenAI · B').props.onClick(); await flush(); h.render();
  assert.equal(h.button('添加常用模型').props['aria-expanded'], true); assert.ok(picker()); assert.match(text(h.render()), /常用模型最多 12 个/);
});

test('favorite provider groups allow a Claude account and free model; Enter adds without sending chat', async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); await h.button('添加常用模型').props.onClick();
  const input = id => nodes(h.render()).find(node => node.props?.id === id);
  input('favorite-provider-window/a').props.onChange({ target: { value: 'claude' } });
  input('favorite-account-window/a').props.onChange({ target: { value: 'second' } });
  input('favorite-model-window/a').props.onChange({ target: { value: 'sonnet' } });
  assert.equal(h.button('已添加').props.disabled, true);
  input('favorite-model-window/a').props.onChange({ target: { value: ' opus ' } });
  let prevented = false, stopped = false;
  await input('favorite-model-window/a').props.onKeyDown({ key: 'Enter', preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.ok(prevented && stopped);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.find(row => row.method === 'POST').body)), { brain: { runner: 'claude', provider: 'claude', model: 'opus', account: 'second' } });
});

test('favorite Kiro keeps the existing login boundary: no carry question or carry field', async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); await h.button('添加常用模型').props.onClick();
  nodes(h.render()).find(node => node.props?.id === 'favorite-provider-window/a').props.onChange({ target: { value: 'kiro' } });
  await h.button('添加 Kiro').props.onClick(); await h.favorite('Kiro · 默认模型').props.onClick();
  assert.doesNotMatch(text(h.render()), /这段对话怎么接/);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.find(row => row.route.endsWith('/switch')).body)), { brain: favoriteKiro.brain });
});

test('an empty favorite list hints at one-click account switching only when more than one account is logged in', async t => {
  const hint = /把别的号的模型加进常用，就能在这里一键换号/;
  for (const [claude, expected] of [[{}, true], [{ defaultLoggedIn: false }, false], [{ accounts: [] }, false]]) {
    const h = favoritesHarness(); t.after(h.close); h.empty(claude); await h.open();
    assert.equal(hint.test(text(h.render())), expected, JSON.stringify(claude));
  }
  const h = favoritesHarness(); t.after(h.close); await h.open();
  assert.doesNotMatch(text(h.render()), hint);
});

test('the model-only block keeps a known account visible as its id until the login list arrives', async t => {
  for (const [providers, claudeAccount, expected] of [[loginProviders, 'second', '号不变：第二个号'], [undefined, 'second', '号不变：second'], [[], 'second', '号不变：second'], [loginProviders, '', '号不变：默认号'], [undefined, '', null]]) {
    const currentWindow = { transport: 'local', runner: 'claude', provider: 'claude', model: 'sonnet', claudeAccount };
    const h = favoritesHarness({ providers, currentWindow, runner: 'claude', provider: 'claude', model: 'sonnet' }); t.after(h.close); await h.open();
    const shown = nodes(h.render()).filter(node => node.type === 'span').map(text).find(value => value.startsWith('号不变：')) ?? null;
    assert.equal(shown, expected, JSON.stringify({ providers, claudeAccount }));
  }
});

test('deleting an already removed favorite rereads once without an error', async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); h.fail('not_favorite');
  const before = h.calls.filter(row => row.route === '/api/brain-favorites' && !row.method).length;
  await h.button('删除常用模型 Claude · 第二个号 · sonnet').props.onClick();
  assert.equal(h.calls.filter(row => row.method === 'DELETE').length, 1);
  assert.equal(h.calls.filter(row => row.route === '/api/brain-favorites' && !row.method).length, before + 1);
  assert.equal(h.button('删除常用模型 Claude · 第二个号 · sonnet'), undefined);
  assert.doesNotMatch(text(h.render()), /没能确认|not_favorite/);
});

for (const hidden of [0, 2]) test(`a table filled in another window rereads once and shows fresh favorites and hidden count (${hidden})`, async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); await h.button('添加常用模型').props.onClick();
  const before = h.calls.filter(row => row.route === '/api/brain-favorites' && !row.method).length;
  h.fill(hidden); h.fail({ code: 'favorites_full', status: 409 }); await h.button('OpenAI · B').props.onClick();
  assert.equal(h.calls.filter(row => row.route === '/api/brain-favorites' && !row.method).length, before + 1);
  assert.match(text(h.render()), /常用模型最多 12 个/);
  assert.equal(text(h.render()).includes('另有'), hidden > 0);
  if (hidden) assert.match(text(h.render()), /另有 2 个所在的账号没登录，登录后才能看到、删掉/);
  assert.equal(h.button('OpenAI · B已添加').props.disabled, true);
  assert.equal(nodes(h.render()).filter(node => node.props?.className === 'favorite-row').length, 12 - hidden);
});

for (const queued of [false, true]) test(`favorite settings receipt uses the existing saved notice and timer (queued=${queued})`, async t => {
  const h = favoritesHarness(); t.after(h.close); await h.open(); h.fail('wait');
  const request = h.favorite('OpenAI · A').props.onClick();
  h.finish({ via: 'settings', restart: { queued } }); await request;
  assert.equal(h.button('添加常用模型'), undefined);
  assert.match(text(h.render()), queued ? /已保存，等这一轮结束后生效/ : /已保存，下一轮对话生效/);
  h.advance(5000); assert.doesNotMatch(text(h.render()), /已保存/);
});

for (const boundary of [{ mobile: true }, { currentWindow: { transport: 'remote' } }, { currentWindow: { transport: 'terminal' } }, { client: { revision: () => 0, device: () => ({ kind: 'ssh' }), api: async () => ({ models: [] }) } }, { capabilities: { modelSelection: false } }]) test(`favorites hidden outside local desktop capability: ${JSON.stringify(boundary)}`, async t => {
  const h = favoritesHarness(boundary); t.after(h.close); h.render();
  if (h.button('选择模型')) await h.open();
  assert.doesNotMatch(text(h.render()), /常用模型/); assert.equal(h.calls.some(row => row.route === '/api/brain-favorites'), false);
});
