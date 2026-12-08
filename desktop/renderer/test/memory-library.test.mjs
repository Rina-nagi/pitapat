import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button as buttonIn, click, dispatch, failOnConsoleErrors, idle, load, mount, replaceGlobal, settled, submit, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { createDeviceClient } from '../src/deviceClient.js';

const h = React.createElement;
const MemoryLibraryPage = load('MemoryLibraryPage.jsx'), MemoryEntries = load('MemoryEntries.jsx'), MemoryEntryCard = load('MemoryEntryCard.jsx'), MemoryEntryEditor = load('MemoryEntryEditor.jsx');
const entry = (id, patch = {}) => ({ id, workspaceId: 'companion', title: `记忆 ${id}`, focus: '海边', content: `一起看过海上日出 ${id}`, happenedAt: '2026-11-01', type: null, quote: '去看海上日出', quoteChecked: true, source: 'hand', status: 'current', reviewReason: null, triggers: ['海边'], aliases: ['那一次海上日出'], antiTriggers: ['海鲜'], createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', ...patch });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const fail = (status, code, message = '后台原样的错误') => Object.assign(new Error(message), { status, code });
const memoryPage = (entries, overrides = {}) => ({ entries, related: [], nextCursor: null, total: entries.length,
  reviewCount: entries.filter(item => item.status === 'review').length, matched: entries.length, ...overrides });
const show = async (t, element) => { const view = await mount(element); t.after(view.unmount); await settled(); return view.container; };
const press = async (root, label) => { const node = buttonIn(root, label); assert.ok(node, label); await click(node); await settled(); };
const setValue = (node, value) => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value);
const pickNow = (node, value) => { setValue(node, value); node.dispatchEvent(new Event('change', { bubbles: true })); };
const pick = async (node, value) => { await act(async () => pickNow(node, value)); await settled(); };
const enter = async node => { await dispatch(node, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); await settled(); };
const options = select => all(select, 'option').map(node => node.value);

failOnConsoleErrors();

async function fixture(t, items = [entry('one'), entry('two', { status: 'review', source: 'import', quoteChecked: false, reviewReason: 'similar:one' })], initial = {}) {
  const state = { items, ...initial }, calls = [], locks = [];
  const client = { api: async (route, options = {}) => {
    calls.push({ route, ...options });
    if (!options.method) {
      if (route.endsWith('limit=1')) return state.readCounts ? state.readCounts(route) : memoryPage(state.items);
      return state.read ? state.read(route) : memoryPage(state.items);
    }
    const id = decodeURIComponent(route.split('/')[5]);
    const existing = state.items.find(item => String(item.id) === id);
    const result = state.write ? await state.write(route, options) : options.method === 'DELETE' ? { deleted: id }
      : { entry: { ...existing, ...(options.body || {}), status: 'current', reviewReason: null }, demoted: [{ word: '学习', reason: 'common_word' }], warnings: [{ code: 'not_callable' }, { code: 'similar', entryId: 'two' }] };
    state.items = result.entry ? state.items.map(item => String(item.id) === id ? result.entry : item)
      : state.items.filter(item => String(item.id) !== id);
    return result;
  } };
  let props = { client, workspaceId: 'companion', connected: true, onBusy: value => locks.push(value), initialReviewOnly: false };
  const view = await mount(h(MemoryEntries, props)); t.after(view.unmount); await settled();
  const root = view.container;
  const card = id => root.querySelector(`article.memory-entry[data-memory-id="${id}"]`);
  const opener = id => card(id).querySelector('.memory-entry-open');
  const editor = () => root.querySelector('form.memory-editor');
  return { root, state, calls, locks, client, card, opener, editor,
    cards: () => all(root, 'article.memory-entry'),
    cardIds: () => all(root, 'article.memory-entry').map(node => node.dataset.memoryId),
    expanded: id => opener(id).getAttribute('aria-expanded') === 'true',
    text: () => root.textContent,
    search: () => root.querySelector('#memory-search'),
    field: (id, name) => root.querySelector(`#memory-edit-${id}-${name}`),
    press: (label, scope = root) => press(scope, label),
    toggle: async id => { await click(opener(id)); await settled(); },
    find: async q => { await type(root.querySelector('#memory-search'), q); await submit(root.querySelector('form.memory-toolbar')); await settled(); },
    save: async () => { await submit(editor()); await settled(); },
    update: async next => { props = { ...props, ...next }; await view.rerender(h(MemoryEntries, props)); await settled(); },
  };
}

test('Dashboard opens memory for the current device, returns home and unmounts on device switch', async t => {
  const app = await appHarness(t);
  const card = id => all(app.app(id), 'button.dashboard-card').find(node => node.textContent.startsWith('记忆库'));
  const page = id => app.app(id).querySelector('section.memory-library');
  const reads = id => app.requests.filter(request => request.id === id && request.route === '/api/workspaces/desk/memory').length;
  assert.ok(card('local'));
  await act(async () => card('local').click()); await app.settle();
  assert.ok(page('local')); assert.equal(reads('local'), 1); assert.equal(reads('B'), 0);
  await app.selectDevice('B'); assert.ok(!page('local'), 'leaving the device unmounts its memory page');
  await act(async () => buttonIn(app.app('B'), '返回').click()); await app.settle();
  await act(async () => card('B').click()); await app.settle();
  assert.ok(page('B')); assert.equal(reads('B'), 1); assert.equal(reads('local'), 1);
  await act(async () => buttonIn(app.app('B'), '返回').click()); await app.settle();
  assert.ok(card('B')); assert.ok(!page('B'), 'returning home closes the memory page');
});

const anyMemory = /\/memory(\?|$)/;

async function libraryFixture(t, initial, reply = () => undefined) {
  const calls = [];
  const client = { api: (route, options = {}) => { const request = { route, ...options, ...deferred() }; calls.push(request); const value = reply(route, options); if (value !== undefined) request.resolve(value); return request.promise; } };
  let props = { client, agents: {}, connected: true, ...initial };
  const view = await mount(h(MemoryLibraryPage, props)); t.after(view.unmount); await settled();
  const root = view.container;
  return { root, calls, client,
    chooser: () => root.querySelector('#memory-workspace'),
    section: label => press(root, label),
    entriesRoute: () => calls.filter(call => anyMemory.test(call.route) && !call.method).at(-1)?.route,
    update: async next => { props = { ...props, ...next }; await view.rerender(h(MemoryLibraryPage, props)); await settled(); },
  };
}

test('workspace chooser scopes all three sections and import can open the review filter', async t => {
  const importResult = { results: [{ index: 0, content: '一起去看银河', title: null, triggers: ['银河'], result: 'inserted', status: 'review', reviewReason: 'not_callable', code: null, detail: null, id: 9 }], skipped: [], counts: { inserted: 1, review: 1, duplicate: 0, rejected: 0, skipped: 0 } };
  const vector = { configured: false, baseUrl: 'https://api.siliconflow.cn/v1', embedModel: 'BAAI/bge-m3', rerankModel: 'BAAI/bge-reranker-v2-m3', savedAt: null, error: null, vectors: { ready: 0, missing: 0 } };
  const f = await libraryFixture(t, { workspaces: [{ id: 'desk', companion: false }, { id: 'companion', displayName: '陪伴', companion: true }] }, (route, { method }) => {
    if (route.endsWith('/memory-switches')) return { workspace: route.split('/')[3], library: true, recall: true };
    if (route.endsWith('/memory/external')) return { connectedAt: null };
    if (route === '/api/memory/import-prompt') return { prompt: '只从后台来的提示词' };
    if (route.endsWith('/memory/import')) return importResult;
    if (route.includes('/recall-log')) return { rounds: [] };
    if (route === '/api/memory/vector-settings' && !method) return vector;
    if (anyMemory.test(route) && !method) return { entries: [] };
  });
  assert.equal(f.entriesRoute(), '/api/workspaces/companion/memory');
  await pick(f.chooser(), 'desk'); assert.equal(f.entriesRoute(), '/api/workspaces/desk/memory');
  await f.section('导入'); assert.ok(f.root.querySelector('.memory-import')); assert.ok(!f.root.querySelector('.memory-entries'), 'one section at a time');
  await type(f.root.querySelector('#memory-import-list'), '- 一起去看银河'); await settled();
  const importPage = () => f.root.querySelector('.memory-import');
  await press(importPage(), '预览'); await press(importPage(), '导入');
  assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => call.route), ['/api/workspaces/desk/memory/import', '/api/workspaces/desk/memory/import']);
  await f.section('查看待审条目');
  assert.ok(f.root.querySelector('.memory-entries')); assert.equal(f.entriesRoute(), '/api/workspaces/desk/memory?status=review');
  await f.section('召回监控'); assert.equal(f.calls.at(-1).route, '/api/workspaces/desk/memory/recall-log?limit=50');
  await f.section('记忆条目'); await f.update({ workspaces: [{ id: 'new' }] }); assert.equal(f.entriesRoute(), '/api/workspaces/new/memory');
  await f.update({ workspaces: [] }); assert.match(f.root.textContent, /还没有工作区/);
  await f.section('向量 key');
  assert.ok(f.root.querySelector('.memory-vector-settings')); assert.equal(f.calls.at(-1).route, '/api/memory/vector-settings');
  assert.ok(!f.chooser(), 'the vector key page has no workspace picker');
  assert.doesNotMatch(f.root.textContent, /还没有工作区/);
  await type(f.root.querySelector('#memory-vector-key'), 'sk-invented-for-test');
  await act(async () => f.root.querySelector('.memory-vector-settings form').requestSubmit()); await settled();
  assert.equal(f.calls.at(-1).method, 'PUT');
  assert.equal(buttonIn(f.root, '记忆条目').disabled, true);
});

