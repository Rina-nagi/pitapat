import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { load } from './board-test-harness.mjs';
import { threadCounts, threadReads, wholeReads } from './thread-reads-fake.mjs';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const codes = new Map();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];
const text = tree => ['string', 'number'].includes(typeof tree) ? String(tree) : React.Children.toArray(tree?.props?.children).map(text).join('');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function mounted(file, initial, environment = {}) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.md': 'text', '.css': 'empty' } }).outputFiles[0].text);
  const slots = [], timers = new Map(); let cursor = 0, effects = [], props = initial, nextTimer = 0;
  const hooks = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], update => { slots[i] = typeof update === 'function' ? update(slots[i]) : update; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; },
    useMemo(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || !deps || deps.some((value, index) => value !== prior.deps[index])) slots[i] = { deps, value: fn() }; return slots[i].value; },
    useEffect(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || !deps || deps.some((value, index) => value !== prior.deps[index])) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  }; hooks.useLayoutEffect = hooks.useEffect;
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { module, exports: module.exports, URL, Blob, AbortController, setTimeout, clearTimeout, setInterval: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; }, clearInterval: id => timers.delete(id), require: name => name === 'react' ? hooks : require(name), ...environment });
  return { exports: module.exports, timers, render(next, name = 'default') { if (next) props = next; cursor = 0; effects = []; const tree = module.exports[name](props); effects.forEach(fn => fn()); return tree; }, close() { for (const slot of slots) slot?.cleanup?.(); }, poll() { for (const timer of [...timers.values()]) { assert.equal(timer.ms, 10000); timer.fn(); } } };
}
const ask = { id: 'a', thread: '线甲', project: 'p', asked_by: 'one', text: '怎么选？', asked_at: '2026-01-01T00:00:00Z' };
const roster = [{ id: 'one', name: '小一' }, { id: 'two', name: '小二' }];
const boardProps = api => ({ api, crew: {}, active: true, kept: { tops: new WeakMap(), maps: new WeakMap() }, top: null, tab: 'pending', revision: 0, undelivered: {}, onTab() {}, onReply() {}, onOpenThread() {} });
const response = route => route === '/api/asks' ? { asks: [ask] } : route === '/api/asks/recipients' ? { recipients: roster } : route === '/api/projects' ? [{ id: 'p', name: '项目甲' }] : [];

test('Dashboard counts 3 / 0 / failed distinctly, polls only while home is visible', async t => {
  let payload = { asks: [ask, ask, ask] }, calls = 0;
  const props = { view: 'home', active: true, client: { api: async () => { calls++; if (payload instanceof Error) throw payload; return payload; } }, crew: {} };
  const h = mounted('../mobile/MobileDashboard.jsx', props); t.after(h.close);
  h.render(); await flush(); assert.match(text(h.render()), /3 件等你拍/);
  payload = { asks: [] }; h.poll(); await flush(); assert.match(text(h.render()), /没有等你拍的/);
  payload = Error('不通'); h.poll(); await flush(); assert.match(text(h.render()), /待拍板读不到/); assert.doesNotMatch(text(h.render()), /0 件|没有等你拍的/);
  const before = calls; h.render({ ...props, active: false }); h.poll(); await flush(); assert.equal(calls, before); assert.equal(h.timers.size, 0);
  h.render({ ...props, view: 'work', boardData: { revision: 0, undelivered: {} } }); h.poll(); assert.equal(calls, before);
});

test('read sequence rejects late successes and failures; hidden/unmounted stops and returns fresh', async t => {
  const requests = [], doc = new EventTarget(); doc.visibilityState = 'visible';
  const api = () => { const d = deferred(); requests.push(d); return d.promise; };
  const props = { api, path: '/api/asks', kind: 'asks', active: true, revision: 0, poll: true };
  const h = mounted('../mobile/useMobileBoardRead.js', props, { document: doc }); t.after(h.close);
  h.render(); h.poll(); requests[1].resolve({ asks: [ask] }); await flush(); assert.equal(h.render().data.length, 1);
  requests[0].resolve({ asks: [] }); await flush(); assert.equal(h.render().data.length, 1);
  h.poll(); h.poll(); requests[3].resolve({ asks: [ask, ask] }); await flush(); requests[2].reject(Error('旧错误')); await flush(); assert.equal(h.render().state, 'ok'); assert.equal(h.render().data.length, 2);
  doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange')); assert.equal(h.timers.size, 0); h.poll(); assert.equal(requests.length, 4);
  doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange')); assert.equal(requests.length, 5);
  h.close(); requests[4].resolve({ asks: [] }); await flush(); assert.equal(h.render().data.length, 2); assert.equal(h.timers.size, 0);
});

