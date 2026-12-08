import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlNodes as nodes } from './control-fixture.mjs';
import { groupPrivateThreads, privateStatus, isLiveWatch, sortWatches, watchStatus, watchTime } from '../src/board/private-watch-data.js';
import { threadReads } from './thread-reads-fake.mjs';
import { themeEnvironment } from './theme-environment.mjs';

const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), codes = new Map();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const text = tree => typeof tree === 'string' || typeof tree === 'number' ? String(tree) : React.Children.toArray(tree?.props?.children).map(text).join('');
function mounted(file, initial) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(`../src/board/${file}.jsx`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text);
  const slots = [], cleanups = [], timers = new Map(); let cursor = 0, effects = [], props = initial, timerId = 0, closed = false, lateWrites = 0;
  function effect(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((dep, at) => !Object.is(dep, slots[i][at]))) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } }
  const hooks = { ...React,
    useRef(value) { const i = cursor++; return slots[i] ||= { current: value }; },
    useState(value) { const i = cursor++; if (!(i in slots)) slots[i] = value; return [slots[i], update => { if (closed) lateWrites++; slots[i] = typeof update === 'function' ? update(slots[i]) : update; }]; },
    useEffect: effect, useLayoutEffect: effect,
  };
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { ...themeEnvironment, module, exports: module.exports, require: name => name === 'react' ? hooks : require(name), AbortController, setInterval: (fn, ms) => { assert.equal(ms, 10000); timers.set(++timerId, fn); return timerId; }, clearInterval: id => timers.delete(id) });
  const Component = module.exports.default;
  function render(next) { props = { ...props, ...next }; cursor = 0; effects = []; const tree = Component(props); effects.forEach(fn => fn()); return tree; }
  return { render, text: () => text(render()), all: type => nodes(render()).filter(node => node.type === type), tick: () => [...timers.values()].forEach(fn => fn()), timers, close: () => { closed = true; cleanups.forEach(fn => fn?.()); }, lateWrites: () => lateWrites };
}
const PRIVATE = [{ name: '乙线', status: 'idea', space: 'private', owner: 'backend', goal_head: 'g', next: 'n', kind: '', progress: { done: 0, total: 0, current_idx: null } }];
const WATCHES = [
  { id: 2, thread: '甲线', owner: 'backend', waiting_for: '旧的', fire_at: '2026-01-01T00:00:00.000Z', state: 'done', created_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-02T00:00:00.000Z', ended_why: 'fired', pending: false },
  { id: 1, thread: '乙线', owner: 'backend', waiting_for: '等一件事', fire_at: '2030-01-01T00:00:00.000Z', state: 'active', created_at: '2026-11-01T00:00:00.000Z', ended_at: null, ended_why: null, pending: false },
];
const recipients = [{ id: 'backend', name: '样张鼠' }];
const stopButton = h => h.all('button').find(node => node.props['aria-label']?.startsWith('停盯梢：'));
const OPEN = '/api/thread-watches?open=1';
const fake = (rows, path) => threadReads({ threads: rows, watches: rows }, path);
const isNames = path => path.includes('&thread=');
// 一次读的请求（BoardPrivate 一个；BoardWatches 活的和结束的两个同时发）共用一个 deferred，resolve 的是原始数据，回包照路径算。
function heldReads(requests, names = path => Promise.resolve(fake([], path))) {
  return path => {
    if (isNames(path)) return names(path);
    if (!path.includes('ended=1')) requests.push(deferred());
    return requests[requests.length - 1].promise.then(rows => fake(rows, path));
  };
}

test('private grouping is stable per owner, done last, unknown words unchanged', () => {
  const threads = [{ owner: 'a', name: 'done', status: 'done' }, { owner: 'b', name: 'b', status: 'idea' }, { owner: 'a', name: 'first', status: 'doing' }, { owner: 'a', name: 'second', status: 'idea' }];
  assert.deepEqual(groupPrivateThreads(threads).map(group => [group.owner, group.items.map(item => item.name)]), [['a', ['first', 'second', 'done']], ['b', ['b']]]);
  assert.equal(threads[0].name, 'done');
  assert.deepEqual(['idea', 'doing', 'done', 'unknown', 'toString'].map(privateStatus), ['新想法', '进行中', '完成', 'unknown', 'toString']);
});

test('watch ordering, all states/reasons, local timezone and unknown values', () => {
  const values = [WATCHES[0], WATCHES[1], { ...WATCHES[1], id: 3, state: 'firing', fire_at: '2029-01-01' }, { ...WATCHES[0], id: 4, state: 'stopped', ended_at: '2027-01-01' }];
  assert.deepEqual(sortWatches(values).map(item => item.id), [3, 1, 4, 2]);
  assert.deepEqual(values.map(isLiveWatch), [false, true, true, false]);
  for (const [state, label, note] of [['active', '正常', '还没到点'], ['firing', '到点了', '等窗口空'], ['done', '已响', ''], ['future', 'future', '']]) assert.deepEqual(watchStatus({ state }), { label, note });
  for (const [ended_why, note] of [['unwatched', '手动停的'], ['thread_done', '线做完了'], ['thread_archived', '线归档了'], ['thread_gone', '线没了'], ['future', 'future']]) assert.deepEqual(watchStatus({ state: 'stopped', ended_why }), { label: '已停', note });
  assert.equal(watchTime(new Date(2030, 0, 2, 3, 4).toISOString()), '01-02 03:04');
  assert.equal(watchTime('invalid'), '—');
});

test('private page goal column prefers goal_head, falls back to goal, then a dash', async () => {
  const base = { ...PRIVATE[0], goal_head: undefined };
  const rows = [{ ...base, name: '只有开头', goal_head: '开头字' }, { ...base, name: '两个都有', goal_head: '开头字2', goal: '完整字' }, { ...base, name: '只有全文', goal: '全文字' }, { ...base, name: '都没有' }];
  const h = mounted('BoardPrivate', { api: async path => fake(rows, path), recipients });
  h.render(); await flush();
  assert.match(h.text(), /只有开头目标开头字下一步/);
  assert.match(h.text(), /两个都有目标开头字2下一步/);
  assert.doesNotMatch(h.text(), /完整字/);
  assert.match(h.text(), /只有全文目标全文字下一步/);
  assert.match(h.text(), /都没有目标—下一步/);
  h.close();
});

test('private page renders actual contract payload, names, static rows, empty next and escaped external text', async () => {
  const paths = [];
  const h = mounted('BoardPrivate', { api: async path => { paths.push(path); return fake([...PRIVATE, { ...PRIVATE[0], name: '<img onerror=x>', next: '', status: 'done' }], path); }, recipients });
  h.render(); assert.match(h.text(), /正在读取私有线/); await flush();
  assert.match(h.text(), /样张鼠2 条新想法想法乙线目标g下一步n完成想法<img onerror=x>目标g下一步—/);
  assert.equal(h.all('button').length, 0);
  assert.match(renderToStaticMarkup(h.render()), /&lt;img onerror=x&gt;/);
  h.tick(); await flush(); assert.deepEqual(paths, ['/api/threads?space=private&limit=50', '/api/threads?space=private&limit=50']); h.close();
});

for (const [file, noun, errorText] of [['BoardPrivate', '私有线', '私有线读不到'], ['BoardWatches', '盯梢', '盯梢列表读不到']]) {
  test(`${file}: loading, empty, error, offline and recovery stay distinct; failure retains content`, async () => {
    let mode = 'empty';
    const h = mounted(file, { api: async path => {
      if (isNames(path)) return fake(PRIVATE, path);
      if (mode === 'error') throw new Error('HTTP 500');
      if (mode === 'offline') throw new Error('家里连不上');
      return fake(mode === 'empty' ? [] : file === 'BoardPrivate' ? PRIVATE : WATCHES, path);
    }, recipients });
    h.render(); assert.match(h.text(), new RegExp(`正在读取${noun}`)); await flush();
    assert.match(h.text(), new RegExp(`还没有${noun}`));
    mode = 'error'; h.tick(); await flush(); assert.match(h.text(), new RegExp(errorText)); assert.doesNotMatch(h.text(), new RegExp(`还没有${noun}`));
    mode = 'content'; h.tick(); await flush(); assert.match(h.text(), /乙线/); assert.doesNotMatch(h.text(), /读不到/);
    mode = 'error'; h.tick(); await flush(); assert.match(h.text(), /乙线/); assert.match(h.text(), new RegExp(errorText));
    mode = 'offline'; h.tick(); await flush(); assert.match(h.text(), /乙线/); assert.match(h.text(), new RegExp(file === 'BoardPrivate' ? '家里连不上' : errorText));
    if (file === 'BoardWatches') assert.doesNotMatch(h.text(), /家里连不上/);
    h.close();
  });

  test(`${file}: latest read wins; api switch hides old state immediately and invalidates old replies; unmount stops timer`, async () => {
    const requests = [];
    const h = mounted(file, { api: heldReads(requests), recipients });
    h.render(); h.tick(); requests[1].resolve(file === 'BoardPrivate' ? PRIVATE : WATCHES); await flush(); assert.match(h.text(), /乙线/);
    requests[0].reject(new Error('old error')); await flush(); assert.doesNotMatch(h.text(), /读不到/);
    h.tick();
    const fresh = [];
    const first = h.render({ api: heldReads(fresh) });
    assert.doesNotMatch(text(first), /乙线/);
    requests[2].resolve(file === 'BoardPrivate' ? PRIVATE : WATCHES); await flush(); assert.doesNotMatch(h.text(), /乙线/);
    fresh[0].resolve([]); await flush(); assert.match(h.text(), new RegExp(`还没有${noun}`));
    assert.equal(h.timers.size, 1); h.close(); assert.equal(h.timers.size, 0); assert.equal(h.lateWrites(), 0);
  });

  test(`${file}: read arriving after unmount never updates state`, async () => {
    const d = deferred(); const h = mounted(file, { api: () => d.promise });
    h.render(); h.close(); d.resolve([]); await flush(); assert.equal(h.lateWrites(), 0);
  });
}

test('first private offline read shows canonical offline panel and self-recovers', async () => {
  let offline = true;
  const h = mounted('BoardPrivate', { api: async path => { if (offline) throw new Error('家里连不上'); return fake(PRIVATE, path); } });
  h.render(); await flush(); assert.match(h.text(), /家里连不上我们家的线、单和地图都在服务器上/); assert.doesNotMatch(h.text(), /还没有私有线/);
  offline = false; h.tick(); await flush(); assert.match(h.text(), /乙线/); assert.doesNotMatch(h.text(), /家里连不上/); h.close();
});

test('watches render actual contract payload and names; private read failure removes only the badge', async () => {
  let fail = false, watches = WATCHES;
  const paths = [];
  const h = mounted('BoardWatches', { api: async path => { paths.push(path); if (isNames(path)) { if (fail) throw new Error('家里连不上'); return fake(PRIVATE, path); } return fake(watches, path); }, recipients });
  // 私有线标记照这一屏的线名读，要等盯梢读回、重画一次才发；这个假 React 不会自己重画。
  h.render(); await flush(); h.render(); await flush(); assert.match(h.text(), /样张鼠乙线私有线等一件事/); assert.match(h.text(), /已响/); assert.equal(h.all('button').length, 1);
  assert.deepEqual(paths, [OPEN, '/api/thread-watches?ended=1&limit=20', `/api/threads?space=private&thread=${encodeURIComponent('乙线')}&thread=${encodeURIComponent('甲线')}`]);
  fail = true; watches = [...WATCHES, { ...WATCHES[1], id: 3, thread: '丙线' }]; h.tick(); await flush(); h.render(); await flush();
  assert.match(h.text(), /乙线/); assert.match(h.text(), /丙线/); assert.doesNotMatch(h.text(), /私有线|读不到|家里连不上/); h.close();
});

for (const outcome of ['success', 'no_active_watch', 'failure']) test(`stop ${outcome}: encoded DELETE, lock, polling retention, authoritative refresh`, async () => {
  const d = deferred(), calls = []; let items = WATCHES.map(item => ({ ...item, thread: item.id === 1 ? '样张 · 乙/线' : item.thread }));
  const h = mounted('BoardWatches', { api: async (path, options) => {
    calls.push([path, options?.method]);
    if (options?.method === 'DELETE') return d.promise;
    return fake(isNames(path) ? [] : items, path);
  }, recipients });
  h.render(); await flush(); const button = stopButton(h); const pending = button.props.onClick(); button.props.onClick();
  assert.equal(calls.filter(([, method]) => method === 'DELETE').length, 1);
  assert.equal(calls.find(([, method]) => method === 'DELETE')[0], `/api/thread-watches/${encodeURIComponent('样张 · 乙/线')}`);
  assert.equal(stopButton(h).props.disabled, true);
  h.tick(); await flush(); assert.equal(stopButton(h).props.disabled, true);
  const reads = calls.filter(([path]) => path === OPEN).length;
  if (outcome === 'failure') d.reject(new Error('HTTP 500'));
  else {
    items = items.map(item => item.id === 1 ? { ...item, state: 'stopped', ended_why: 'unwatched', ended_at: '2030-01-01' } : item);
    if (outcome === 'success') d.resolve(items[1]); else d.reject(Object.assign(new Error('no_active_watch'), { status: 404 }));
  }
  await pending; await flush();
  if (outcome === 'failure') {
    assert.equal(calls.filter(([path]) => path === OPEN).length, reads);
    assert.match(h.text(), /停不掉，等下再试/); assert.match(h.text(), /样张 · 乙\/线/); assert.equal(stopButton(h).props.disabled, false);
    h.tick(); await flush(); assert.match(h.text(), /停不掉，等下再试/);
  } else {
    assert.equal(calls.filter(([path]) => path === OPEN).length, reads + 1);
    assert.equal(h.all('button').length, 0); assert.match(h.text(), /手动停的/);
    if (outcome === 'no_active_watch') { assert.match(h.text(), /它已经结束了/); assert.doesNotMatch(h.text(), /停不掉/); }
  }
  h.close();
});

for (const leave of ['unmount', 'device']) test(`pending stop continues but cannot write after ${leave}`, async () => {
  const d = deferred(); let oldReads = 0;
  const h = mounted('BoardWatches', { api: async (path, options) => {
    if (options?.method === 'DELETE') return d.promise;
    if (path === OPEN) oldReads++;
    return fake(isNames(path) ? [] : WATCHES, path);
  } });
  h.render(); await flush(); const pending = stopButton(h).props.onClick();
  if (leave === 'unmount') h.close(); else { h.render({ api: async path => fake(isNames(path) ? [] : WATCHES, path) }); await flush(); assert.equal(stopButton(h).props.disabled, false); }
  d.reject(new Error('late failure')); await pending; await flush(); assert.equal(oldReads, 1); assert.equal(h.lateWrites(), 0);
  if (leave === 'device') { assert.doesNotMatch(h.text(), /停不掉/); h.close(); }
});

for (const file of ['BoardPrivate', 'BoardWatches']) test(`${file}: older successful poll cannot overwrite a newer empty result`, async () => {
  const reads = [];
  const h = mounted(file, { api: heldReads(reads) });
  h.render(); h.tick(); reads[1].resolve([]); await flush();
  reads[0].resolve(file === 'BoardPrivate' ? PRIVATE : WATCHES); await flush();
  assert.doesNotMatch(h.text(), /乙线/); assert.match(h.text(), /还没有/); h.close();
});

test('firing is stoppable; private-list latest request wins separately from watch reads', async () => {
  const reads = [];
  let watches = [{ ...WATCHES[1], state: 'firing' }];
  const h = mounted('BoardWatches', { api: path => {
    if (isNames(path)) { const d = deferred(); reads.push(d); return d.promise.then(rows => fake(rows, path)); }
    return Promise.resolve(fake(watches, path));
  } });
  h.render(); await flush(); h.render();
  watches = [...watches, { ...WATCHES[1], id: 3, thread: '丙线' }]; h.tick(); await flush(); h.render();
  assert.equal(reads.length, 2);
  reads[1].resolve(PRIVATE); await flush(); assert.match(h.text(), /私有线/); assert.match(h.text(), /到点了等窗口空/); assert.ok(stopButton(h));
  reads[0].reject(new Error('stale')); await flush(); assert.match(h.text(), /私有线/); h.close();
});

for (const layer of ['private', 'watches']) test(`BoardPage ${layer}: ordered tabs and breadcrumb, asks poll, names once, no projects/threads/maps`, async () => {
  const calls = []; let failNames = false;
  const api = async path => { calls.push(path); if (path === '/api/asks') return { asks: [{}] }; if (path === '/api/asks/recipients') { if (failNames) throw Error('no names'); return { recipients }; } throw Error(`unexpected ${path}`); };
  const h = mounted('BoardPage', { api, route: { layer }, onRoute() {}, workspaces: [], agents: {}, sideWindows: [], queued: [], sideWindowWorkspaces: [], orders: [] });
  h.render(); await flush();
  const nav = nodes(h.render()).find(node => node.props.className?.split(' ').includes('board-nav'));
  assert.deepEqual(React.Children.toArray(nav.props.children).map(text), ['项目', '私有线', '盯梢', '设置']);
  assert.equal(text(nodes(h.render()).find(node => node.props.className === 'board-crumbs')), `项目›${layer === 'private' ? '私有线' : '盯梢'}`);
  const child = nodes(h.render()).find(node => node.type?.name === (layer === 'private' ? 'BoardPrivate' : 'BoardWatches'));
  assert.equal(child.props.api, api); assert.deepEqual(child.props.recipients, recipients);
  h.tick(); await flush(); assert.deepEqual(calls, ['/api/asks', '/api/asks/recipients', '/api/asks']);
  failNames = true; h.render({ api: path => api(path) }); await flush();
  const changed = nodes(h.render()).find(node => node.type?.name === child.type.name); assert.equal(changed.props.recipients, null);
  h.close(); assert.equal(h.timers.size, 0);
});

test('ended watches page by 20 behind the live ones, newest end first; private badges read by name in batches of at most 50', async () => {
  const at = minutes => new Date(Date.UTC(2026, 0, 1) + minutes * 60000).toISOString();
  const ended = Array.from({ length: 60 }, (_, i) => ({ ...WATCHES[0], id: 100 + i, thread: `w${i}`, waiting_for: `等 ${i}`, ended_at: at(60 - i) }));
  const data = { watches: [WATCHES[1], ...ended], threads: [{ ...PRIVATE[0], name: 'w59' }, { ...PRIVATE[0], name: 'w0' }] };
  const calls = [];
  const h = mounted('BoardWatches', { api: async path => { calls.push(path); return threadReads(data, path); }, recipients });
  const settle = async () => { for (let i = 0; i < 3; i++) { await flush(); h.render(); } };
  const rows = () => h.all('tr').filter(row => row.props.className?.startsWith('watch-row')).map(row => text(nodes(row).find(node => node.type === 'strong')));
  const pageEnd = () => { const more = nodes(h.render()).find(node => node.type?.name === 'PageMore'); return more && more.type(more.props); };
  const nameReads = () => calls.filter(path => path.includes('&thread='));
  h.render(); await settle();
  assert.deepEqual(rows(), ['乙线', ...ended.slice(0, 20).map(watch => watch.thread)], '活的在前，结束的按结束时刻倒序');
  assert.equal(pageEnd().props.moreText, '再看 20 条');
  pageEnd().props.onMore(); await settle();
  pageEnd().props.onMore(); await settle();
  assert.deepEqual(rows(), ['乙线', ...ended.map(watch => watch.thread)]);
  assert.equal(pageEnd(), null, '结束的读完了没有「再看」');
  assert.equal(calls.filter(path => path.startsWith('/api/thread-watches?ended=1&limit=20&cursor=')).length, 2);
  const batches = nameReads().slice(-2).map(path => new URLSearchParams(path.split('?')[1]));
  assert.deepEqual(batches.map(query => query.getAll('thread').length), [50, 11], '61 个名字分两批');
  for (const query of batches) { assert.equal(query.get('space'), 'private'); assert.equal(query.has('limit') || query.has('cursor'), false); }
  const badged = h.all('tr').filter(row => nodes(row).some(node => node.props?.className === 'watch-private-label')).map(row => text(nodes(row).find(node => node.type === 'strong')));
  assert.deepEqual(badged.sort(), ['w0', 'w59'], '第二批里的私有线也有标记');
  h.close();
});