test('memory library defaults to the first companion workspace regardless of id, falling back to the first workspace', async t => {
  const routes = route => route.endsWith('/memory-switches') ? { workspace: route.split('/')[3], library: true, recall: true } : { entries: [] };
  const custom = await libraryFixture(t, {
    workspaces: [{ id: 'companion', displayName: '旧名字', companion: false }, { id: 'my-buddy', displayName: '小搭子', companion: true }, { id: 'second-buddy', companion: true }],
  }, routes);
  assert.equal(custom.chooser().value, 'my-buddy');
  assert.equal(custom.entriesRoute(), '/api/workspaces/my-buddy/memory');

  const fallback = await libraryFixture(t, {
    workspaces: [{ id: 'desk', displayName: '工位', companion: false }, { id: 'companion', displayName: '非陪伴', companion: false }],
  }, routes);
  assert.equal(fallback.chooser().value, 'desk');
  assert.equal(fallback.entriesRoute(), '/api/workspaces/desk/memory');
});

const libraryRestored = '换窗写条目马上恢复；小机自己记新条目，要等那个窗口下次起来。';
const recallRestored = '每轮自动召回马上恢复；小机自己翻记忆库，要等那个窗口下次起来。';
const cannotConnect = '暂时连不上记忆库，请检查连接后重试。';
const workOnlyText = '这里只开工作窗口，不自动记新条目或翻旧事。过去留下的条目仍然可以看。';
async function switchFixture(t, initial = {}) {
  const workspaces = [
    { id: 'companion', companion: true, windows: ['companion-window'], memory: { library: false, recall: false } },
    { id: 'desk', windows: ['work-window'] },
    { id: 'mixed+space', windows: ['work-window', 'mixed-window'] },
    { id: 'empty', windows: [] },
  ];
  const agents = { 'companion-window': { compactKind: 'companion' }, 'work-window': { compactKind: 'work' }, 'mixed-window': { compactKind: 'work-companion' } };
  const f = await libraryFixture(t, { workspaces, agents, ...initial });
  const calls = () => f.calls.filter(call => call.route.endsWith('/memory-switches'));
  const block = () => f.root.querySelector('.memory-workspace-switches');
  const controls = () => all(f.root, '[role="switch"]');
  const proxy = new Proxy([], { get: (_target, key) => { const list = calls(); const value = list[key]; return typeof value === 'function' ? value.bind(list) : value; } });
  return { ...f, workspaces, calls: proxy, block, controls,
    external: new Proxy([], { get: (_target, key) => { const list = f.calls.filter(call => call.route.endsWith('/memory/external')); const value = list[key]; return typeof value === 'function' ? value.bind(list) : value; } }),
    choose: async value => pick(f.chooser(), value),
    values: () => controls().map(node => node.getAttribute('aria-checked')),
    flip: async index => { await click(controls()[index]); await settled(); },
    status: () => block().querySelector('[role="status"]')?.textContent,
    alert: () => block().querySelector('[role="alert"]')?.textContent,
    reply: (index, library, recall) => settled(() => { const request = calls().at(index); request.resolve({ workspace: decodeURIComponent(request.route.split('/')[3]), library, recall }); }),
  };
}