test('board keeps independent lists, official state words, public active main lines and API order', async t => {
  let fail = false;
  const threads = [{ name: '乙', kind: 'main', status: 'doing', project: 'unknown', holder: '手里', progress: { done: 1, total: 4, current_idx: 3 }, next: '再做', updated_at: '2026-01-02' }, { name: '甲', kind: 'main', status: 'idea', updated_at: '2026-01-01' }, { name: '分支', kind: 'branch', status: 'building' }, { name: '完成了', kind: 'main', status: 'done' }, { name: '私有', kind: 'main', status: 'building', space: 'private' }];
  const api = async route => { if (fail && route === '/api/asks') throw Error('失败'); return threadReads({ threads }, route) ?? response(route); };
  const props = boardProps(api), h = mounted('../mobile/MobileBoard.jsx', props); t.after(h.close);
  h.render(); await flush(); let tree = h.render(); assert.match(text(tree), /^项目待拍板 · 1线 · 2工单/);
  fail = true; h.poll(); await flush(); assert.match(text(h.render()), /待拍板读不到/);
  tree = h.render({ ...props, tab: 'threads' }); const cards = nodes(tree).filter(n => n.props.className === 'mobile-board-card mobile-thread-card');
  assert.equal(cards.length, 2); assert.match(text(cards[0]), /unknown · 手里施工中乙第 3 张 \/ 共 4 张25%下一步/); assert.match(text(cards[1]), /没归项目讨论中甲还没计划现在/);
  assert.doesNotMatch(text(tree), /分支|完成了|私有0/);
  const timers = h.timers.size; assert.equal(timers, 4); h.close(); assert.equal(h.timers.size, 0);
});

test('line tab pages open public mains by 50: two 「再看 50 条」 reach all 120 once each; a failed first-page poll loses none of them; a later poll puts a new line first', async t => {
  const threads = Array.from({ length: 120 }, (_, i) => ({ name: `主线 ${i}`, kind: 'main', status: i % 2 ? 'building' : 'discussing', project: 'p', updated_at: String(5000 - i) }));
  const calls = [];
  let fail = false;
  const api = async route => { calls.push(route); if (fail && route === '/api/threads?kind=main&status=building,discussing&limit=50') throw Error('500'); return threadReads({ threads }, route) ?? response(route); };
  const h = mounted('../mobile/MobileBoard.jsx', { ...boardProps(api), tab: 'threads' }); t.after(h.close);
  h.render(); await flush();
  const names = () => nodes(h.render()).filter(n => n.props.className === 'mobile-board-card mobile-thread-card').map(card => text(nodes(card).find(n => n.type === 'strong')));
  const pageEnd = () => { const more = nodes(h.render()).find(n => n.type?.name === 'PageMore'); return more && more.type(more.props); };
  assert.ok(calls.includes('/api/threads?kind=main&status=building,discussing&limit=50'));
  assert.equal(names().length, 50); assert.match(text(h.render()), /线 · 50\+/);
  assert.equal(pageEnd().props.moreText, '再看 50 条');
  pageEnd().props.onMore(); await flush(); h.render(); await flush();
  pageEnd().props.onMore(); await flush(); h.render(); await flush();
  assert.equal(names().length, 120); assert.equal(new Set(names()).size, 120); assert.equal(pageEnd(), null);
  assert.equal(calls.filter(route => route.startsWith('/api/threads?kind=main&status=building,discussing&limit=50&cursor=')).length, 2);
  fail = true; h.poll(); await flush(); assert.match(text(h.render()), /线读不到/);
  fail = false; h.poll(); await flush(); h.render(); await flush();
  assert.equal(names().length, 120, '首页读失败一次再恢复，翻出来的后两页还在');
  threads.push({ name: '新线', kind: 'main', status: 'building', project: 'p', updated_at: '9999' });
  h.poll(); await flush(); h.render(); await flush();
  assert.equal(names()[0], '新线'); assert.equal(names().length, 121); assert.equal(new Set(names()).size, 121);
});