test('workspace switches use only the API snapshot, write a single key, lock synchronously and announce reopening only', async t => {
  const f = await switchFixture(t);
  const [chooser, block, tabs] = [f.chooser(), f.block(), f.root.querySelector('[aria-label="记忆库分区"]')];
  assert.ok(chooser && block && tabs);
  assert.ok(Boolean(chooser.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING), 'workspace picker comes before the switches');
  assert.ok(Boolean(block.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING), 'switches come before the sections');
  assert.equal(block.getAttribute('aria-label'), '这个工作区的开关');
  assert.equal(f.calls[0].route, '/api/workspaces/companion/memory-switches');
  assert.deepEqual(f.external.map(request => request.route), ['/api/workspaces/companion/memory/external']);
  assert.equal(f.calls[0].method ?? 'GET', 'GET');
  assert.deepEqual(f.values(), [null, null]);
  assert.ok(f.controls().every(node => node.disabled));
  await f.reply(0, true, true);
  assert.deepEqual(f.values(), ['true', 'true']);
  const [library, recall] = f.controls();
  for (const [control, name, help] of [
    [library, '记忆库', '关掉后，换窗不写条目，小机也不再记新条目。'],
    [recall, '召回', '关掉后，每轮不再自动翻旧事；条目还在，可以看、可以改。'],
  ]) {
    assert.equal(document.getElementById(control.getAttribute('aria-labelledby')).textContent, name);
    assert.equal(document.getElementById(control.getAttribute('aria-describedby')).textContent, help);
  }
  await act(async () => { library.click(); recall.click(); library.click(); pickNow(f.chooser(), 'desk'); }); await settled();
  assert.equal(f.chooser().value, 'companion', 'a save in flight keeps the workspace');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].method, 'PUT'); assert.equal(f.calls[1].route, f.calls[0].route);
  assert.deepEqual(f.calls[1].body, { library: false });
  assert.deepEqual(f.values(), ['true', 'true'], 'wait for the server');
  assert.ok(f.controls().every(node => node.disabled));
  assert.equal(f.chooser().disabled, true);
  await f.reply(1, false, false);
  assert.deepEqual(f.values(), ['false', 'false'], 'both values come from the response');
  assert.equal(f.chooser().disabled, false);
  assert.doesNotMatch(f.block().textContent, /恢复|已生效/);

  await f.flip(0);
  assert.deepEqual(f.calls[2].body, { library: true });
  await f.reply(2, true, false);
  assert.equal(f.status(), libraryRestored);
  await f.flip(1);
  assert.deepEqual(f.calls[3].body, { recall: true });
  await f.reply(3, true, true);
  assert.equal(f.status(), recallRestored);
  assert.doesNotMatch(f.block().textContent, /已生效/);
});

test('a6 is optional and only displayed with a real off switch and connectedAt', async t => {
  const f = await switchFixture(t);
  const note = /接入外部记忆库时默认关掉内置召回，免得两边一起翻。你可以自己再打开。/;
  await f.reply(0, true, false);
  assert.doesNotMatch(f.block().textContent, note);
  await settled(() => f.external[0].resolve({ connectedAt: '2026-11-19T04:00:00Z' }));
  assert.match(f.block().textContent, note);
  assert.equal(f.calls.length, 1, 'display never writes');
  await f.flip(1); await f.reply(1, true, true);
  assert.doesNotMatch(f.block().textContent, note);
  await f.choose('empty'); await settled(() => f.external[1].reject(fail(409))); await f.reply(2, false, false);
  assert.deepEqual(f.values(), ['false', 'false']); assert.doesNotMatch(f.block().textContent, note);
  await f.choose('mixed+space'); await f.choose('companion');
  assert.equal(f.external[2].signal.aborted, true);
  await settled(() => { f.external[2].resolve({ connectedAt: 'late' }); f.external[3].resolve({ connectedAt: null }); }); await f.reply(4, true, false);
  assert.doesNotMatch(f.block().textContent, note);
});

test('pure work and vector show no switches and never fetch them; empty and mixed workspaces do', async t => {
  const f = await switchFixture(t);
  await f.choose('desk');
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].signal.aborted, true);
  assert.equal(f.controls().length, 0);
  assert.equal(f.block().textContent, workOnlyText);
  assert.equal(f.entriesRoute(), '/api/workspaces/desk/memory');
  await f.section('向量 key');
  assert.ok(!f.block(), 'the vector page has no switches'); assert.ok(!f.chooser(), 'the vector page has no workspace picker'); assert.equal(f.calls.length, 1);
  assert.ok(f.root.querySelector('.memory-vector-settings'));
  await f.section('记忆条目'); await f.choose('empty');
  assert.equal(f.calls[1].route, '/api/workspaces/empty/memory-switches');
  assert.equal(f.controls().length, 2);
  await f.choose('mixed+space');
  assert.equal(f.calls[2].route, '/api/workspaces/mixed%2Bspace/memory-switches');
  assert.equal(f.controls().length, 2);
  await f.update({ workspaces: [] });
  assert.ok(!f.block(), 'no workspace, no switches'); assert.equal(f.calls.length, 3);
});

test('workspace window IDs may arrive before their handoff modes; only confirmed work gets the work-only explanation', async t => {
  const baseline = { workspaces: [{ id: 'companion', windows: ['first', 'late'] }], connected: true };
  const f = await switchFixture(t, { ...baseline, agents: { first: { compactKind: 'work' } } });
  const assertWaiting = () => {
    assert.ok(!f.block(), 'do not claim pure work or display unverified switches');
    assert.equal(f.calls.length, 0);
    assert.equal(f.entriesRoute(), '/api/workspaces/companion/memory');
  };
  assertWaiting();
  await f.update({ agents: { first: { compactKind: 'work' }, late: { state: 'idle' } } });
  assertWaiting();
  await f.update({ agents: { first: { compactKind: 'work' }, late: { compactKind: 'companion' } } });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].route, '/api/workspaces/companion/memory-switches');
  await f.reply(0, true, false);
  assert.deepEqual(f.values(), ['true', 'false']);

  await f.update({ agents: { late: { compactKind: 'work-companion' } } });
  assert.deepEqual(f.values(), ['true', 'false'], 'one known companion mode is sufficient even if another is unknown');
  assert.equal(f.calls.length, 1);
  const pendingNote = f.external[0];
  await f.update({ agents: { first: { compactKind: 'work' }, late: { compactKind: 'work' } } });
  assert.equal(pendingNote.signal.aborted, true);
  await settled(() => pendingNote.resolve({ connectedAt: 'late' }));
  assert.equal(f.block().textContent, workOnlyText);
  assert.equal(f.calls.length, 1);
});

test('read and write failures display the backend sentence or the offline sentence without disabling the sections', async t => {
  const f = await switchFixture(t);
  const errors = [
    fail(404, undefined, '这个工作区已不在列表里。'),
    fail(409, 'home_required', '请回家那台。'), fail(409, 'not_local', '不在这台电脑上。'),
    fail(400, undefined, '至少拨一个开关。'), fail(500, undefined, '开关没能保存，请重试。'),
    new Error('fetch failed'),
  ];
  await settled(() => f.calls[0].reject(errors[0]));
  assert.equal(f.alert(), errors[0].message); assert.ok(f.controls().every(node => node.disabled));
  await f.flip(0); assert.equal(f.calls.length, 1);
  assert.ok(f.root.querySelector('.memory-entries'));
  await f.section('导入'); assert.ok(f.root.querySelector('.memory-import'));
  await f.reply(-1, false, false);
  assert.deepEqual(f.values(), ['false', 'false']); assert.ok(f.root.querySelector('.memory-import'));
  await f.section('召回监控'); await f.reply(-1, false, false);
  assert.ok(f.root.querySelector('.memory-recall')); assert.deepEqual(f.values(), ['false', 'false']);
  for (const error of errors) {
    await f.flip(1); await settled(() => f.calls.at(-1).reject(error));
    assert.deepEqual(f.values(), ['false', 'false']);
    assert.equal(f.alert(), error.status ? error.message : cannotConnect);
    assert.ok(f.controls().every(node => !node.disabled));
    assert.equal(f.chooser().disabled, false);
  }
  await f.section('记忆条目'); await f.reply(-1, false, false);
  assert.ok(f.root.querySelector('.memory-entries')); assert.deepEqual(f.values(), ['false', 'false']);
});

test('a departed workspace, section or connection cannot overwrite values or unlock a new save', async t => {
  const f = await switchFixture(t);
  await f.choose('empty'); await f.reply(1, false, true);
  await f.reply(0, true, false);
  assert.equal(f.calls[0].signal.aborted, true); assert.deepEqual(f.values(), ['false', 'true']);
  await f.flip(0);
  await f.section('导入'); assert.equal(f.calls[2].signal.aborted, true);
  await f.reply(3, false, true);
  await f.flip(1);
  await f.reply(2, true, false);
  assert.deepEqual(f.values(), ['false', 'true']); assert.doesNotMatch(f.block().textContent, /恢复/);
  assert.ok(f.controls().every(node => node.disabled)); assert.equal(f.chooser().disabled, true);
  await f.update({ connected: false });
  assert.equal(f.calls[4].signal.aborted, true); assert.equal(f.calls.length, 5);
  assert.match(f.block().textContent, new RegExp(cannotConnect)); assert.ok(f.controls().every(node => node.disabled));
  await f.update({ connected: true }); await f.reply(5, true, true);
  await f.flip(0);
  await settled(() => f.calls[4].reject(fail(500, undefined, '过期错误')));
  assert.doesNotMatch(f.block().textContent, /过期错误/); assert.equal(f.chooser().disabled, true);
  await f.reply(6, false, true);
  await f.flip(0);
  // A roster update can move the selection even while its chooser is locked.
  await f.update({ workspaces: f.workspaces.filter(workspace => workspace.id !== 'empty') });
  assert.equal(f.calls[7].signal.aborted, true);
  await f.reply(8, false, false); await f.reply(7, true, true);
  assert.equal(f.chooser().value, 'companion'); assert.deepEqual(f.values(), ['false', 'false']);
  assert.doesNotMatch(f.block().textContent, /恢复/);
});