test('offline preserves current data and recovers; failure and invalid payload are never empty', async t => {
  let mode = 'ok';
  const api = async route => { if (route === '/api/asks' && mode !== 'ok') { if (mode === 'invalid') return {}; throw Error(mode === 'offline' ? '家里连不上' : '错误'); } return response(route); };
  const h = mounted('../mobile/MobileBoard.jsx', boardProps(api)); t.after(h.close); h.render(); await flush();
  mode = 'offline'; h.poll(); await flush(); let tree = h.render(); assert.match(text(tree), /家里连不上/); assert.equal(nodes(tree).filter(n => n.type?.name === 'MobilePendingCard').length, 1);
  mode = 'ok'; h.poll(); await flush(); assert.doesNotMatch(text(h.render()), /家里连不上/);
  for (mode of ['error', 'invalid']) { h.poll(); await flush(); tree = h.render(); assert.match(text(tree), /待拍板读不到/); assert.doesNotMatch(text(tree), /没有等你拍的事/); }
});

test('thread details use planView, discussion card, blockers and waiting-to-finish; only open main lines get the chat actions', async t => {
  let detail = { name: '线甲', kind: 'main', status: 'building', next: '下一步的字', blocked_by: '合同', progress: { done: 3, total: 3, current_idx: 2 }, plan: [{ idx: 1, text: '手动', done: true }, { idx: 2, text: '挂单', order_id: 'EX-1', done: true }, { idx: 3, text: '未挂' }], orders: [{ id: 'EX-1', status: 'accepted' }], asks: [ask], settled: '讨论结论', discussion_log_count: 2, branches: [{ name: '分支甲', status: 'building' }], log: [{ date: '2026-11-01', who: '小一', what: '开始了' }] };
  const api = async () => detail;
  const crew = { workspaces: [], agents: [], sideWindows: [], refreshSideWindows() {} };
  const props = { api, name: '线甲', active: true, revision: 0, projects: [], recipients: roster, undelivered: {}, onReply() {}, crew };
  const h = mounted('../mobile/MobileBoardThread.jsx', props); t.after(h.close); h.render(); await flush(); let tree = h.render();
  assert.match(text(tree), /卡住等结题/); assert.match(text(tree), /卡在：合同/); assert.match(text(tree), /已合 3 \/ 共 3 项 · 现在：第 2 项 · EX-1/);
  assert.match(text(tree), /手勾 · 已完成/); assert.match(text(tree), /EX-1 · /); assert.match(text(tree), /还没开单/);
  const card = nodes(tree).find(n => n.type?.name === 'ThreadDiscussionCard'); assert.equal(card.props.thread.discussion_log_count, 2);
  assert.equal(nodes(tree).filter(n => n.type?.name === 'MobilePendingCard').length, 1);
  const actions = nodes(tree).filter(n => n.type?.name === 'BoardThreadActions');
  assert.equal(actions.length, 1); assert.equal(actions[0].props.thread.name, '线甲'); assert.equal(actions[0].props.sideWindows, crew.sideWindows);
  assert.deepEqual([actions[0].props.rereadable, actions[0].props.retryable, actions[0].props.deskHint], [true, true, true]);
  assert.equal(nodes(tree).some(n => n.type === 'button' || (n.type?.name === 'Button' && /升格/.test(text(n)))), false);
  for (const closed of [{ kind: 'branch' }, { status: 'done' }, { archived: true }]) {
    detail = { ...detail, ...closed }; h.poll(); await flush(); assert.equal(nodes(h.render()).some(n => n.type?.name === 'BoardThreadActions'), false, JSON.stringify(closed));
  }
  detail = { ...detail, kind: 'main', status: 'building', archived: false };
  detail = { ...detail, status: 'discussing', next: '定了一个方向' }; h.poll(); await flush(); tree = h.render(); assert.match(text(tree), /现在：定了一个方向/); assert.match(text(tree), /讨论日志/); assert.equal(nodes(tree).filter(n => n.type?.name === 'MobilePendingCard').length, 1);
  detail = { ...detail, asks: undefined }; h.poll(); await flush(); assert.match(text(h.render()), /待拍板读不到/);
});

test('switching a line never shows old detail; missing/archived disappear, offline alone retains it', async t => {
  const pending = deferred(); let mode = 'ok';
  const api = async route => { if (route.endsWith('%E4%B9%99')) return pending.promise; if (mode === 'missing') throw Object.assign(Error('not found'), { status: 404 }); if (mode === 'offline') throw Error('家里连不上'); return { name: '甲', archived: mode === 'archived', asks: [] }; };
  const props = { api, name: '甲', active: true, revision: 0, projects: [], recipients: [], undelivered: {}, crew: { sideWindows: [] } };
  const h = mounted('../mobile/MobileBoardThread.jsx', props); t.after(h.close); h.render(); await flush(); assert.match(text(h.render()), /甲/);
  mode = 'offline'; h.poll(); await flush(); assert.match(text(h.render()), /家里连不上.*甲/);
  mode = 'missing'; h.poll(); await flush(); assert.match(text(h.render()), /这条线读不到/); assert.doesNotMatch(text(h.render()), /甲/);
  mode = 'archived'; h.poll(); await flush(); assert.match(text(h.render()), /这条线读不到/);
  mode = 'ok'; h.poll(); await flush(); const tree = h.render({ ...props, name: '乙' }); assert.match(text(tree), /正在读取这条线/); assert.doesNotMatch(text(tree), /甲/);
});

test('a delayed old thread cannot mask the newly selected mobile thread', async t => {
  const old = deferred(), selected = deferred(), signals = [];
  const api = (route, { signal }) => { signals.push(signal); return route.endsWith('old') ? old.promise : selected.promise; };
  const props = { api, name: 'old', active: true, revision: 0, projects: [], recipients: [], undelivered: {}, onReply() {}, crew: { sideWindows: [] } };
  const h = mounted('../mobile/MobileBoardThread.jsx', props); t.after(h.close);
  h.render(); h.render({ ...props, name: 'new' });
  assert.equal(signals[0].aborted, true);
  selected.resolve({ name: 'new', next: '新线下一步', asks: [] });
  await flush(); assert.match(text(h.render()), /新线下一步/);
  old.resolve({ name: 'old', next: '旧线下一步', asks: [] });
  await flush(); assert.match(text(h.render()), /新线下一步/); assert.doesNotMatch(text(h.render()), /旧线下一步/);
});