test('submits q and review to the backend; clearing and replacing a search drop a late page and its counts', async t => {
  const f = await fixture(t), late = deferred(), old = f.state.items[0], review = f.state.items[1];
  assert.equal(f.calls[0].route, '/api/workspaces/companion/memory'); assert.equal(f.calls[0].cache, 'no-store'); assert.equal(f.cards().length, 2);
  f.state.read = route => {
    const query = new URL(route, 'http://fixture').searchParams;
    if (query.get('q') === 'first') return late.promise;
    if (query.get('status') === 'review') return memoryPage([review], { total: 120, reviewCount: 3, matched: 2 });
    if (query.has('q')) return memoryPage([], { total: 120, reviewCount: 3 });
    return memoryPage([old, review], { total: 120, reviewCount: 3 });
  };
  await type(f.search(), 'first');
  const composing = await dispatch(f.search(), new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  assert.equal(composing.defaultPrevented, true); assert.equal(f.calls.length, 1);
  await submit(f.root.querySelector('form.memory-toolbar')); await settled(); const oldCall = f.calls.at(-1);
  await f.find('不存在');
  assert.match(f.calls.at(-1).route, /[?]q=%/);
  assert.equal(oldCall.signal.aborted, true);
  await settled(() => late.resolve(memoryPage([old], { total: 999 })));
  assert.match(f.text(), /共 120 条 · 匹配 0 条/); assert.match(f.text(), /没有匹配的/);
  await type(f.search(), ''); await settled(); assert.equal(f.calls.at(-1).route, '/api/workspaces/companion/memory');
  await f.press('待审 3');
  assert.match(f.calls.at(-1).route, /[?]status=review$/);
  assert.deepEqual(f.cardIds(), ['two']); assert.match(f.text(), /匹配 2 条/);
});

test('next page retries without blanking and cannot undo a local save, approval or deletion', async t => {
  const items = [entry(1, { status: 'review' }), entry(2, { status: 'review' }), entry(3, { status: 'review', links: [{ to: 2, why: '联想' }] })];
  const late = deferred();
  const initial = memoryPage(items, { total: 120, reviewCount: 60, matched: 60, nextCursor: 'page-2' });
  const f = await fixture(t, items, { read: () => initial });
  await f.press('待审 60');
  f.state.read = () => { throw fail(500, 'offline'); };
  await f.press('加载更多');
  assert.equal(new URL(f.calls.at(-1).route, 'http://fixture').searchParams.get('cursor'), 'page-2');
  assert.ok(buttonIn(f.root, '再读一次')); assert.equal(f.cards().length, 3);
  f.state.read = () => late.promise;
  await f.press('再读一次');
  const count = f.calls.filter(call => !call.method).length;
  await f.toggle(3); await f.press('修改', f.card(3));
  let counts = [120, 60, 60];
  f.state.write = (_route, { method, body }) => {
    if (method === 'POST') { counts = [120, 59, 59]; return { entry: { ...items[0], status: 'current' } }; }
    if (method === 'DELETE') { counts = [119, 58, 58]; return { deleted: 2 }; }
    return { entry: { ...items[2], ...body } };
  };
  f.state.readCounts = route => {
    assert.match(route, /\?status=review&limit=1$/);
    return memoryPage([entry(99)], { total: counts[0], reviewCount: counts[1], matched: counts[2] });
  };
  await type(f.field(3, 'title'), '保存后仍留原位'); await f.save();
  await f.toggle(1); await f.press('留下', f.card(1));
  await f.toggle(2); await f.press('删除', f.card(2)); await f.press('删除这条记忆');
  await settled(() => late.resolve(memoryPage([...items, entry(4, { status: 'review', links: [{ to: 2, why: '迟到的连线' }] })], {
    total: 120, reviewCount: 60, matched: 60,
  })));
  assert.equal(f.calls.filter(call => !call.method).length, count + 3);
  assert.equal(f.calls.filter(call => call.route.endsWith('limit=1')).length, 3);
  assert.deepEqual(f.cardIds(), ['3', '4']);
  assert.equal(f.card(3).querySelector('.memory-entry-heading strong').textContent, '保存后仍留原位');
  for (const id of [3, 4]) {
    await f.toggle(id);
    assert.match(f.card(id).textContent, /未填写加成信息/); assert.doesNotMatch(f.card(id).textContent, /联想|迟到的连线/);
  }
  assert.match(f.text(), /待审 58.*共 119 条 · 匹配 58 条/);
});

test('deleting a matching related item uses only fresh counts and a late page cannot restore it', async t => {
  const target = entry(1), source = entry(51, { links: [{ to: 1, why: '页外匹配' }] });
  const first = [source, ...Array.from({ length: 49 }, (_, i) => entry(i + 2))];
  const late = deferred();
  const f = await fixture(t, first);
  f.state.read = route => route.includes('cursor=second') ? late.promise
    : memoryPage(first, { related: [target], nextCursor: 'second', total: 51, matched: 51 });
  f.state.readCounts = route => {
    assert.equal(route, `/api/workspaces/companion/memory?q=${encodeURIComponent('海边')}&limit=1`);
    return memoryPage([entry(99)], { total: 50, matched: 50 });
  };
  await f.find('海边');
  await f.press('加载更多');
  await f.toggle(51); await f.press('看那一条：记忆 1', f.card(51)); assert.equal(f.cardIds()[0], '1');
  await f.press('删除', f.card(1)); await f.press('删除这条记忆');
  assert.equal(f.calls.findLast(call => call.method).route, '/api/workspaces/companion/memory/1');
  assert.match(f.text(), /共 50 条 · 匹配 50 条/);
  await settled(() => late.resolve(memoryPage([target], { total: 51, matched: 51 })));
  assert.match(f.text(), /共 50 条 · 匹配 50 条/);
  assert.deepEqual(f.cardIds(), first.map(row => String(row.id)));
  await f.toggle(51); assert.doesNotMatch(f.card(51).textContent, /页外匹配/); assert.match(f.card(51).textContent, /未填写加成信息/);
  assert.equal(f.calls.length, 5);
});

test('legacy replies do not page or search and explain the disabled controls', async t => {
  const f = await fixture(t, [entry(1, { status: 'review' })], { read: () => ({ entries: [entry(1, { status: 'review' })] }) });
  assert.equal(f.search().disabled, true);
  assert.equal(buttonIn(f.root, '待审 1').disabled, true);
  assert.match(f.text(), /那台的后台是旧版，升级以后才能搜索和筛待审。/);
  assert.doesNotMatch(f.text(), /到头了|加载更多|再读一次/);
  await submit(f.root.querySelector('form.memory-toolbar')); await settled(); assert.equal(f.calls.length, 1);
});

test('expanded card shows pure text, provenance, checked quotes, key hints, dates and human review reasons', async t => {
  const root = await show(t, h(MemoryEntryCard, { entry: entry('x', { status: 'review', source: 'import', quoteChecked: false, reviewReason: 'not_callable', content: '<script>不执行</script>' }), expanded: true }));
  const text = root.textContent;
  assert.match(text, /触发词都太常用/); assert.match(text, /没核/); assert.match(text, /导入的/);
  assert.match(text, /六个字以上/); assert.match(text, /只靠意思相近/); assert.match(text, /发生时间.*写入时刻.*改过的时刻/);
  assert.ok(!root.querySelector('script'), 'the content is text, never markup');
  assert.match(text, /<script>不执行<\/script>/);
});

test('422 keeps all editor fields and prints the backend error verbatim; successful save reports demotions and warnings', async t => {
  const f = await fixture(t); await f.toggle('one'); await f.press('修改', f.card('one'));
  await type(f.field('one', 'content'), '我改过的正文不能丢'); await type(f.field('one', 'triggers'), '日出\n 海边'); await type(f.field('one', 'aliases'), '有逗号，仍是一条别名');
  f.state.write = () => { throw fail(422, 'quote_not_found', '这段原话没找到：去看海'); };
  await f.save();
  assert.match(f.editor().textContent, /这段原话没找到：去看海/);
  assert.equal(f.field('one', 'content').value, '我改过的正文不能丢');
  assert.ok(f.editor());
  f.state.write = null; await f.save();
  const sent = f.calls.findLast(call => call.method); assert.equal(sent.method, 'PATCH'); assert.equal(sent.route, '/api/workspaces/companion/memory/one');
  assert.deepEqual(sent.body.triggers, ['日出', '海边']); assert.deepEqual(sent.body.aliases, ['有逗号，仍是一条别名']);
  assert.deepEqual(Object.keys(sent.body).sort(), ['aliases', 'content', 'triggers']);
  assert.ok(!f.editor(), 'a successful save closes the editor'); assert.match(f.text(), /常用词，已降成别名.*靠触发词叫不出来.*跟另一条很像/);
});

test('body-only edits do not send untouched fields or trigger unavailable archive checks', async t => {
  const f = await fixture(t); await f.toggle('one'); await f.press('修改', f.card('one'));
  f.state.write = (_route, { body }) => {
    if (['triggers', 'aliases', 'antiTriggers'].some(field => Object.hasOwn(body, field))) throw fail(409, 'archive_not_ready');
    return { entry: { ...f.state.items[0], ...body } };
  };
  await type(f.field('one', 'content'), '只改正文'); await f.save();
  assert.ok(!f.editor(), 'the save went through');
  assert.deepEqual(f.calls.findLast(call => call.method).body, { content: '只改正文' });
});

test('editor preserves explicit clears and omits unchanged nulls and normalized key lines', async t => {
  const saved = [];
  const root = await show(t, h(MemoryEntryEditor, { entry: entry('one'), busy: false, onSave: patch => saved.push(patch) }));
  for (const field of ['title', 'focus', 'happenedAt', 'quote', 'triggers', 'aliases', 'antiTriggers']) await type(root.querySelector(`#memory-edit-one-${field}`), '');
  await submit(root.querySelector('form')); await settled();
  assert.deepEqual(saved[0], { title: '', focus: '', happenedAt: '', quote: '', triggers: [], aliases: [], antiTriggers: [] });
  const unchanged = await show(t, h(MemoryEntryEditor, { entry: entry('two', { title: null, focus: null, happenedAt: null, quote: null }), busy: false, onSave: patch => saved.push(patch) }));
  await type(unchanged.querySelector('#memory-edit-two-triggers'), ' 海边\n\n');
  await submit(unchanged.querySelector('form')); await settled();
  assert.deepEqual(saved[1], {});
});

const bonus = { topics: ['窗台', '生活小事'], valence: 0.65, arousal: 0.25, tension: 0, confidence: 0.9,
  links: [{ to: 2, label: '同一盆花', why: '搬到这里后开了第一朵。' }] };

test('expanded bonus follows the keys and distinguishes an empty field from a real zero', async t => {
  const view = values => show(t, h(MemoryEntryCard, { entry: entry(1, values), expanded: true, entriesById: new Map([[2, entry(2)]]) }));
  const empty = await view({ topics: [], links: [], valence: null, arousal: null, tension: null, confidence: null });
  assert.match(empty.textContent, /反触发.*加成信息 · 都可以不填.*未填写加成信息/);
  assert.equal(all(empty, '[role="meter"]').length, 0);
  const partial = (await view({ tension: 0 })).querySelector('.memory-bonus');
  assert.equal(partial.textContent.match(/未填写/g).length, 5);
  assert.deepEqual(all(partial, '[role="meter"]').map(node => node.getAttribute('aria-valuenow')), ['0']);
  const full = await view(bonus);
  assert.match(full.textContent, /窗台生活小事.*难过开心.*平静激动.*放松紧绷.*不太确定很确定.*看那一条：记忆 2.*同一盆花 · 搬到这里后开了第一朵。/);
});

test('editor changes all six bonus fields, then sends only explicit clears or whole changed link lists', async t => {
  const saved = [], source = entry(1), entries = [source, entry(2), entry(3), entry(4, { workspaceId: 'elsewhere' })];
  const editor = async value => {
    const readTargets = async () => memoryPage(entries);
    const entriesById = new Map(entries.map(item => [item.id, item]));
    const root = await show(t, h(MemoryEntryEditor, { entry: value, entriesById, readTargets, onSave: patch => saved.push(patch) }));
    const field = name => root.querySelector(`#memory-edit-1-${name}`);
    return { root, field, press: label => press(root, label), change: (name, next) => type(field(name), next),
      search: async q => { await type(field('target-search'), q); await enter(field('target-search')); },
      submit: async () => { await submit(root.querySelector('form')); await settled(); } };
  };
  const fresh = await editor(source);
  const original = fresh.root.querySelector('details');
  assert.match(original.textContent, /原话、日期和钥匙/);
  assert.deepEqual(all(original, 'label').map(node => node.textContent), ['发生时间', '原话', '触发词', '别名', '反触发']);
  assert.equal(all(fresh.root, 'input[type="range"]').length, 0);
  await fresh.change('topics', ' 窗台\n生活小事\n');
  for (const [field, label] of Object.entries({ valence: '开心还是难过', arousal: '平静还是激动', tension: '放松还是紧绷', confidence: '记得多确定' })) {
    await fresh.press(`填写${label}`); await fresh.change(field, String(bonus[field]));
    assert.equal(fresh.field(field).value, String(bonus[field]));
    assert.equal(fresh.root.querySelector(`output[for="memory-edit-1-${field}"]`).textContent, String(bonus[field]));
  }
  await fresh.search('记忆');
  await fresh.press('加一条连线');
  assert.deepEqual(options(fresh.field('link-0-to')), ['', '2', '3']);
  assert.equal(fresh.field('link-0-why').required, true);
  await pick(fresh.field('link-0-to'), '2'); await fresh.change('link-0-label', '同一盆花'); await fresh.change('link-0-why', '搬到这里后开了第一朵。');
  await fresh.submit(); assert.deepEqual(saved.at(-1), bonus);
  const full = await editor(entry(1, bonus));
  await full.change('content', '只改过正文'); await full.submit(); assert.deepEqual(saved.at(-1), { content: '只改过正文' });
  await full.change('content', source.content);
  await full.search('记忆');
  await full.change('link-0-label', ''); await full.press('加一条连线');
  await pick(full.field('link-1-to'), '3'); await full.change('link-1-why', '还有另一件小事');
  await full.submit(); assert.deepEqual(saved.at(-1), { links: [{ ...bonus.links[0], label: null }, { to: 3, label: null, why: '还有另一件小事' }] });
  await full.press('移除连线 2'); await full.press('移除连线 1'); await full.change('topics', ' \n');
  for (const label of ['开心还是难过', '平静还是激动', '放松还是紧绷', '记得多确定']) await full.press(`清空${label}`);
  await full.submit(); assert.deepEqual(saved.at(-1), Object.fromEntries(Object.keys(bonus).map(field => [field, null])));
});

test('link picker uses the same q only, finds a key-only match beyond page 1 and keeps the title after save', async t => {
  const source = entry(1), target = entry(72, { triggers: ['松针'] });
  const f = await fixture(t, [source]);
  f.state.read = route => {
    assert.equal(route, `/api/workspaces/companion/memory?q=${encodeURIComponent('松针')}`);
    return memoryPage([target], { nextCursor: 'ignore', total: 120 });
  };
  await f.toggle(1); await f.press('修改', f.card(1));
  await type(f.field(1, 'target-search'), '松针'); assert.equal(f.calls.length, 1);
  await enter(f.field(1, 'target-search'));
  await f.press('加一条连线');
  assert.deepEqual(options(f.field(1, 'link-0-to')), ['', '72']);
  await pick(f.field(1, 'link-0-to'), '72'); await type(f.field(1, 'link-0-why'), '后页目标');
  await f.save();
  assert.deepEqual(f.calls.findLast(call => call.method).body, { links: [{ to: 72, label: null, why: '后页目标' }] });
  assert.match(f.card(1).textContent, /看那一条：记忆 72/);
  assert.equal(f.calls.filter(call => !call.method && !call.route.endsWith('limit=1')).length, 2);
});

test('a numeric link opens its target even through a filter and returns to the source', async t => {
  const f = await fixture(t, [entry(1, bonus), entry(2)]);
  f.state.read = () => memoryPage([entry(1, bonus)], { related: [entry(2)], total: 2 });
  await f.find('记忆 1');
  await f.toggle(1);
  await f.press('看那一条：记忆 2', f.card(1));
  assert.equal(f.cardIds()[0], '2'); assert.equal(f.expanded(2), true);
  assert.equal(f.search().value, '记忆 1');
  await f.press('返回原条目', f.card(2));
  assert.equal(f.expanded(1), true);
  assert.ok(!f.card(2), 'the related card leaves the filtered list again');
  assert.equal(f.calls.length, 2);
});

test('opening a related card for editing reads only its missing existing targets once', async t => {
  const link = to => ({ to, why: '合成连线' });
  const source = entry(52, { links: [link(2)] }), pinned = entry(2, { links: [link(1), link(52)] });
  const lookup = deferred();
  const f = await fixture(t, [source], { read: route => route.endsWith('?ids=1') ? lookup.promise
    : memoryPage([source], { related: [pinned], nextCursor: 'second', total: 52 }) });
  await f.toggle(52); await f.press('看那一条：记忆 2', f.card(52)); await f.press('修改', f.card(2));
  assert.equal(f.calls.at(-1).route, '/api/workspaces/companion/memory?ids=1');
  assert.match(f.editor().textContent, /正在读取已有连线/);
  await settled(() => lookup.resolve({ entries: [entry(1, { title: '已连的第一页外条目' })] }));
  const select = f.field(2, 'link-0-to');
  assert.equal(select.value, '1');
  assert.ok(all(select, 'option').some(node => node.value === '1' && node.textContent.includes('已连的第一页外条目')));
  assert.equal(f.calls.length, 2);
});

for (const [status, code, message] of [[422, 'invalid_bonus', '「topics」最多 8 个话题。'], [400, 'link_target_missing', '「links」里指向 #2 的不在这个工作区的库里。']]) test(`bonus ${status} stays verbatim and leaves the draft intact`, async t => {
  const f = await fixture(t, [entry(1, bonus), entry(2)]);
  await f.toggle(1); await f.press('修改', f.card(1));
  await type(f.field(1, 'topics'), '改过的话题');
  await type(f.field(1, 'confidence'), '0.3');
  await type(f.field(1, 'link-0-why'), '改过的原因');
  f.state.write = () => { throw fail(status, code, message); };
  await f.save();
  assert.equal(f.editor().querySelector('[role="alert"]').textContent, message);
  assert.equal(f.field(1, 'topics').value, '改过的话题');
  assert.equal(f.field(1, 'confidence').value, '0.3');
  assert.equal(f.field(1, 'link-0-why').value, '改过的原因');
  assert.ok(f.editor());
});

test('happened-at stays literal in Los Angeles while creation and update timestamps are localized', async t => {
  class LosAngelesDate extends Date { toLocaleString() { return super.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }); } }
  replaceGlobal(t, 'Date', LosAngelesDate);
  for (const happenedAt of ['2026-11-01', '2026-11-01T00:00:00Z', ' 2026-11-01 ', '之前一个秋天', null]) {
    const value = entry('one', { happenedAt }), root = await show(t, h(MemoryEntryCard, { entry: value, expanded: true }));
    const dates = all(root, 'dd').map(node => node.textContent);
    assert.deepEqual(dates, [happenedAt || '未填写', new LosAngelesDate(value.createdAt).toLocaleString(), new LosAngelesDate(value.updatedAt).toLocaleString()]);
  }
});