test('four board tabs switch by name; projects, orders and the map layer get the phone-only props', async t => {
  const tabs = [], opened = [], onOpenOrder = id => opened.push(id), onOpenThread = () => {};
  const threads = [{ name: '在地图上', kind: 'main', status: 'building', project: 'p', map_item: 12 }, { name: '归档了', kind: 'main', status: 'building', project: 'p', archived: true }, { name: '别的项目', kind: 'main', status: 'building', project: 'q' }];
  const api = async route => threadReads({ threads }, route) ?? response(route);
  const crew = { orderRows: {}, workspaces: [], agents: {}, avatars: {}, sideWindows: [], sideWindowQueued: [] };
  const props = { ...boardProps(api), crew, tab: 'projects', onTab: tab => tabs.push(tab), onOpenOrder, onOpenThread, onOpenMap() {} };
  const h = mounted('../mobile/MobileBoard.jsx', props); t.after(h.close);
  h.render(); await flush();
  let tree = h.render();
  const segments = nodes(tree).filter(node => node.props?.['aria-pressed'] !== undefined);
  assert.deepEqual(segments.map(node => text(node).split(' · ')[0]), ['项目', '待拍板', '线', '工单']);
  assert.deepEqual(segments.map(node => node.props['aria-pressed']), [true, false, false, false]);
  segments.forEach(node => node.props.onClick());
  assert.deepEqual(tabs, ['projects', 'pending', 'threads', 'orders']);
  const projectsTab = nodes(tree).find(node => node.type?.name === 'MobileBoardProjects');
  assert.equal(projectsTab.props.crew, crew); assert.equal(projectsTab.props.onOpenThread, onOpenThread);
  assert.equal(nodes(tree).some(node => node.type?.name === 'InspectorOrders'), false);

  tree = h.render({ ...props, tab: 'orders' });
  const orders = nodes(tree).find(node => node.type?.name === 'InspectorOrders');
  assert.equal(orders.props.onOpen, onOpenOrder); assert.equal(orders.props.statusPanels, true);
  assert.equal(orders.props.onSaveAvatar, undefined, 'no avatar changes from the phone');
  assert.equal(nodes(tree).some(node => node.type?.name === 'MobileBoardProjects'), false);

  tree = h.render({ ...props, top: { kind: 'map', project: 'p', name: '项目甲', item: '12' } }); await flush(); tree = h.render();
  const layer = nodes(tree).find(node => node.type?.name === 'BoardMapLayer'), map = nodes(layer.type(layer.props)).find(node => node.type?.name === 'BoardMap');
  assert.deepEqual({ ...map.props.project }, { id: 'p', name: '项目甲' }); assert.equal(map.props.focus, '12'); assert.equal(map.props.onOpenThread, onOpenThread);
  assert.equal('threads' in map.props, false, 'the map reads its own layers');
  assert.equal(nodes(tree).some(node => node.props?.['aria-pressed'] !== undefined), false, 'the map layer has no tabs');
});

test('projects tab: open project cards only, public building lines, readonly discovery, card opens the map, the three cells route', async t => {
  const doc = new EventTarget(); doc.visibilityState = 'visible';
  const calls = [], routed = [], maps = [], scrolled = [];
  const trees = { p: { progress: { done: 0, total: 1 }, items: [{ id: 1, text: '一项' }] }, broken: { items: [] } };
  const api = async route => { calls.push(route); if (route === '/api/maps/broken?root=1') throw Error('坏了'); return threadReads({ maps: trees }, route); };
  const list = [{ id: 'p', name: '项目甲' }, { id: 'broken', name: '地图坏了' }, { id: 'old', name: '旧项目', archived: true }];
  const threads = [{ name: '公共施工', kind: 'main', status: 'building', project: 'p' }, { name: '私有施工', kind: 'main', status: 'building', project: 'p', space: 'private' },
    { name: '讨论', kind: 'main', status: 'idea', project: 'p' }, { name: '旧项目里的', kind: 'main', status: 'building', project: 'old' }];
  const ok = data => ({ state: 'ok', data, reload() {} });
  const props = { api, active: true, asks: ok([ask]), counts: ok(threadCounts(threads)), projects: ok(list), crew: { sideWindowQueued: [], workspaces: [] },
    onTab: tab => routed.push(tab), onOpenMap: (id, name) => maps.push([id, name]), onOpenThread() {} };
  const h = mounted('../mobile/MobileBoardProjects.jsx', props, { document: doc }); t.after(h.close);
  h.render(); await flush();
  let tree = h.render();
  assert.deepEqual(calls, ['/api/maps/p?root=1', '/api/maps/broken?root=1'], 'one root read per open project');
  const board = nodes(tree).find(node => node.type?.name === 'BoardProjects');
  assert.deepEqual(board.props.cards.map(card => [card.project.id, card.hasMap, card.mapFailed]), [['p', true, false], ['broken', false, true]]);
  assert.deepEqual({ ...board.props.totals }, { active: 1, activeProjects: 1, ungroupedLines: 0 });
  assert.equal(board.props.pendingCount, 1);
  assert.deepEqual({ ...board.props.discovery }, { mode: 'readonly' });
  for (const key of ['onEdit', 'onAdd', 'ungrouped', 'onOpenUngrouped', 'onArchive']) assert.equal(board.props[key], undefined, key);
  const active = nodes(tree).find(node => node.type?.name === 'BoardActiveLines').props;
  assert.equal(active.total, 1); assert.equal(active.api, api); assert.equal(active.projects, list);
  board.props.onOpenProject('broken');
  assert.deepEqual(maps, [['broken', '地图坏了']]);
  for (const node of nodes(tree).filter(node => node.props?.ref)) node.props.ref.current = { scrollIntoView: options => scrolled.push([node.props.children.type.name, options.block]) };
  board.props.onRoute({ layer: 'pending' }); board.props.onRoute({ layer: 'active' }); board.props.onRoute({ layer: 'queued' });
  assert.deepEqual(routed, ['pending']);
  assert.deepEqual(scrolled, [['BoardActiveLines', 'start'], ['BoardQueuedWindows', 'start']]);
  h.poll(); await flush();
  assert.deepEqual(calls.slice(2), ['/api/maps/p?root=1', '/api/maps/broken?root=1'], 'polls the roots every ten seconds while open');
  h.close(); assert.equal(h.timers.size, 0, 'leaving stops the poll');
});