test('delete needs confirmation, cancel does not send, failure stays open, success removes only that entry', async t => {
  const f = await fixture(t); await f.toggle('one'); await f.press('删除', f.card('one'));
  assert.equal(f.calls.filter(call => call.method).length, 0);
  assert.match(f.text(), /不能恢复。原话记录不会删除/);
  await f.press('取消'); assert.ok(!f.root.querySelector('dialog'), 'cancel closes the confirmation');
  await f.press('删除', f.card('one')); f.state.write = () => { throw fail(500); }; await f.press('删除这条记忆');
  assert.ok(f.root.querySelector('dialog')); assert.equal(f.cards().length, 2); assert.match(f.text(), /后台读取或保存记忆时出错/);
  f.state.write = null; await f.press('删除这条记忆');
  assert.deepEqual(f.cardIds(), ['two']); assert.equal(f.calls.findLast(call => call.method).method, 'DELETE'); assert.match(f.text(), /已删除/);
});

test('deleting a link target updates the same-page editor baseline without sending links in a body-only save', async t => {
  const removed = bonus.links[0], kept = { to: 3, label: null, why: '另一条仍在' };
  const source = entry(1, { links: [removed, kept] });
  const f = await fixture(t, [source, entry(2), entry(3)]);
  f.state.write = (route, { method, body }) => {
    if (method === 'DELETE') { assert.equal(route, '/api/workspaces/companion/memory/2'); return { deleted: 2 }; }
    assert.equal(route, '/api/workspaces/companion/memory/1');
    return { entry: { ...source, ...body, links: [kept] } };
  };
  await f.toggle(2); await f.press('删除', f.card(2));
  await f.press('删除这条记忆');
  assert.ok(!f.card(2), 'the deleted card is gone');
  await f.toggle(1);
  assert.equal(all(f.card(1), '.memory-bonus-links li').length, 1);
  assert.match(f.card(1).textContent, /看那一条：记忆 3.*另一条仍在/); assert.doesNotMatch(f.card(1).textContent, /同一盆花/);
  await f.press('修改', f.card(1));
  assert.deepEqual(all(f.editor(), 'select').map(node => node.value), ['3']);
  await type(f.field(1, 'content'), '只改正文'); await f.save();
  assert.deepEqual(f.calls.map(call => call.method ?? (call.route.endsWith('limit=1') ? 'counts' : 'GET')), ['GET', 'DELETE', 'counts', 'PATCH', 'counts']);
  assert.deepEqual(f.calls.findLast(call => call.method).body, { content: '只改正文' });
  assert.ok(!f.editor(), 'the save closes the editor');
});

test('approve trusts the returned entry; repeated synchronous calls issue only one request', async t => {
  const f = await fixture(t), pending = deferred(); f.state.write = () => pending.promise;
  await f.toggle('two');
  const approve = buttonIn(f.card('two'), '留下');
  await act(async () => { approve.click(); approve.click(); }); await settled();
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1); assert.equal(f.calls.at(-1).route, '/api/workspaces/companion/memory/two/approve');
  assert.equal(f.card('two').querySelector('.memory-review')?.textContent, '待审'); assert.equal(f.opener('one').disabled, true);
  await settled(() => pending.resolve({ entry: entry('two', { status: 'current' }) }));
  assert.equal(f.card('two').querySelector('.memory-current')?.textContent, '已留下'); assert.equal(buttonIn(f.root, '待审 0').disabled, false); assert.match(f.text(), /留下了/);
  assert.deepEqual(f.locks, [true, false]);
});

for (const [status, code, expected] of [[503, 'home_unreachable', '家里的记忆库这次没连上'], [403, 'home_rejected', '家里的记忆库拒绝了这次请求'], [409, 'home_required', '原话住在家那台'], [409, 'not_local', '不在这台电脑上'], [409, 'archive_not_ready', '原话库还没准备好'], [404, 'unknown_workspace', '找不到这个工作区'], [500, 'internal', '后台读取或保存记忆时出错']]) test(`read ${status}/${code} is not an empty-library success and can retry`, async t => {
  const f = await fixture(t); f.state.read = () => { throw fail(status, code); }; await f.press('刷新');
  assert.ok(f.text().includes(expected)); assert.doesNotMatch(f.text(), /还没有记忆条目/); assert.ok(buttonIn(f.root, '待审')); assert.ok(!buttonIn(f.root, '待审 0'), 'no count without a page');
  f.state.read = () => ({ entries: [] }); await f.press('重试'); assert.match(f.text(), /还没有记忆条目/);
});