test('phone board tabs, project bar and thread detail read nothing whole', async t => {
  const calls = [];
  const data = { threads: [{ name: '在地图上', kind: 'main', status: 'building', project: 'p', map_item: 1, updated_at: '2' }, { name: '讨论', kind: 'main', status: 'idea', project: 'p', updated_at: '1' }],
    maps: { p: { progress: { done: 0, total: 1 }, items: [{ id: 1, text: '一项', threads: [{ name: '在地图上' }] }] } } };
  const api = async route => { calls.push(route); return route === `/api/threads/${encodeURIComponent('在地图上')}` ? { ...data.threads[0], plan: [], asks: [] } : threadReads(data, route) ?? response(route); };
  const crew = { orderRows: {}, workspaces: [], agents: {}, avatars: {}, sideWindows: [], sideWindowQueued: [] };
  const props = { ...boardProps(api), crew, onOpenMap() {}, onOpenOrder() {} };
  const h = mounted('../mobile/MobileBoard.jsx', { ...props, tab: 'projects' }); t.after(h.close);
  for (const tab of ['projects', 'pending', 'threads']) { h.render({ ...props, tab }); await flush(); h.poll(); await flush(); }
  const projects = nodes(h.render({ ...props, tab: 'projects' })).find(node => node.type?.name === 'MobileBoardProjects').props;
  const doc = new EventTarget(); doc.visibilityState = 'visible';
  const bar = mounted('../mobile/MobileBoardProjects.jsx', projects, { document: doc }); t.after(bar.close); bar.render(); await flush();
  const detail = mounted('../mobile/MobileBoardThread.jsx', { api, name: '在地图上', active: true, revision: 0, projects: [{ id: 'p', name: '项目甲' }], recipients: roster, undelivered: {}, crew }); t.after(detail.close);
  detail.render(); await flush(); detail.render(); await flush();
  assert.ok(calls.includes('/api/maps/p?root=1'), '项目栏真读了地图');
  // 这个假 React 不展开子组件：线详情的地图项字由 MapLink 走共用的 useMapItemText 读（只读 ?item=，board.test 钉着），这里只核它接上了这条线的那一项。
  const link = nodes(detail.render()).find(node => node.type?.name === 'MapLink');
  assert.deepEqual([link?.props.detail.project, link?.props.detail.map_item], ['p', 1]);
  assert.deepEqual(wholeReads(calls), []);
});

test('pending cards show reply, cc, supplemental action, undelivered and escape external text', () => {
  const h = mounted('../mobile/MobilePendingCard.jsx', { ask: { ...ask, text: '<img onerror=evil>', state: 'replied', reply: { to: 'one', cc: ['two'], text: '选这个' } }, recipients: roster, missed: ['two'], submit: { isPending: () => false }, onReply() {}, onOpenThread() {} });
  const tree = h.render(); assert.match(text(tree), /回过了 · 等 小一 收/); assert.match(text(tree), /回给 小一 · 抄送 小二选这个/); assert.match(text(tree), /没递到：小二/); assert.match(text(tree), /补充回复/);
  const html = renderToStaticMarkup(tree); assert.ok(html.includes('&lt;img onerror=evil&gt;')); assert.ok(!html.includes('<img onerror'));
});