test('late reads and writes cannot change the next workspace/connection; cleanup aborts the old request', async t => {
  const f = await fixture(t), old = deferred(); f.state.read = () => old.promise;
  await f.press('刷新'); const oldSignal = f.calls.at(-1).signal;
  f.state.read = () => ({ entries: [entry('new', { status: 'review' })] }); await f.update({ workspaceId: 'new' });
  assert.equal(oldSignal.aborted, true); await settled(() => old.resolve({ entries: [entry('stale')] }));
  assert.deepEqual(f.cardIds(), ['new']);
  const pending = deferred(); f.state.write = () => pending.promise;
  await f.toggle('new'); await f.press('留下', f.card('new'));
  await f.update({ connected: false }); await f.update({ connected: true });
  await settled(() => pending.reject(fail(500, 'old'))); assert.doesNotMatch(f.text(), /后台读取或保存记忆时出错/);
  assert.equal(f.opener('new').disabled, false);
});

test('memory entries can retry after an online rename without waiting for the old response', async t => {
  const listeners = new Set(), entered = deferred(), late = deferred(), retried = deferred(); let calls = 0;
  let device = { id: 'local', kind: 'local', state: 'ready' };
  const source = { devices: () => [device], subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, localBridge: () => ({}), connection: async () => ({ baseUrl: 'http://127.0.0.1:3000', token: 'fixture' }) };
  const client = createDeviceClient(source, 'local', async () => {
    if (++calls === 1) { entered.resolve(); await late.promise; return Response.json({ entries: [entry('old')] }); }
    await retried.promise; return Response.json({ entries: [entry('new')] });
  });
  const element = () => h(MemoryEntries, { client, workspaceId: 'companion', connected: true, onBusy() {}, initialReviewOnly: false });
  const view = await mount(element());
  t.after(async () => { await view.unmount(); client.dispose(); });
  const ids = () => all(view.container, 'article.memory-entry').map(node => node.dataset.memoryId);
  await settled(() => entered.promise);
  await settled(() => { device = { ...device, name: 'Renamed while ready' }; listeners.forEach(fn => fn()); });
  await view.rerender(element()); await settled();
  assert.equal(calls, 2, 'the retry does not wait for the old response');
  assert.match(view.container.textContent, /正在读取记忆条目/);
  await settled(() => retried.resolve());
  assert.deepEqual(ids(), ['new']);
  await settled(() => late.resolve());
  assert.deepEqual(ids(), ['new']);
});

test('returning to the first workspace keeps its new entry list when both earlier requests arrive late', async t => {
  const f = await fixture(t), first = deferred(), second = deferred();
  f.state.read = () => first.promise;
  await f.press('刷新');
  f.state.read = () => second.promise;
  await f.update({ workspaceId: 'desk' });
  f.state.read = () => ({ entries: [entry('current')] });
  await f.update({ workspaceId: 'companion' });
  assert.deepEqual(f.cardIds(), ['current']);
  await settled(() => { second.resolve({ entries: [entry('old-desk')] }); first.resolve({ entries: [entry('old-companion')] }); });
  assert.deepEqual(f.cardIds(), ['current']);
});

test('editor blocks duplicate submits, cancellation while saving and composing Enter', async t => {
  const pending = deferred(); let calls = 0, cancelled = 0;
  const root = await show(t, h(MemoryEntryEditor, { entry: entry('one'), busy: false, onSave: () => { calls++; return pending.promise; }, onCancel: () => cancelled++ }));
  const form = root.querySelector('form');
  const composing = await dispatch(root.querySelector('#memory-edit-one-title'), new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  assert.equal(composing.defaultPrevented, true); assert.equal(calls, 0);
  await act(async () => { form.requestSubmit(); form.requestSubmit(); });
  const cancel = buttonIn(root, '取消'); assert.equal(cancel.disabled, true); await click(cancel);
  assert.equal(calls, 1); assert.equal(cancelled, 0);
  await settled(() => pending.resolve());
  assert.equal(buttonIn(root, '取消').disabled, false);
});