function replyHarness(api, askedBy = 'one', saved) {
  const { createAskReplyDraft } = load('board/useAskReply.js', '*');
  const owner = mounted('../src/useSubmit.js');
  const submit = owner.render(undefined, 'useSubmitEach');
  let draft = saved || createAskReplyDraft(), sent = [], conflicts = 0;
  const props = () => ({ api, submit, active: true, ask: { ...ask, asked_by: askedBy }, draft, setDraft: fn => { draft = fn(draft); }, onBack() {}, onSent: (...args) => sent.push(args), onConflict: () => conflicts++ });
  const h = mounted('../mobile/MobileAskReply.jsx', props());
  const close = h.close;
  h.close = () => { close(); owner.close(); };
  return { h, render: () => h.render(props()), draft: () => draft, sent, conflicts: () => conflicts,
    field: id => nodes(h.render(props())).find(n => n.props.id === id),
    send: () => nodes(h.render(props())).find(n => n.type === 'form').props.onSubmit({ preventDefault() {} }),
  };
}

test('mobile shares desktop reply hook, chooses only roster member and guards blank/synchronous double send', async t => {
  for (const file of ['../mobile/MobileAskReply.jsx', '../src/board/AskReplyDialog.jsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /useAskReply\(/);
    assert.match(source, /from ['"](?:\.\/|\.\.\/src\/board\/)useAskReply\.js['"]/);
    assert.doesNotMatch(source, /method:\s*['"]POST['"]/);
  }
  const pending = deferred(), calls = [];
  const api = async (route, options) => {
    if (route === '/api/asks/recipients') return { recipients: roster };
    assert.equal(route, '/api/asks/a/reply'); assert.equal(options?.method, 'POST');
    calls.push(options); return pending.promise;
  };
  const r = replyHarness(api); t.after(r.h.close); r.render(); await flush(); r.render(); assert.equal(r.draft().to, 'one');
  r.send(); assert.equal(calls.length, 0); r.field('mobile-reply-text').props.onChange({ target: { value: '  我选这个  ' } });
  const send = nodes(r.render()).find(n => n.type === 'form').props.onSubmit; send({ preventDefault() {} }); send({ preventDefault() {} }); assert.equal(calls.length, 1); assert.equal(calls[0].body.text, '我选这个');
  pending.resolve({ undelivered: ['two'] }); await flush(); assert.equal(r.sent.length, 1); assert.deepEqual([...r.sent[0][1]], ['two']); assert.equal(r.draft().text, '');
  const outsider = replyHarness(api, 'outside'); t.after(outsider.h.close); outsider.render(); await flush(); outsider.render(); assert.equal(outsider.draft().to, '');
});

test('reply failure preserves text verbatim and 409 refreshes; leaving/reentering keeps draft and success clears', async t => {
  let fail = true;
  const api = async (route, options) => {
    if (route === '/api/asks/recipients') return { recipients: roster };
    assert.equal(route, '/api/asks/a/reply'); assert.equal(options?.method, 'POST');
    if (fail) throw Object.assign(Error('这件已经收了，原话'), { status: 409 });
    return {};
  };
  const r = replyHarness(api); r.render(); await flush(); r.render(); r.field('mobile-reply-text').props.onChange({ target: { value: '留下这些字' } }); await r.send(); await flush();
  assert.equal(r.draft().text, '留下这些字'); assert.match(text(r.render()), /这件已经收了，原话/); assert.equal(r.conflicts(), 1); assert.equal(r.sent.length, 0);
  const saved = r.draft(); r.h.close(); const again = replyHarness(api, 'one', saved); t.after(again.h.close); again.render(); await flush(); assert.equal(again.field('mobile-reply-text').props.value, '留下这些字');
  fail = false; await again.send(); await flush(); assert.equal(again.draft().text, ''); assert.equal(again.sent.length, 1);
});
