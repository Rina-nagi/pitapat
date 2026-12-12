import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlNodes as nodes } from './control-fixture.mjs';
import { overlayFixture } from './overlay-fixture.mjs';
import { threadCounts, threadReads, wholeReads } from './thread-reads-fake.mjs';

const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), codes = new Map();
function load(file, name = 'default', hooks = React, env = {}) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text);
  const module = { exports: {} }; vm.runInNewContext(codes.get(file), { module, exports: module.exports, require: name => name === 'react' ? hooks : require(name), AbortController, setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {}, ...env }); return name === '*' ? module.exports : module.exports[name];
}
const text = tree => typeof tree === 'string' || typeof tree === 'number' ? String(tree) : React.Children.toArray(tree?.props?.children).map(text).join('');
const hasClass = (node, name) => node.props.className?.split(/\s+/).includes(name);
// 按需读一层接一层（计数→根层→展开层→计划），一轮宏任务把排着的微任务都跑完，不数层数。
const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
const openMap = (h, label) => h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes(label)).props.onClick();
const mapView = async (h, label) => {
  h.all('button').find(n => n.props['aria-pressed'] !== undefined && text(n) === label).props.onClick();
  h.render(); await flush();
};
// vm realm 的对象和测试 realm 不同原型，deepEqual 前过一遍 JSON。
const j = value => JSON.parse(JSON.stringify(value));
// 这几个子组件展开来渲染（自己的 hook 各占一格），别的子组件照旧只留元素。
const expanded = ['BoardThread', 'BoardPending', 'BoardMap', 'UngroupedThreads', 'MapThreadTab', 'ThreadLog', 'MapReadError', 'BoardOffline', 'BoardLayerError', 'BoardReadProblem'];
function mounted(file, initial, name, env) {
  const root = { slots: [], cleanup: [], cursor: 0 }, children = new Map();
  let context = root, effects = [], props = initial;
  function effect(fn, deps) {
    const frame = context, i = frame.cursor++;
    if (!frame.slots[i] || deps.some((dep, at) => !Object.is(dep, frame.slots[i][at]))) {
      frame.slots[i] = deps;
      effects.push(() => { frame.cleanup[i]?.(); frame.cleanup[i] = fn(); });
    }
  }
  const hooks = { ...React,
    useRef(value) { const i = context.cursor++; return context.slots[i] ||= { current: value }; },
    useState(value) { const frame = context, i = frame.cursor++; if (!(i in frame.slots)) frame.slots[i] = typeof value === 'function' ? value() : value; return [frame.slots[i], update => frame.slots[i] = typeof update === 'function' ? update(frame.slots[i]) : update]; },
    useEffect: effect, useLayoutEffect: effect,
  };
  function expandDetail(node, seen) {
    if (Array.isArray(node)) return node.map(child => expandDetail(child, seen));
    if (!React.isValidElement(node)) return node;
    if (expanded.includes(node.type?.name)) {
      const key = node.key || node.props.detail?.name || node.type.name;
      seen.add(key);
      if (!children.has(key)) children.set(key, { slots: [], cleanup: [], cursor: 0 });
      const parent = context;
      context = children.get(key); context.cursor = 0;
      const result = node.type(node.props);
      context = parent;
      return expandDetail(result, seen);
    }
    if (node.props.children === undefined) return node;
    const contents = expandDetail(node.props.children, seen);
    return Array.isArray(contents) ? React.cloneElement(node, undefined, ...contents) : React.cloneElement(node, undefined, contents);
  }
  const overlays = overlayFixture(hooks, effect => effects.push(effect), env);
  const Component = load(file, name, overlays.react, overlays.environment);
  function render(next) {
    props = { ...props, ...next }; context = root; root.cursor = 0; effects = [];
    const seen = new Set(), tree = overlays.render(expandDetail(Component(props), seen));
    for (const [key, frame] of children) if (!seen.has(key)) { frame.cleanup.forEach(fn => fn?.()); children.delete(key); }
    for (const node of nodes(tree)) if (node.props?.ref) node.props.ref.current ||= { style: {}, scrollHeight: 24, selectionStart: 0, selectionEnd: 0, click() { this.clicked = true; }, scrollIntoView(options) { this.scrolledTo = options; } };
    effects.forEach(fn => fn()); return tree;
  }
  return { render, close: () => { for (const frame of [root, ...children.values()]) frame.cleanup.forEach(fn => fn?.()); overlays.close(); }, node: type => nodes(render()).find(n => n.type === type), all: type => nodes(render()).filter(n => n.type === type) };
}

const {
  percent, stepText, planOrdersText, projectCard,
  pendingOverview, planView,
} = load('board/board-data.js', '*');
const { askedAgo } = load('board/asked-ago.js', '*');
const { askerName, askRecipients, askReplyTarget, askWindowName } = load('board/ask-names.js', '*');

const PROJECTS = [{ id: 'shell', name: '壳子' }, { id: 'chef', name: '鼠鼠大厨' }];
const THREADS = [
  { name: '压缩与换窗', project: 'shell', kind: 'main', status: 'doing', holder: 'fixture-holder', next: '交线框', needs_human: '收了的副窗要不要留在窗口列表？\n手机首版同步什么？', progress: { done: 5, total: 7, current_idx: 6 } },
  { name: '表情包', project: 'chef', kind: 'main', status: 'idea', holder: '', needs_human: '', progress: { done: 0, total: 0 } },
  { name: '<img onerror=alert(1) src=x>', project: 'shell', kind: 'main', status: 'doing', holder: 'fixture-heng', needs_human: '', progress: { done: 1, total: 2, current_idx: 2 } },
];
// 待拍板 fixture：一件带换行（件数仍是 1）、一件 replied、一件 asked_at_estimated。
// asked_at 用固定时刻，askedAgo 的 now 由测试传入，保证档位断言不受跑测试的时刻影响。
const ASKS = [
  { id: 3, thread: '表情包', project: 'chef', text: '菜谱线按章节还是按菜系分？', asked_by: 'server-mouse', asked_at: '2026-10-15T09:00:00+08:00', asked_at_estimated: true, order_id: null, state: 'replied', reply: { to: 'server-mouse', cc: ['fixture-heng'], text: '按菜系分。', at: '2026-10-21T10:00:00+08:00' }, closed: null },
  { id: 1, thread: '压缩与换窗', project: 'shell', text: '收了的副窗要不要留在窗口列表？', asked_by: 'fixture-heng', asked_at: '2026-10-20T08:00:00+08:00', asked_at_estimated: false, order_id: null, state: 'open', reply: null, closed: null },
  { id: 2, thread: '压缩与换窗', project: 'shell', text: '手机首版同步什么？\n第二行还是同一件', asked_by: 'fixture-holder', asked_at: '2026-10-21T09:00:00+08:00', asked_at_estimated: false, order_id: null, state: 'open', reply: null, closed: null },
];
const RECIPIENTS = [
  { id: 'fixture-heng', name: '甲鼠' },
  { id: 'fixture-holder', name: '持' },
  { id: 'server-mouse', name: '服务器鼠' },
];
const MAP_TREE = {
  project: 'shell', progress: { done: 42, total: 62 },
  items: [
    { id: 1, text: '一、安装与登录', done: true, threads: [], children: [
      { id: 11, text: '装壳子', done: true, threads: [], children: [] },
      { id: 12, text: '登录', done: true, threads: [], children: [] },
    ] },
    { id: 2, text: '五、施工队', done: false, threads: [], children: [
      { id: 21, text: '5.4 副窗和线程', done: false, threads: [
        { name: '压缩与换窗', status: 'doing', holder: 'fixture-holder', progress: { done: 5, total: 7, current_idx: 6 } },
      ], children: [] },
      { id: 22, text: '已完成项', done: true, threads: [], children: [] },
    ] },
  ],
};
// 真三层：root → middle → leaf，线挂 leaf 上；root 自己也挂一条（R1-1 的「根项挂线被跳过」）
const THREE_LEVEL_TREE = {
  project: 'shell', progress: { done: 1, total: 3 },
  items: [
    { id: 1, text: '大类', done: false, threads: [
      { name: '根项自己的线', status: 'doing', holder: 'fixture-holder', progress: { done: 1, total: 2, current_idx: 2 } },
    ], children: [
      { id: 2, text: '小类', done: false, threads: [], children: [
        { id: 3, text: '细分', done: false, threads: [
          { name: '细分上的线', status: 'doing', holder: 'fixture-heng', progress: { done: 0, total: 1, current_idx: 1 } },
        ], children: [] },
      ] },
    ] },
  ],
};
const EMPTY_MAP = { progress: { done: 0, total: 0 }, items: [] };
const MAPS = { shell: MAP_TREE, chef: EMPTY_MAP };
// 项目表、问话这些共用假后台不管的先认（extra 里给的优先），线、地图、盯梢交给它按新读法回。
function homeApi(data = {}, extra = {}) {
  const home = { threads: THREADS, maps: MAPS, ...data };
  return async path => {
    if (Object.hasOwn(extra, path)) return typeof extra[path] === 'function' ? extra[path]() : extra[path];
    if (path === '/api/projects') return PROJECTS;
    if (path === '/api/asks') return { asks: ASKS };
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    const shared = threadReads(home, path);
    if (shared === undefined) throw new Error(`unexpected ${path}`);
    return shared;
  };
}
const rootOf = tree => ({ ok: true, root: { project: tree.project, progress: tree.progress, has_items: tree.items.length > 0 } });
const isPlanRead = path => path.startsWith('/api/threads/') && path.endsWith('?part=plan');
function mapApi(tree, calls = [], data = {}) {
  const home = homeApi({ maps: { shell: tree, chef: EMPTY_MAP }, ...data });
  return async path => { calls.push(path); return home(path); };
}

test('percent/stepText/planOrdersText compute from backend data only', () => {
  assert.equal(percent({ done: 5, total: 7 }), 71);
  assert.equal(percent(null), 0);
  assert.equal(stepText({ done: 5, total: 7, current_idx: 6 }), '第 6 张 / 共 7 张');
  assert.equal(stepText({ done: 7, total: 7, current_idx: null }), '共 7 张 · 全做完');
  assert.equal(stepText({ done: 0, total: 0 }), '还没计划');
  assert.equal(planOrdersText([{ idx: 1, done: true, text: '甲', order: 'APP-255', order_id: 'APP-255' }, { idx: 2, done: false, text: '乙', order: 'APP-256', order_id: 'APP-256' }]), '计划：APP-255 / APP-256');
  assert.equal(planOrdersText([{ idx: 1, done: false, text: '键盘', order: 'APP-1173', order_id: '' }]), '计划：APP-1173', '家里回包只有字符串 order 也认得出单号');
  assert.equal(planOrdersText([{ idx: 1, done: false, text: '手写的项', order: '', order_id: '' }]), '还没计划');
});

test('askedAgo: 四档取整往下 + estimated 加「约」+ 每次重画重算', () => {
  const now = Date.parse('2026-10-22T12:00:00+08:00');
  assert.equal(askedAgo('2026-10-22T11:59:30+08:00', false, now), '刚刚');
  assert.equal(askedAgo('2026-10-22T11:24:00+08:00', false, now), '36 分钟');
  assert.equal(askedAgo('2026-10-22T09:00:00+08:00', false, now), '3 小时');
  assert.equal(askedAgo('2026-10-15T09:00:00+08:00', false, now), '7 天');
  assert.equal(askedAgo('2026-10-15T09:00:00+08:00', true, now), '约 7 天');
  assert.equal(askedAgo('不是时间', false, now), '—', '解析不了不编造');
});

test('回信名单：提问那扇不在名单里（收起的副窗）时用问话自带的 asker 补上，默认选它、显示鼠名', () => {
  const ask = { asked_by: 'side-1', asker: { window: 'side-1', name: '甲鼠 · 线一' } };
  const awakeOnly = RECIPIENTS.filter(row => row.id !== 'side-1');
  assert.equal(askReplyTarget(ask, awakeOnly), 'side-1');
  assert.ok(askRecipients(ask, awakeOnly).some(row => row.id === 'side-1'));
  assert.equal(askWindowName(ask, 'side-1', awakeOnly), '甲鼠 · 线一');
  const listed = [...awakeOnly, { id: 'side-1', name: '名单里的名字' }];
  assert.deepEqual(askRecipients(ask, listed), listed, '名单里有它就照名单');
  assert.equal(askRecipients(ask, null), null, '名单读不到照旧读不到');
});

test('askerName: 名单里换 name，对不上/名单读不到照原样', () => {
  assert.equal(askerName('fixture-heng', RECIPIENTS), '甲鼠');
  assert.equal(askerName('server-mouse', RECIPIENTS), '服务器鼠');
  assert.equal(askerName('deleted-window', RECIPIENTS), 'deleted-window', '名单里没有的照原样');
  assert.equal(askerName('fixture-heng', null), 'fixture-heng', '名单读不到也照原样，⛔ 编');
});

test('R1-2 planView: 计划顺序＝plan 的 idx 顺序；没挂单的项不丢；done 用 item.done；当前＝current_idx；orders 只补标题状态', () => {
  const detail = {
    name: '乱序线',
    plan: [
      { idx: 1, text: '第二张先开', order_id: 'APP-2', done: true },
      { idx: 2, text: '第一张后开', order_id: 'APP-1', done: false },
      { idx: 3, text: '还没开单的项', done: false },
    ],
    orders: [
      { id: 'APP-1', title: '先创建的', status: 'accepted', n: 1 },
      { id: 'APP-2', title: '后创建的', status: 'in_progress', n: 2 },
    ],
    progress: { done: 1, total: 3, current_idx: 2 },
  };
  const view = planView(detail);
  assert.deepEqual(view.items.map(item => item.seq), [1, 2, 3], '按计划 idx 顺序，⛔ 拿 orders 的创建顺序顶替');
  assert.equal(view.items[0].orderId, 'APP-2');
  assert.equal(view.items[0].title, '后创建的', 'orders 只用来补标题和状态');
  assert.equal(view.items[0].done, true, 'done 原样用后台的 item.done（accepted 也算由后台判）');
  assert.equal(view.items[2].orderId, '', '没挂单的计划项也在，⛔ 丢');
  assert.equal(view.items[2].done, false);
  assert.equal(view.current.orderId, 'APP-1', '当前项看 current_idx，⛔ 自己取首个未完成订单');
  assert.equal(view.progress.current_idx, 2);
  // 缺 idx 的项不补造序号
  const noIdx = planView({ plan: [{ text: 'x' }], orders: [], progress: null });
  assert.equal(noIdx.items[0].seq, null, '没有 idx 的那一格不显示，⛔ 编一个');
});

test('projectCard: 条线数 / 待拍板件数（从 /api/asks 数）/ 项目进度用后台 progress；读取失败是「地图读不到」不是「还没地图」（R1-3）', () => {
  const counts = threadCounts(THREADS);
  const card = projectCard(PROJECTS[0], counts, rootOf(MAP_TREE), ASKS);
  assert.equal(card.lineCount, 2);
  assert.equal(card.pendingItems, 2, '件数从 asks 数：shell 项目两件（其中一件 text 带换行仍是一件）');
  assert.equal(card.pendingState, 'ok');
  assert.equal(card.hasMap, true);
  assert.equal(card.mapFailed, false);
  assert.deepEqual(j(card.progress), { done: 42, total: 62 }, '进度必须原样用后台给的 progress，界面不许另算');
  const noMap = projectCard(PROJECTS[1], counts, rootOf(EMPTY_MAP), ASKS);
  assert.equal(noMap.hasMap, false);
  assert.equal(noMap.mapFailed, false);
  assert.equal(noMap.pendingItems, 1, 'chef 项目一件');
  assert.equal(noMap.discussionCount, 1);
  const failed = projectCard(PROJECTS[0], counts, { ok: false }, ASKS);
  assert.equal(failed.hasMap, false);
  assert.equal(failed.mapFailed, true, '失败和空数据分开，⛔ 包装成业务事实');
  const asksFailed = projectCard(PROJECTS[0], counts, rootOf(MAP_TREE), null);
  assert.equal(asksFailed.pendingState, 'failed', 'asks 读不到是「读不到」，⛔ 算成 0 件');
  const asksLoading = projectCard(PROJECTS[0], counts, rootOf(MAP_TREE), 'loading');
  assert.equal(asksLoading.pendingState, 'loading', '第一次还没回来是「读取中」，⛔ 并进「读不到」');
});

test('pendingOverview: /api/asks 一件一行、按 asked_at 从早到晚（等得最久在前）', () => {
  const items = pendingOverview(ASKS, PROJECTS);
  assert.equal(items.length, 3, '带换行的那件仍是一件');
  assert.deepEqual(items.map(item => item.id), [3, 1, 2], '按 asked_at 早→晚，⛔ 按项目/线名排');
  assert.equal(items[1].projectName, '壳子');
  assert.equal(items[1].thread, '压缩与换窗');
  assert.equal(items[0].projectName, '鼠鼠大厨');
});

test('ProjectCard shows the three numbers and 读不到/还没有分别说; escapes hostile names', () => {
  const counts = threadCounts(THREADS);
  const card = projectCard(PROJECTS[0], counts, rootOf(MAP_TREE), ASKS);
  const html = renderToStaticMarkup(React.createElement(load('board/ProjectCard.jsx'), { card, onOpen() {} }));
  assert.match(html, /<strong>2<\/strong>条线/);
  assert.match(html, /<strong>2<\/strong>待拍板/);
  assert.match(html, /<strong>68%<\/strong>项目进度/);
  assert.match(html, /42 \/ 62 地图项/);
  const failedHtml = renderToStaticMarkup(React.createElement(load('board/ProjectCard.jsx'), { card: projectCard(PROJECTS[0], counts, { ok: false }, ASKS), onOpen() {} }));
  assert.ok(failedHtml.includes('地图读不到'));
  assert.ok(!failedHtml.includes('还没地图'), '读取失败 ⛔ 说成没地图');
  const asksFailedHtml = renderToStaticMarkup(React.createElement(load('board/ProjectCard.jsx'), { card: projectCard(PROJECTS[0], counts, rootOf(MAP_TREE), null), onOpen() {} }));
  assert.ok(asksFailedHtml.includes('待拍板读不到'), 'asks 读不到照实说，⛔ 显示 0 件');
  const hostile = projectCard({ id: 'x', name: '<img onerror=alert(1) src=x>' }, [], { ok: true, root: { progress: null, has_items: false } }, []);
  const escaped = renderToStaticMarkup(React.createElement(load('board/ProjectCard.jsx'), { card: hostile, onOpen() {} }));
  assert.ok(escaped.includes('&lt;img onerror=alert(1) src=x&gt;'), '线名/项目名只能当字显示');
  assert.ok(!escaped.includes('<img onerror'), '⛔ 不许进 innerHTML');
});

test('BoardThread: 计划按 plan 顺序、没挂单的也在、待拍板读详情的 asks 键（一件一行带谁问的/等了多久/回复）、没有勾选框', () => {
  const detail = {
    name: '乱序线', status: 'doing', goal: 'g', next: 'n', holder: 'fixture-holder',
    progress: { done: 1, total: 3, current_idx: 2 },
    asks: ASKS.filter(a => a.thread === '压缩与换窗'),
    plan: [
      { idx: 1, text: '第二张先开', order_id: 'APP-2', done: true },
      { idx: 2, text: '第一张后开', order_id: 'APP-1', done: false },
      { idx: 3, text: '还没开单的项', done: false },
    ],
    orders: [
      { id: 'APP-1', title: '先创建的', status: 'accepted', n: 1 },
      { id: 'APP-2', title: '后创建的', status: 'in_progress', n: 2 },
    ],
    branches: [{ name: '分支一', holder: 'fixture-done', status: 'done' }],
  };
  const html = renderToStaticMarkup(React.createElement(load('board/BoardThread.jsx'), { detail, recipients: RECIPIENTS, submit: { isPending: () => false }, onReply() {} }));
  const first2 = html.indexOf('第二张先开');
  const first1 = html.indexOf('第一张后开');
  assert.ok(html.includes('APP-2 · 进行中') && html.includes('APP-1 · 已通过 · 等合并'), '右侧单号按工单字表显示');
  assert.ok(first2 !== -1 && first1 !== -1 && first2 < first1, '按计划顺序 APP-2 在 APP-1 前，⛔ 拿创建顺序顶替');
  assert.ok(html.includes('还没开单'), '没挂单的项照实写还没开单，⛔ 丢');
  assert.ok(html.includes('1 / 3 项'));
  assert.ok(!html.includes('0 / 3 项'), '⛔ 另立完成判据');
  const questions = html.match(/pending-question/g) || [];
  assert.equal(questions.length, 2, '两件 ask 两件（其中一件 text 带换行仍一件）');
  assert.ok(html.includes('甲鼠 问的'), '谁问的换显示名');
  assert.ok(html.includes('等了'), '等了多久在');
  assert.equal((html.match(/ask-reply-open/g) || []).length, 2, '每件一个回复钮');
  assert.ok(!/<input[^>]*checkbox/i.test(html), '⛔ 给计划做勾选框');
  const noKey = renderToStaticMarkup(React.createElement(load('board/BoardThread.jsx'), { detail: { ...detail, asks: undefined }, recipients: RECIPIENTS, onReply() {} }));
  assert.ok(noKey.includes('待拍板读不到'), '详情没有 asks 键说「读不到」，⛔ 说「没有」');
});

test('BoardPending: 总览五列（问/谁问的/等了多久/项目/线）+ 回复钮 + 行跳线 + 回过那几行', () => {
  const jumps = [], replies = [];
  const Pending = load('board/BoardPending.jsx');
  const props = { items: pendingOverview(ASKS, PROJECTS), recipients: RECIPIENTS, submit: { isPending: () => false }, onOpenThread: name => jumps.push(name), onReply: ask => replies.push(ask.id) };
  const html = renderToStaticMarkup(React.createElement(Pending, props));
  assert.ok(html.includes('问的是什么'));
  assert.ok(html.includes('谁问的') && html.includes('等了多久'), '两列在这张要放');
  assert.ok(html.includes('服务器鼠'), '谁问的换名字');
  assert.ok(html.includes('你回过了 · 等 服务器鼠 收'), '回过那件的状态行');
  assert.ok(html.includes('回给 服务器鼠 · 抄送 甲鼠'));
  assert.ok(html.includes('按菜系分。'), '她回的那段在');
  const h = mounted('board/BoardPending.jsx', props);
  const tree = h.render();
  h.close();
  const rows = nodes(tree).filter(n => n.type === 'button' && hasClass(n, 'pending-main'));
  assert.equal(rows.length, 3);
  rows[0].props.onClick();
  assert.deepEqual(jumps, ['表情包'], '点行进线（第一行是等得最久的表情包）');
  const replyButtons = nodes(tree).filter(n => n.type === 'button' && hasClass(n, 'ask-reply-open'));
  assert.equal(replyButtons.length, 3, '每行一个回复钮，回过的也还能再回');
  replyButtons[1].props.onClick();
  assert.deepEqual(replies, [1], '点回复只开弹窗，不跳线');
  assert.deepEqual(jumps, ['表情包'], '点回复没跳线');
});

test('BoardMap: 五入口有序、初始只露顶层；逐级展开才读计划，根项挂线保留', async () => {
  const calls = [];
  const api = mapApi(THREE_LEVEL_TREE, calls);
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} });
  h.render(); await flush(); h.render();
  assert.deepEqual(calls, ['/api/maps/shell?parent='], '初始只读根那一层');
  assert.deepEqual(h.all('button').filter(n => n.props['aria-pressed'] !== undefined).map(text), ['地图', '施工中', '讨论中', '完成', '其他']);
  assert.equal(calls.filter(isPlanRead).length, 0, '未展开不取计划');
  let body = text(h.render());
  assert.ok(body.includes('大类') && !body.includes('小类'));
  assert.equal(h.all('span').filter(n => n.props.className?.startsWith('map-check')).length, 0, '顶层无勾');
  openMap(h, '大类'); await flush();
  body = text(h.render());
  assert.ok(body.includes('小类') && body.includes('根项自己的线'));
  assert.ok(!body.includes('细分'), '更深一级默认收着');
  assert.equal(calls.filter(isPlanRead).length, 1, '展开的大类只取自己挂的那条');
  assert.equal(h.all('span').filter(n => n.props.className?.startsWith('map-check')).length, 1);
  // 展开小类 → 第三层（细分）露头；子项默认收着
  h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes('小类')).props.onClick();
  await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('细分'), '展开小类后第三层可见');
  assert.ok(!body.includes('细分上的线'), '子项默认收着，⛔ 整棵子树全打开');
  // 展开细分 → 它的线
  h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes('细分')).props.onClick();
  await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('细分上的线'), '第三层挂的线可达');
  assert.equal(calls.filter(isPlanRead).length, 2, '展开哪项才取哪项挂的线');
  assert.deepEqual(calls.filter(path => path.startsWith('/api/maps/')), ['/api/maps/shell?parent=', '/api/maps/shell?parent=1', '/api/maps/shell?parent=2', '/api/maps/shell?parent=3'], '一层一层读，⛔ 整棵地图');
  assert.ok(calls.filter(path => path.startsWith('/api/threads/')).every(isPlanRead), '线详情只读 part=plan');
  h.close();
});

test('R1-4 BoardMap: 折叠再展开重新取计划；刷新只重取当前展开项', async () => {
  let version = 1;
  const calls = [];
  const api = mapApi(MAP_TREE, calls, { plans: { get 压缩与换窗() { return [{ text: 'x', order_id: `APP-${version}` }]; } } });
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} }, 'default', env);
  h.render(); await flush(); h.render();
  openMap(h, '五、施工队'); await flush();
  const head = () => h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes('5.4 副窗和线程'));
  head().props.onClick(); await flush(); h.render();
  assert.ok(text(h.render()).includes('计划：APP-1'));
  // 折叠再展开：重新取（不许用旧缓存）
  head().props.onClick(); h.render();
  version = 2;
  head().props.onClick(); await flush(); h.render();
  assert.ok(text(h.render()).includes('计划：APP-2'), '重新展开要看见新计划');
  // 后台又改了，触发 10 秒刷新：只重取当前展开项
  version = 3;
  const before = calls.filter(isPlanRead).length;
  timers[0](); await flush(); h.render();
  const after = calls.filter(isPlanRead).length;
  assert.equal(after - before, 1, '刷新只重取当前展开着的那一条');
  assert.ok(text(h.render()).includes('计划：APP-3'));
  h.close();
});

test('map plans follow visible expansion across ancestors and entrance switches; switching project resets all', async t => {
  const calls = [], timers = [];
  const api = mapApi(THREE_LEVEL_TREE, calls, { maps: { shell: THREE_LEVEL_TREE, chef: THREE_LEVEL_TREE } });
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} }, 'default', { setInterval: fn => { timers.push(fn); return timers.length; } });
  t.after(h.close); h.render(); await flush();
  const count = () => calls.filter(isPlanRead).length;
  openMap(h, '大类'); await flush(); openMap(h, '小类'); await flush(); openMap(h, '细分'); await flush();
  assert.equal(count(), 2);
  openMap(h, '大类'); await flush();
  timers[0](); await flush(); assert.equal(count(), 2);
  openMap(h, '大类'); await flush(); assert.equal(count(), 4, '祖先重开时后代旧展开项的计划也刷新');
  mapView(h, '完成'); timers[0](); await flush(); assert.equal(count(), 4, '别的入口不拉地图计划');
  mapView(h, '地图'); await flush(); assert.equal(count(), 6, '回地图时刷新可见展开项');
  h.render({ project: PROJECTS[1] }); await flush();
  assert.ok(calls.includes('/api/maps/chef?parent='));
  assert.equal(count(), 6, '换项目重置展开，不复用同id的旧展开');
  assert.equal(h.all('button').filter(n => hasClass(n, 'map-item-head')).length, 1);
  assert.equal(h.all('button').find(n => text(n) === '地图').props['aria-pressed'], true);
});

test('BoardMap focus on a server home, whose root items answer parent_id \'\', stops at the root and still opens the ancestors and marks the item', async t => {
  const calls = [], layers = mapApi(THREE_LEVEL_TREE, calls);
  const api = async path => {
    if (path.endsWith('?item=')) throw Object.assign(new Error('item 不能为空'), { status: 400 });
    const payload = await layers(path);
    return path.includes('?item=') && payload.item.parent_id == null ? { ...payload, item: { ...payload.item, parent_id: '' } } : payload;
  };
  const expanded = (h, label) => h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes(label))?.props['aria-expanded'];
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {}, focus: '3' }, 'default', { setInterval: () => 1 });
  t.after(h.close); h.render(); await flush(); h.render(); await flush(); h.render();
  assert.deepEqual(calls.filter(path => path.includes('?item=')), ['/api/maps/shell?item=3', '/api/maps/shell?item=2', '/api/maps/shell?item=1']);
  assert.deepEqual([expanded(h, '大类'), expanded(h, '小类'), expanded(h, '细分')], [true, true, false]);
  assert.match(text(h.all('div').find(n => n.props.className === 'map-node map-node-located').props.children[0]), /^细分/);
});

test('map layers read only what is visible: another tab polls no expanded layer; a layer arriving after its ancestor folded reads no descendants or plans', async t => {
  const calls = [], timers = [], held = [];
  const layers = mapApi(THREE_LEVEL_TREE, calls);
  let hold = false;
  const api = path => (hold && path === '/api/maps/shell?parent=3' ? new Promise(resolve => held.push(() => resolve(layers(path)))) : layers(path));
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} }, 'default', { setInterval: fn => { timers.push(fn); return timers.length; } });
  t.after(h.close); h.render(); await flush();
  openMap(h, '大类'); await flush(); openMap(h, '小类'); await flush(); openMap(h, '细分'); await flush();
  const hidden = from => calls.slice(from).filter(path => /\?parent=\d/.test(path) || isPlanRead(path));
  await mapView(h, '完成');
  let from = calls.length;
  timers[0](); await flush();
  assert.deepEqual(hidden(from), [], '别的页签下轮询不读展开层和计划');
  await mapView(h, '地图');
  hold = true; timers[0](); await flush();
  assert.equal(held.length, 1);
  openMap(h, '大类'); h.render();
  from = calls.length;
  held.forEach(release => release()); await flush();
  assert.deepEqual(hidden(from), ['/api/maps/shell?parent=3'], '祖先收起后迟回的那层不再读计划、不再往下读');
});

test('map layers: once the root poll fails and the map shows 「地图读不到」, a layer reply still in flight reads no further layers or plans', async t => {
  const calls = [], timers = [], held = [];
  const layers = mapApi(THREE_LEVEL_TREE, calls);
  let hold = false, rootFails = false;
  const api = path => {
    if (rootFails && path === '/api/maps/shell?parent=') return Promise.reject(new Error('500'));
    if (hold && path === '/api/maps/shell?parent=1') return new Promise(resolve => held.push(() => resolve(layers(path))));
    return layers(path);
  };
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} }, 'default', { setInterval: fn => { timers.push(fn); return timers.length; } });
  t.after(h.close); h.render(); await flush();
  openMap(h, '大类'); await flush(); openMap(h, '小类'); await flush(); openMap(h, '细分'); await flush();
  hold = true; timers[0](); await flush();
  assert.equal(held.length, 1);
  rootFails = true; timers[0](); await flush();
  assert.match(text(h.render()), /地图读不到/);
  const from = calls.length;
  held.forEach(release => release()); await flush();
  assert.deepEqual(calls.slice(from).filter(path => /\?parent=\d/.test(path) || isPlanRead(path)), ['/api/maps/shell?parent=1'], '根读不到时迟回的那层不再往下读');
});

test('BoardMap focus opens the ancestors of that item once, marks it, and leaves later collapses and missing items alone', async t => {
  const timers = [], layers = mapApi(THREE_LEVEL_TREE), located = Promise.withResolvers();
  // 根层先到、画过一遍，往上找祖先的那几次才回来（真 App 里每次都是一趟来回）。
  const api = async path => { if (path.includes('?item=')) await located.promise; return layers(path); };
  const env = { setInterval: fn => { timers.push(fn); return timers.length; } };
  const expanded = (h, label) => h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes(label))?.props['aria-expanded'];
  const marked = h => h.all('div').filter(n => n.props.className === 'map-node map-node-located').map(n => text(n.props.children[0]));
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {}, focus: '3' }, 'default', env);
  t.after(h.close); h.render(); await flush(); h.render();
  located.resolve(); await flush(); h.render();
  assert.deepEqual([expanded(h, '大类'), expanded(h, '小类'), expanded(h, '细分')], [true, true, false], '展开祖先，那一项自己不展开');
  assert.equal(marked(h).length, 1); assert.match(marked(h)[0], /^细分/);
  assert.equal(h.all('div').find(n => n.props.className === 'map-node map-node-located').props.ref.current.scrolledTo?.block, 'center', '滚到那一项');
  openMap(h, '大类'); await flush(); timers[0](); await flush(); h.render();
  assert.equal(expanded(h, '大类'), false, '定位只做一次，刷新不把收起的再拉开');
  const missing = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {}, focus: 99 }, 'default', env);
  t.after(missing.close); missing.render(); await flush(); missing.render();
  assert.equal(expanded(missing, '大类'), false); assert.equal(marked(missing).length, 0); assert.doesNotMatch(text(missing.render()), /读不到/);
  const desk = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} }, 'default', env);
  t.after(desk.close); desk.render(); await flush(); desk.render();
  assert.equal(expanded(desk, '大类'), false); assert.equal(marked(desk).length, 0);
});

test('R1-3 BoardMap: 断连说家里连不上（⛔ 退回本地）；一般失败说读不到（⛔ 说成没地图）；计划读不到 ≠ 还没计划', async () => {
  const h = mounted('board/BoardMap.jsx', {
    project: PROJECTS[0],
    api: async () => { throw new Error('家里连不上，线程和单子暂时读不到'); },
    onOpenThread() {},
  });
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('家里连不上'));
  assert.ok(!body.includes('压缩与换窗'), '⛔ 断连退回读本地');
  h.close();

  const generic = mounted('board/BoardMap.jsx', {
    project: PROJECTS[0],
    api: async () => { throw new Error('db is locked'); },
    onOpenThread() {},
  });
  generic.render(); await flush(); generic.render();
  body = text(generic.render());
  assert.ok(body.includes('地图读不到'));
  assert.ok(!body.includes('还没有功能地图'), '读取失败 ⛔ 说成没地图');
  generic.close();

  // 详情请求失败：那一行写「计划读不到」，不缓存成「还没计划」
  const h2 = mounted('board/BoardMap.jsx', {
    project: PROJECTS[0],
    api: async (path) => {
      if (isPlanRead(path)) throw new Error('家里连不上，线程和单子暂时读不到');
      return mapApi(MAP_TREE)(path);
    },
    onOpenThread() {},
  });
  h2.render(); await flush(); h2.render();
  openMap(h2, '五、施工队'); await flush();
  h2.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes('5.4 副窗和线程')).props.onClick();
  await flush(); h2.render();
  body = text(h2.render());
  assert.ok(body.includes('计划读不到'));
  assert.ok(!body.includes('还没计划'), '详情失败 ⛔ 装成没计划');
  h2.close();
});

test('R1-3 BoardPage: 刷新留着上一份（不闪）；离线恢复后当前层回得来；面包屑带项目名', async () => {
  let offline = false;
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    if (offline) throw new Error('家里连不上，线程和单子暂时读不到');
    if (path === '/api/projects') return PROJECTS;
    if (path === '/api/asks') return { asks: ASKS };
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    if (path === '/api/threads/%E5%8E%8B%E7%BC%A9%E4%B8%8E%E6%8D%A2%E7%AA%97') {
      return { ...THREADS[0], goal: '目标', plan: [{ idx: 1, text: 'x', done: false }], orders: [], branches: [] };
    }
    if (path.startsWith('/api/maps/')) return { items: [], progress: { done: 0, total: 0 } };
    throw new Error(`unexpected ${path}`);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'thread', name: '压缩与换窗' }, onRoute() {} }, 'default', env);
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('压缩与换窗'), '详情在');
  assert.ok(body.includes('壳子'), '面包屑带项目名（直达主线也补上 projects）');
  // 触发 10 秒刷新：详情不许先清掉变成「正在读取」
  const detailBefore = body.includes('目标');
  timers[0]();
  body = text(h.render());
  assert.ok(body.includes('目标') === detailBefore, '刷新中留着上一份详情，⛔ 每 10 秒闪一下');
  await flush(); h.render();
  assert.ok(text(h.render()).includes('目标'));
  // 断线 → 离线 → 恢复 → 详情回来
  offline = true;
  timers[0](); await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('家里连不上'));
  offline = false;
  timers[0](); await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('目标'), '恢复后当前层回得来');
  assert.ok(!body.includes('家里连不上'));
  h.close();
});

test('R1-5 BoardIdea: 有 holder/计划/分支照实显示，空 next 明说还没写，不从状态推断没单没分支', () => {
  const html = renderToStaticMarkup(React.createElement(load('board/BoardIdea.jsx'), {
    thread: { name: '表情包', goal: 'g', holder: 'fixture-owner', plan: [{ text: '先画两版', done: false }], branches: [{ name: '分支一' }] },
  }));
  assert.ok(html.includes('fixture-owner'), '有人拿着照实说');
  assert.ok(html.includes('先画两版'), '有计划照实列');
  assert.ok(html.includes('分支一'), '有分支照实列');
  assert.ok(!html.includes('没有人拿着'), '⛔ 为状态名推导空数据');
  const bare = renderToStaticMarkup(React.createElement(load('board/BoardIdea.jsx'), {
    thread: { name: '空白想法', goal: '', holder: '', plan: [], branches: [] },
  }));
  assert.ok(bare.includes('现在') && bare.includes('还没写'));
  for (const phrase of ['没有分支', '没有工单', '没有计划', '也没有人拿着']) assert.ok(!bare.includes(phrase));
});

test('InspectorThreads desktop: 四个小页签默认施工中，讨论中只列讨论阶段，待拍板从 /api/asks 读能跳线', async () => {
  const calls = [], home = homeApi(), api = async path => { calls.push(path); return home(path); };
  const threadReadsSince = from => calls.slice(from).filter(path => path.startsWith('/api/threads'));
  const jumps = [];
  const h = mounted('board/InspectorThreads.jsx', {
    api, agents: {}, avatars: {}, workspaces: [], sideWindows: [], onOpenBoard: route => jumps.push(route),
  });
  h.render(); await flush(); h.render();
  let body = text(h.render());
  const tabs = h.all('button').filter(n => n.props.role === 'tab');
  assert.deepEqual(tabs.map(text), ['施工中', '待拍板', '讨论中', '项目']);
  assert.equal(tabs[0].props['aria-selected'], true);
  assert.ok(body.includes('压缩与换窗'), '默认进施工中');
  assert.deepEqual(threadReadsSince(0), ['/api/threads?status=building&limit=50']);
  let mark = calls.length;
  tabs.find(n => text(n) === '项目').props.onClick();
  h.render(); await flush(); h.render();
  assert.ok(text(h.render()).includes('壳子'), '项目页签仍有项目卡');
  assert.deepEqual(threadReadsSince(mark), ['/api/threads?counts=project'], '项目页签只读计数');
  mark = calls.length;
  tabs.find(n => text(n) === '讨论中').props.onClick();
  h.render(); await flush(); h.render();
  assert.deepEqual(threadReadsSince(mark), ['/api/threads?kind=main&status=discussing&limit=50'], '讨论中页签只读讨论中的主线');
  const discussionCards = h.all('button').filter(n => hasClass(n, 'discussion-thread-open'));
  assert.deepEqual(discussionCards.map(text), ['表情包']);
  discussionCards[0].props.onClick();
  assert.deepEqual(j(jumps.at(-1)), { layer: 'thread', name: '表情包' });
  tabs.find(n => text(n) === '施工中').props.onClick();
  h.render(); await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('压缩与换窗'), '施工中里有活线');
  assert.ok(body.includes('下一步：'), '卡片带下一步');
  const images = h.all('img');
  assert.ok(images.length >= 1, '持有者头像有图（avatarFor 兜底，不许读 undefined）');
  tabs.find(n => text(n) === '待拍板').props.onClick();
  h.render(); await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('收了的副窗要不要留在窗口列表？'));
  const go = h.all('button').find(n => text(n) === '去看');
  go.props.onClick();
  assert.deepEqual(j(jumps[jumps.length - 1]), { layer: 'thread', name: '表情包' }, '按 asked_at 排最久等在前：第一件是表情包');
  h.close();
});

test('R1-3 BoardPage projects 层：某个项目的地图读失败，那张卡写「地图读不到」不写「还没地图」', async () => {
  const home = homeApi();
  const api = async (path) => {
    if (path === '/api/maps/shell?root=1') throw new Error('家里连不上，线程和单子暂时读不到');
    return home(path);
  };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'projects' }, onRoute() {} });
  h.render(); await flush(); h.render();
  const body = text(h.render());
  assert.ok(body.includes('地图读不到'), '失败的那张卡照实说读不到');
  assert.ok(body.includes('鼠鼠大厨还没有功能地图') || body.includes('还没地图'), '成功的空数据才说还没地图');
  h.close();
});

test('R2-1 BoardPage: 换线时旧详情不许顶班（A 加载后切 B，B 未回前是读取中不是 A）', async () => {
  const pending = {};
  const api = async (path) => {
    if (path === '/api/projects') return PROJECTS;
    if (path === '/api/asks') return { asks: ASKS };
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    if (path.startsWith('/api/threads/')) {
      const name = decodeURIComponent(path.split('/').pop());
      if (name === '压缩与换窗') return { name, project: 'shell', kind: 'main', status: 'doing', goal: 'A的目标', plan: [{ idx: 1, text: 'A项', done: false }], orders: [], branches: [], asks: [] };
      if (!pending[name]) pending[name] = {};
      return new Promise(resolve => { pending[name].resolve = () => resolve({ name, project: 'shell', kind: 'main', status: 'doing', goal: `${name}的目标`, plan: [{ idx: 1, text: 'B项', done: false }], orders: [], branches: [] }); });
    }
    throw new Error(`unexpected ${path}`);
  };
  const routes = [];
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'thread', name: '压缩与换窗' }, onRoute: route => routes.push(route) });
  h.render(); await flush(); h.render();
  assert.ok(text(h.render()).includes('A的目标'), 'A 先在');
  // 切到 B（请求挂着不返回）：正文不许还是 A
  h.render({ route: { layer: 'thread', name: '另一条线B' } });
  let body = text(h.render());
  assert.ok(!body.includes('A的目标'), '换了线旧详情不许顶班');
  assert.ok(body.includes('正在读取主线'), '切换中显示读取中');
  // B 回来以后显示 B
  pending['另一条线B'].resolve();
  await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('另一条线B的目标'));
  assert.ok(!body.includes('A的目标'));
  h.close();
});

test('BoardPage 换线：前一条线在后一条线之后回包，正文仍是当前线', async t => {
  let finishOld;
  const detail = (name, goal) => ({ name, goal, kind: 'main', status: 'doing', plan: [], orders: [], branches: [] });
  const api = async path => {
    if (path === '/api/threads/old') return new Promise(resolve => { finishOld = resolve; });
    if (path === '/api/threads/new') return detail('new', '当前线正文');
    if (path === '/api/asks') return { asks: [] };
    if (path === '/api/asks/recipients') return { recipients: [] };
    if (path === '/api/projects') return [];
    throw Error(`unexpected ${path}`);
  };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'thread', name: 'old' }, onRoute() {} });
  t.after(h.close);
  h.render();
  assert.equal(typeof finishOld, 'function');
  h.render({ route: { layer: 'thread', name: 'new' } });
  await flush();
  assert.match(text(h.render()), /当前线正文/);
  finishOld(detail('old', '迟到的旧线正文'));
  await flush();
  const shown = text(h.render());
  assert.match(shown, /当前线正文/);
  assert.doesNotMatch(shown, /迟到的旧线正文|正在读取主线/);
});

test('BoardMap 换项目：上一项目的迟到地图不覆盖当前地图', async t => {
  let finishOld;
  const tree = label => ({ project: 'x', item: null, threads: [], items: [{ id: 1, parent_id: null, text: label, done: false, children_count: 0, children_done: 0, thread_count: 0, leaf_progress: { done: 0, total: 1 } }] });
  const api = async path => {
    if (path === '/api/maps/shell?parent=') return new Promise(resolve => { finishOld = resolve; });
    if (path === '/api/maps/chef?parent=') return tree('当前项目地图');
    throw Error(`unexpected ${path}`);
  };
  const h = mounted('board/BoardMap.jsx', { api, project: PROJECTS[0], onOpenThread() {} });
  t.after(h.close);
  h.render();
  assert.equal(typeof finishOld, 'function');
  h.render({ project: PROJECTS[1] });
  await flush();
  assert.match(text(h.render()), /当前项目地图/);
  finishOld(tree('迟到的旧地图'));
  await flush();
  const shown = text(h.render());
  assert.match(shown, /当前项目地图/);
  assert.doesNotMatch(shown, /迟到的旧地图|正在读取地图/);
});

test('R2-2 BoardPage: 普通失败（非断连）projects 层说「这一层读不到」、pending 层说「待拍板读不到」，不说成「没有」', async () => {
  const api = async (path) => {
    if (path === '/api/projects' || path === '/api/threads?counts=project' || path === '/api/asks') throw new Error('db is locked');
    throw new Error(`unexpected ${path}`);
  };
  for (const route of [{ layer: 'projects' }, { layer: 'pending' }]) {
    const h = mounted('board/BoardPage.jsx', { api, route, onRoute() {} });
    h.render(); await flush(); h.render();
    const body = text(h.render());
    if (route.layer === 'projects') {
      assert.ok(body.includes('这一层读不到'), 'projects 主请求失败要显示读不到');
      assert.ok(!body.includes('还没有项目'), 'projects 失败 ⛔ 说成没有');
    } else {
      assert.ok(body.includes('待拍板读不到'), 'pending 层主体是 asks：它失败说待拍板读不到');
      assert.ok(!body.includes('没有等你拍的事'), 'asks 失败 ⛔ 说成没有');
    }
    assert.ok(!body.includes('家里连不上'), '普通失败不冒充家里断连');
    h.close();
  }
});

test('R2-2 侧栏：项目小卡认 mapFailed（读不到 ≠ 还没地图）', async () => {
  const home = homeApi();
  const api = async (path) => {
    if (path.startsWith('/api/maps/')) throw new Error('db is locked');
    return home(path);
  };
  const h = mounted('board/InspectorThreads.jsx', { api, agents: {}, avatars: {}, workspaces: [], sideWindows: [], onOpenBoard() {} });
  h.render(); await flush(); h.render();
  h.all('button').find(n => n.props.role === 'tab' && text(n) === '项目').props.onClick();
  h.render(); await flush(); h.render();
  const body = text(h.render());
  assert.ok(body.includes('地图读不到'), '侧栏地图失败照实说读不到');
  assert.ok(!body.includes('还没地图'), '⛔ 侧栏留另一份错误判据');
  h.close();
});

test('InspectorThreads 待拍板跨过十秒刷新仍显示成功回包，换页签后旧回包不覆盖', async t => {
  const polls = new Set(), asks = [];
  const projects = Promise.withResolvers(), home = homeApi();
  let delayOverview = false;
  const api = async path => {
    if (path === '/api/projects') return delayOverview ? projects.promise : PROJECTS;
    if (path.startsWith('/api/threads?')) return home(path);
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    assert.equal(path, '/api/asks');
    return new Promise(resolve => asks.push(label => resolve({ asks: label ? [{ ...ASKS[1], text: label }] : [] })));
  };
  const h = mounted('board/InspectorThreads.jsx', { api, agents: {}, avatars: {}, workspaces: [], sideWindows: [], onOpenBoard() {} }, 'default', {
    setInterval(fn, ms) { assert.equal(ms, 10000); polls.add(fn); return fn; },
    clearInterval(fn) { polls.delete(fn); },
  });
  t.after(h.close);
  const switchTab = label => {
    h.all('button').find(node => node.props.role === 'tab' && text(node) === label).props.onClick();
    h.render();
  };
  const refresh = () => { for (const poll of polls) poll(); };
  h.render(); await flush();
  const initial = asks.shift();
  delayOverview = true;
  switchTab('待拍板');
  initial();
  projects.resolve(PROJECTS); await flush();
  const slow = asks.shift();
  assert.match(text(h.render()), /正在读取待拍板/);
  refresh();
  slow('跨过刷新的待拍板'); await flush();
  assert.match(text(h.render()), /跨过刷新的待拍板/);

  delayOverview = false;
  refresh(); await flush();
  const oldPending = asks.shift();
  switchTab('讨论中'); await flush();
  const oldDiscussion = asks.shift();
  switchTab('待拍板'); await flush();
  asks.shift()('回来后的待拍板'); await flush();
  assert.match(text(h.render()), /回来后的待拍板/);
  oldPending('上一页签的旧待拍板'); oldDiscussion(); await flush();
  const shown = text(h.render());
  assert.match(shown, /回来后的待拍板/);
  assert.doesNotMatch(shown, /上一页签的旧待拍板|正在读取待拍板/);
});

test('InspectorThreads 右栏收起以后不再每十秒读，展开当场读一次、接着轮询；收起前在路上的那次晚到不认', async t => {
  const polls = new Set(), reads = [], late = [];
  let hold = false, renamed = '';
  const activePage = '/api/threads?status=building&limit=50';
  const api = async path => {
    reads.push(path);
    if (path === activePage) {
      if (hold) return new Promise(resolve => late.push(resolve));
      return homeApi({ threads: renamed ? [{ ...THREADS[0], name: renamed }] : THREADS })(path);
    }
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    assert.equal(path, '/api/asks');
    return { asks: [] };
  };
  const h = mounted('board/InspectorThreads.jsx', { api, open: true, agents: {}, avatars: {}, workspaces: [], sideWindows: [], onOpenBoard() {} }, 'default', {
    setInterval(fn, ms) { assert.equal(ms, 10000); polls.add(fn); return fn; },
    clearInterval(fn) { polls.delete(fn); },
  });
  t.after(h.close);
  h.render(); await flush();
  assert.equal(polls.size, 2, '问话和施工中第一页各一个');
  const shown = text(h.render());
  assert.match(shown, /压缩与换窗/);

  hold = true; for (const poll of polls) poll(); await flush();
  assert.equal(late.length, 1);
  reads.length = 0;
  h.render({ open: false }); await flush();
  assert.equal(polls.size, 0, '收起以后不再轮询');
  assert.deepEqual(reads, []);
  assert.equal(text(h.render()), shown, '收着时读到的线照旧留着，展开先看到它');

  hold = false; renamed = '展开以后读到的线';
  h.render({ open: true }); await flush();
  assert.equal(polls.size, 2, '展开以后接着每十秒读');
  assert.deepEqual(reads.filter(path => path !== '/api/asks/recipients').sort(), ['/api/asks', activePage], '展开当场读一次');
  assert.match(text(h.render()), /展开以后读到的线/);
  late[0]({ threads: [{ ...THREADS[0], name: '收起前在路上的线' }], nextCursor: null }); await flush();
  const after = text(h.render());
  assert.match(after, /展开以后读到的线/);
  assert.doesNotMatch(after, /收起前在路上的线/, '收起前在路上的那次晚到不认');
});

test('R2-3 BoardMap: 迟到的旧计划不许回盖；藏起来（折叠祖先）的展开项轮询不再取', async () => {
  const pending = [];
  let call = 0;
  const layers = mapApi(MAP_TREE);
  const api = async (path) => {
    if (path.startsWith('/api/maps/')) return layers(path);
    if (isPlanRead(path)) {
      call += 1;
      const mine = call;
      return new Promise(resolve => pending.push(() => resolve({ name: '压缩与换窗', plan: [{ text: 'x', order_id: `APP-${mine}` }] })));
    }
    throw new Error(`unexpected ${path}`);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} }, 'default', env);
  h.render(); await flush(); h.render();
  openMap(h, '五、施工队'); await flush();
  const head = () => h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes('5.4 副窗和线程'));
  head().props.onClick(); // 展开 → 请求 1 签发（挂着）
  await flush();
  timers[0](); // 轮询 → 请求 2 签发（挂着）
  await flush();
  pending[1](); // 请求 2 先回（新计划 APP-2）
  await flush(); h.render();
  assert.ok(text(h.render()).includes('计划：APP-2'));
  pending[0](); // 请求 1 迟到（旧计划 APP-1）
  await flush(); h.render();
  assert.ok(text(h.render()).includes('计划：APP-2'), '迟到的旧响应不许回盖新计划');
  // 折叠父项（五、施工队）→ 5.4 藏起来了；轮询不再取它的计划
  const before = call;
  h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes('五、施工队')).props.onClick();
  h.render();
  timers[0](); await flush(); h.render();
  assert.equal(call, before, '藏起来以后轮询不再取它的计划');
  h.close();
});

test('地图逐层缩进头一行、不套框；线表永远占满整宽不跟着缩', async () => {
  const api = mapApi(THREE_LEVEL_TREE);
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} });
  h.render(); await flush(); h.render();
  const click = (needle) => h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes(needle)).props.onClick();
  click('大类'); await flush(); h.render();
  click('小类');
  await flush(); h.render();
  click('细分');
  await flush(); h.render();
  const mapNodes = h.all('div').filter(n => n.props.className === 'map-node');
  assert.deepEqual(mapNodes.map(n => n.props.style['--map-depth']), [0, 1, 2], '逐层递进');
  for (const node of mapNodes) {
    assert.ok(!node.props.style?.border && !node.props.style?.padding, '不套框');
  }
  const lineList = h.all('div').find(n => n.props.className === 'line-list');
  assert.ok(!lineList.props.style?.marginLeft, '线表不跟着缩进');
  h.close();
});

test('R4-1 BoardPage: 普通失败下一轮成功后错误清掉（恢复闭合）', async () => {
  let calls = 0;
  const home = homeApi();
  const api = async (path) => {
    if (path === '/api/projects' || path === '/api/threads?counts=project') {
      calls += 1;
      if (calls === 1) throw new Error('db is locked');
    }
    return home(path);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'projects' }, onRoute() {} }, 'default', env);
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('这一层读不到'), '失败时显示读不到');
  assert.equal(timers.length, 1);
  timers[0](); await flush(); h.render();
  body = text(h.render());
  assert.ok(!body.includes('这一层读不到'), '成功后旧错误清掉，不许一直报失败');
  assert.ok(body.includes('壳子'), '成功后的内容回来了');
  h.close();
});

test('R4-2a BoardPage projects：后一轮成功后，前一轮才失败也不许回盖（旧失败落不了盘）', async () => {
  const gate = [];
  let round = 0;
  const home = homeApi();
  const api = (path) => {
    if (path === '/api/projects' || path === '/api/threads?counts=project') {
      round += 1;
      const mine = round;
      return new Promise((resolve, reject) => {
        gate.push(() => {
          if (mine >= 3) resolve(home(path));
          else reject(new Error(`late failure ${mine} ${path}`));
        });
      });
    }
    return home(path);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'projects' }, onRoute() {} }, 'default', env);
  h.render(); await flush();
  // 第一轮请求 1/2（projects/线的计数各一个）挂着；触发主资源第二轮（3/4），先让第二轮成功
  assert.equal(timers.length, 1);
  timers[0](); await flush();
  gate[2](); gate[3](); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('壳子'), '第二轮成功已显示');
  // 前一轮（第一轮）迟到的失败：不许把新成功盖成失败
  gate[0](); gate[1](); await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('壳子'), '旧失败不许回盖新成功');
  assert.ok(!body.includes('这一层读不到'), '旧失败不许落盘');
  h.close();
});

test('R4-2b BoardMap：后一轮地图先回，前一轮迟回的旧地图不许回盖', async () => {
  const gate = [];
  let round = 0;
  const newer = { ...MAP_TREE, items: [{ id: 9, text: '新大类NEW', done: false, threads: [], children: [] }] };
  const api = (path) => {
    if (path === '/api/maps/shell?parent=') {
      round += 1;
      const mine = round;
      return new Promise(resolve => gate.push(() => resolve(mapApi(mine === 2 ? newer : MAP_TREE)(path))));
    }
    throw new Error(`unexpected ${path}`);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} }, 'default', env);
  h.render(); await flush();
  timers[0](); await flush();       // 第二轮签发
  gate[1](); await flush(); h.render();  // 第二轮先回（NEW）
  let body = text(h.render());
  assert.ok(body.includes('新大类NEW'), '新地图已显示');
  gate[0](); await flush(); h.render();  // 第一轮迟回（OLD）
  body = text(h.render());
  assert.ok(body.includes('新大类NEW'), '旧地图不许回盖新地图');
  h.close();
});

test('R4-1b BoardPage pending 层：asks 普通失败后下一轮成功，「读不到」消失且该层内容显示', async () => {
  let calls = 0;
  const api = async (path) => {
    if (path === '/api/asks') {
      calls += 1;
      if (calls === 1) throw new Error('db is locked');
      return { asks: ASKS };
    }
    if (path === '/api/projects') return PROJECTS;
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    throw new Error(`unexpected ${path}`);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'pending' }, onRoute() {} }, 'default', env);
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('待拍板读不到'), 'asks 失败时显示读不到');
  timers[0](); await flush(); h.render();
  body = text(h.render());
  assert.ok(!body.includes('待拍板读不到'), '成功后旧读不到清掉');
  assert.ok(body.includes('收了的副窗要不要留在窗口列表？'), 'pending 层内容显示');
  h.close();
});

test('R4-1c BoardPage map 层：普通失败后下一轮成功，错误消失且该层内容显示', async () => {
  let calls = 0;
  const home = homeApi();
  const api = async (path) => {
    if (path === '/api/maps/shell?parent=') {
      calls += 1;
      if (calls === 1) throw new Error('db is locked');
    }
    return home(path);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'map', project: 'shell' }, onRoute() {} }, 'default', env);
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('地图读不到'), 'map 失败时显示读不到');
  for (const tick of timers) tick();
  await flush(); h.render();
  body = text(h.render());
  assert.ok(!body.includes('地图读不到'), 'map 成功后旧错误清掉');
  assert.ok(body.includes('壳子') && body.includes('五、施工队'), 'map 层内容显示（面包屑项目名和地图）');
  h.close();
});

test('C-001 BoardPage: asks 还没回是「读取中」——总览不画「没有」、顶格和项目卡不写「读不到」；回来后照常', async () => {
  // projects 马上回、asks 吊着（可手动放回来）
  let releaseAsks = null;
  const api = async (path) => {
    if (path === '/api/asks') return new Promise((resolve) => { releaseAsks = () => resolve({ asks: ASKS }); });
    return homeApi()(path);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };

  // pending 层：asks 吊着 ⇒ 读取中，⛔ 画成「没有等你拍的事」
  const pendingLayer = mounted('board/BoardPage.jsx', { api, route: { layer: 'pending' }, onRoute() {} }, 'default', env);
  pendingLayer.render(); await flush(); pendingLayer.render();
  let body = text(pendingLayer.render());
  assert.ok(body.includes('正在读取待拍板'), 'asks 还没回：显示读取中');
  assert.ok(!body.includes('没有等你拍的事'), '读取中 ⛔ 画成「没有」');
  releaseAsks(); await flush(); pendingLayer.render();
  body = text(pendingLayer.render());
  assert.ok(body.includes('收了的副窗要不要留在窗口列表？'), '回来后照常显示待拍板');
  pendingLayer.close();

  // projects 层：asks 吊着 ⇒ 顶格「读取中」、项目卡「待拍板读取中」，⛔ 写「读不到」
  let releaseAsks2 = null;
  const api2 = async (path) => {
    if (path === '/api/asks') return new Promise((resolve) => { releaseAsks2 = () => resolve({ asks: ASKS }); });
    return homeApi()(path);
  };
  const env2 = { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const projectsLayer = mounted('board/BoardPage.jsx', { api: api2, route: { layer: 'projects' }, onRoute() {} }, 'default', env2);
  projectsLayer.render(); await flush(); projectsLayer.render();
  body = text(projectsLayer.render());
  assert.ok(body.includes('待拍板读取中'), '项目卡：读取中');
  assert.ok(!body.includes('待拍板读不到'), '读取中 ⛔ 写成「读不到」（项目卡）');
  assert.ok(!/待拍板<\/small><strong>读不到<\/strong>/.test(renderToStaticMarkup(projectsLayer.render())), '读取中 ⛔ 写成「读不到」（待拍板顶格；排队格可独立读不到）');
  releaseAsks2(); await flush(); projectsLayer.render();
  body = text(projectsLayer.render());
  assert.ok(!body.includes('待拍板读取中'), '回来后读取中消掉');
  assert.ok(body.includes('待拍板'), '回来后件数照常');
  projectsLayer.close();
});

// ---------- 回复弹窗 ----------
const DIALOG_ASK = { id: 1, thread: '压缩与换窗', project: 'shell', text: '收了的副窗要不要留在窗口列表？', asked_by: 'fixture-heng', asked_at: '2026-10-20T08:00:00+08:00', asked_at_estimated: false, state: 'open', reply: null };

function dialogRig(h, over = {}) {
  const calls = [];
  const api = async (path, opts) => {
    calls.push({ path, opts });
    if (over.recipientsFail && path === '/api/asks/recipients') throw new Error('家里连不上');
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    if (path === '/api/asks/1/reply') {
      if (over.replyHang) return new Promise(() => {});
      if (over.replyError) { const e = new Error(over.replyError); e.status = over.replyStatus || 400; throw e; }
      return { ask: { ...DIALOG_ASK, state: 'replied' }, undelivered: over.undelivered || [] };
    }
    if (over.recipientsFail && path === '/api/asks/recipients') throw new Error('家里连不上');
    throw new Error(`unexpected ${path}`);
  };
  const events = [];
  const owner = mounted('useSubmit.js', {}, 'useSubmitEach');
  const m = mounted('board/AskReplyDialog.jsx', {
    api, submit: owner.render(), ask: over.ask || DIALOG_ASK, projectName: '壳子',
    onClose: () => events.push(['close']),
    onSent: (ask, missed) => events.push(['sent', ask.id, missed]),
    onConflict: () => events.push(['conflict']),
  });
  const close = m.close;
  m.close = () => { close(); owner.close(); };
  return { calls, events, m };
}
const findBtn = (h, label) => h.all('button').find(n => text(n).includes(label));
const fill = (h, value) => {
  h.node('textarea').props.onChange({ target: { value } });
  h.render();
};

test('AskReplyDialog: 默认回给问的那只（在名单里），名单外的不预选、选了才能发', async () => {
  const d = dialogRig();
  d.m.render(); await flush(); d.m.render();
  assert.equal(d.m.node('select').props.value, 'fixture-heng', '默认回给问的那只');
  // 问的那只不在名单里 ⇒ 不预选，发送钮不能点
  const d2 = dialogRig(null, { ask: { ...DIALOG_ASK, asked_by: 'ghost-window' } });
  d2.m.render(); await flush(); d2.m.render();
  assert.equal(d2.m.node('select').props.value, '', '不在名单里不预选');
  d2.m.node('textarea').props.onChange({ target: { value: '回一句' } });
  d2.m.render();
  assert.equal(findBtn(d2.m, '发送').props.disabled, true, '没选回给谁不能发');
  d2.m.node('select').props.onChange({ target: { value: 'fixture-holder' } });
  d2.m.render();
  assert.equal(findBtn(d2.m, '发送').props.disabled, false, '选了就能发');
  d.m.close(); d2.m.close();
});

test('AskReplyDialog: 抄送不含回给的那只；改了回给谁，新选那只的勾取消掉', async () => {
  const d = dialogRig();
  d.m.render(); await flush(); d.m.render();
  let boxes = d.m.all('input').filter(n => n.props.type === 'checkbox');
  assert.equal(boxes.length, RECIPIENTS.length - 1, '抄送名单里没有回给的那只');
  // 勾上名单里第一只可选抄送（fixture-holder），再把回给谁改成它 ⇒ 它的勾要随选项一起消失
  boxes[0].props.onChange();
  d.m.render();
  assert.equal(d.m.all('input').filter(n => n.props.type === 'checkbox')[0].props.checked, true, '勾上了');
  d.m.node('select').props.onChange({ target: { value: 'fixture-holder' } });
  d.m.render();
  boxes = d.m.all('input').filter(n => n.props.type === 'checkbox');
  assert.equal(boxes.length, RECIPIENTS.length - 1);
  assert.ok(boxes.every(n => !n.props.checked), '换成收件人的那只的勾被取消了');
  d.m.close();
});

test('AskReplyDialog: 空的不能发；发送成功关弹窗+报 undelivered；发送中不能再点', async () => {
  const d = dialogRig(null, { undelivered: ['server-mouse'] });
  d.m.render(); await flush(); d.m.render();
  assert.equal(findBtn(d.m, '发送').props.disabled, true, '空回复不能发');
  fill(d.m, '收了的副窗放进已收折叠组。');
  assert.equal(findBtn(d.m, '发送').props.disabled, false);
  findBtn(d.m, '发送').props.onClick();
  await flush(); d.m.render();
  assert.deepEqual(d.events, [['sent', 1, ['server-mouse']]], '成功只调 onSent（父组件关弹窗+刷新）');
  const replyCall = d.calls.find(c => c.path === '/api/asks/1/reply');
  assert.deepEqual(j(replyCall.opts.body), { to: 'fixture-heng', cc: [], text: '收了的副窗放进已收折叠组。' });
  d.m.close();

  // 发送中再点：api 只被调一次
  const hang = dialogRig(null, { replyHang: true });
  hang.m.render(); await flush(); hang.m.render();
  fill(hang.m, '别走丢');
  findBtn(hang.m, '发送').props.onClick();
  hang.m.render();
  assert.equal(findBtn(hang.m, '发送中').props.disabled, true, '发送中钮不可再点');
  findBtn(hang.m, '发送中').props.onClick();
  await flush();
  assert.equal(hang.calls.filter(c => c.path === '/api/asks/1/reply').length, 1, '连点只发一份');
  hang.m.close();
});

test('AskReplyDialog: 失败不关弹窗不丢字、后台那句原样显示；409 同时让列表刷新', async () => {
  const d = dialogRig(null, { replyError: '回复超过 4000 字', replyStatus: 400 });
  d.m.render(); await flush(); d.m.render();
  fill(d.m, '这段字不许丢');
  findBtn(d.m, '发送').props.onClick();
  await flush(); d.m.render();
  assert.deepEqual(d.events, [], '失败没有 sent/close');
  assert.ok(text(d.m.render()).includes('回复超过 4000 字'), '后台那句原样显示');
  assert.equal(d.m.node('textarea').props.value, '这段字不许丢', '她写的字一个都不丢');
  d.m.close();

  const c = dialogRig(null, { replyError: '待拍板 #1 已经收了', replyStatus: 409 });
  c.m.render(); await flush(); c.m.render();
  fill(c.m, '来晚了');
  findBtn(c.m, '发送').props.onClick();
  await flush(); c.m.render();
  assert.deepEqual(c.events, [['conflict']], '409 触发列表刷新（弹窗不关）');
  assert.ok(text(c.m.render()).includes('已经收了'));
  c.m.close();
});

test('AskReplyDialog: 名单读不到 ⇒ 说读不到、不能发，⛔ 让她手填名字', async () => {
  const d = dialogRig(null, { recipientsFail: true });
  d.m.render(); await flush(); d.m.render();
  const body = text(d.m.render());
  assert.ok(body.includes('读不到能回给谁'));
  assert.ok(!body.includes('选一只'), '名单读不到不出下拉（⛔ 手填）');
  assert.equal(findBtn(d.m, '发送').props.disabled, true);
  d.m.close();
});

test('AskReplyDialog: 问题原文和名字里的 <img onerror> 只当字显示', async () => {
  const evil = { ...DIALOG_ASK, text: '<img onerror=alert(1) src=x>', asked_by: '<b>k</b>' };
  const d = dialogRig(null, { ask: evil });
  d.m.render(); await flush(); d.m.render();
  const useReplySubmit = load('useSubmit.js', 'useSubmitEach');
  const AskReplyDialog = load('board/AskReplyDialog.jsx');
  const ReplyOwner = () => React.createElement(AskReplyDialog, {
    api: async () => ({ recipients: RECIPIENTS }), ask: evil, projectName: '壳子', submit: useReplySubmit(),
  });
  const html = renderToStaticMarkup(React.createElement(ReplyOwner));
  assert.ok(!html.includes('<img onerror'), '⛔ 进 innerHTML');
  assert.ok(html.includes('&lt;img onerror=alert(1) src=x&gt;'), '问题原文当字显示');
  assert.ok(html.includes('&lt;b&gt;k&lt;/b&gt; 问的'), '名字里的标记当字显示');
  d.m.close();
});

test('BoardPage pending 层：点回复开弹窗（接线），总览件数从 /api/asks 数', async () => {
  const api = async (path) => {
    if (path === '/api/projects') return PROJECTS;
    if (path === '/api/asks') return { asks: ASKS };
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    throw new Error(`unexpected ${path}`);
  };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'pending' }, onRoute() {} });
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.equal(h.all('button').filter(n => hasClass(n, 'ask-reply-open')).length, 3, '总览件数从 asks 数（带换行那件仍一件）');
  assert.ok(!body.includes('needs_human'), '不再读 needs_human');
  // 点回复 ⇒ 树上出现弹窗元素（带 hooks 的组件在 harness 里不求值，内部行为由直接 mount 的那组守）
  const replyBtn = h.all('button').find(n => hasClass(n, 'ask-reply-open'));
  replyBtn.props.onClick(); await flush();
  const dialog = nodes(h.render()).find(n => typeof n.type === 'function' && n.props?.ask);
  assert.ok(dialog, '点了回复树上出现弹窗元素');
  assert.equal(dialog.props.ask.id, 3, '开的是等得最久那件（第一行）');
  assert.equal(typeof dialog.props.onSent, 'function', 'onSent/onClose 接线在');
  h.close();
});

test('B2 同一件重回全部递到后，旧「没递到」清掉（整页和侧栏同一语义）', async () => {
  const api = homeApi();
  // 整页（BoardPage pending 层）：onSent 先带 missed 再空 missed
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'pending' }, onRoute() {} });
  h.render(); await flush(); h.render();
  const open = async () => {
    await flush(); h.render();
    h.all('button').find(n => hasClass(n, 'ask-reply-open')).props.onClick();
    return nodes(h.render()).find(n => typeof n.type === 'function' && n.props?.ask);
  };
  const first = await open();
  first.props.onSent(first.props.ask, ['server-mouse']); await flush();
  let body = text(h.render());
  assert.ok(body.includes('没递到'), '部分没递到要显示');
  const second = await open();
  second.props.onSent(second.props.ask, []); await flush();
  body = text(h.render());
  assert.ok(!body.includes('没递到'), '重回全递到 ⇒ 旧「没递到」必须清掉');
  h.close();
  // 侧栏（InspectorThreads 待拍板页签）：同一语义
  const side = mounted('board/InspectorThreads.jsx', { api, agents: {}, avatars: {}, workspaces: [], sideWindows: [], onOpenBoard() {} });
  side.render(); await flush(); side.render();
  side.all('button').find(n => n.props.role === 'tab' && text(n) === '待拍板').props.onClick();
  side.render(); await flush(); side.render();
  const openSide = async () => {
    await flush(); side.render();
    side.all('button').find(n => n.props.className !== 'ask-reply-open' && text(n) === '回复').props.onClick();
    return nodes(side.render()).find(n => typeof n.type === 'function' && n.props?.ask);
  };
  const sFirst = await openSide();
  sFirst.props.onSent(sFirst.props.ask, ['server-mouse']); await flush();
  body = text(side.render());
  assert.ok(body.includes('没递到'), '侧栏部分没递到要显示');
  const sSecond = await openSide();
  sSecond.props.onSent(sSecond.props.ask, []); await flush();
  body = text(side.render());
  assert.ok(!body.includes('没递到'), '侧栏重回全递到 ⇒ 旧「没递到」清掉');
  side.close();
});

test('B3 BoardPage: asks 家里连不上后 projects 成功，不许变成「没有」；asks 自己成功才恢复', async () => {
  let asksDown = true;
  const api = async (path) => {
    if (path === '/api/asks') {
      if (asksDown) throw new Error('家里连不上');
      return { asks: ASKS };
    }
    if (path === '/api/projects') return PROJECTS;
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    throw new Error(`unexpected ${path}`);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'pending' }, onRoute() {} }, 'default', env);
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('家里连不上'), 'asks 报家里连不上 ⇒ 整页离线');
  assert.ok(!body.includes('没有等你拍的事'), '⛔ projects 后来成功把离线清成「没有」');
  asksDown = false;
  timers[0](); await flush(); h.render();
  body = text(h.render());
  assert.ok(!body.includes('家里连不上'), 'asks 自己成功 ⇒ 离线清掉');
  assert.ok(body.includes('收了的副窗要不要留在窗口列表？'), '恢复后显示待拍板');
  h.close();
});

test('C-002 整页离线只由这层主资源立和清：辅助读法的成败不管整页', async () => {
  // 场景一（rev4 被退回的洞）：projects 层主体连不上、asks（辅助）后到成功 ⇒ 不许画成「还没有项目」
  let projectsDown = true;
  let releaseAsks = null;
  const api1 = async (path) => {
    if (path === '/api/projects') {
      if (projectsDown) throw new Error('家里连不上');
      return PROJECTS;
    }
    if (path === '/api/threads?counts=project' && projectsDown) throw new Error('家里连不上');
    if (path === '/api/asks') return new Promise((resolve) => { releaseAsks = () => resolve({ asks: ASKS }); });
    return homeApi()(path);
  };
  const timers1 = [];
  const env1 = { setInterval: (fn) => { timers1.push(fn); return timers1.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h1 = mounted('board/BoardPage.jsx', { api: api1, route: { layer: 'projects' }, onRoute() {} }, 'default', env1);
  h1.render(); await flush(); h1.render();
  let body = text(h1.render());
  assert.ok(body.includes('家里连不上'), '主体连不上 ⇒ 整页离线');
  releaseAsks(); await flush(); h1.render();
  body = text(h1.render());
  assert.ok(body.includes('家里连不上'), '主体没恢复、asks 辅助后到成功 ⇒ 离线不许被清');
  assert.ok(!body.includes('还没有项目'), '⛔ 画成「还没有项目」');
  projectsDown = false;
  assert.equal(timers1.length, 1);
  timers1[0](); await flush(); h1.render();
  body = text(h1.render());
  assert.ok(!body.includes('家里连不上'), '主体自己成功 ⇒ 离线清掉');
  assert.ok(body.includes('壳子'), '恢复后显示项目');
  h1.close();

  // 场景二：projects 层主体成功、asks（辅助）连不上 ⇒ 不立整页离线，只有项目卡那块说读不到
  const api2 = async (path) => {
    if (path === '/api/asks') throw new Error('家里连不上');
    return homeApi()(path);
  };
  const h2 = mounted('board/BoardPage.jsx', { api: api2, route: { layer: 'projects' }, onRoute() {} });
  h2.render(); await flush(); h2.render();
  body = text(h2.render());
  assert.ok(!body.includes('家里连不上'), '辅助 asks 连不上 ⛔ 立整页离线');
  assert.ok(body.includes('壳子'), '主体内容照显');
  assert.ok(body.includes('待拍板读不到'), 'asks 失败那块说读不到');
  h2.close();

  // 场景三：pending 层主体 asks 成功、projects（辅助）连不上 ⇒ 不立离线，总览照显（项目名退回 id）
  const api3 = async (path) => {
    if (path === '/api/asks') return { asks: ASKS };
    if (path === '/api/projects') throw new Error('家里连不上');
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    throw new Error(`unexpected ${path}`);
  };
  const h3 = mounted('board/BoardPage.jsx', { api: api3, route: { layer: 'pending' }, onRoute() {} });
  h3.render(); await flush(); h3.render();
  body = text(h3.render());
  assert.ok(!body.includes('家里连不上'), '辅助 projects 连不上 ⛔ 立整页离线');
  assert.ok(body.includes('收了的副窗要不要留在窗口列表？'), '主体 asks 到的总览照显');
  h3.close();
});

test('C-002 loading 归属：pending 层主资源 asks 落定即结读取，不等辅助 projects', async () => {
  // 主资源成功先回、辅助吊着 ⇒ 内容立刻显示，⛔ 「正在读取」挡内容
  let releaseProjects = null;
  const api = async (path) => {
    if (path === '/api/asks') return { asks: ASKS };
    if (path === '/api/projects') return new Promise((resolve) => { releaseProjects = () => resolve(PROJECTS); });
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    throw new Error(`unexpected ${path}`);
  };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'pending' }, onRoute() {} });
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.equal(h.all('button').filter(n => hasClass(n, 'ask-reply-open')).length, 3, '总览主体三件在');
  assert.ok(body.includes('收了的副窗要不要留在窗口列表？'), '主体到了就显示，不等辅助');
  assert.ok(!body.includes('正在读取'), '⛔ 辅助没回还挡着主体内容');
  releaseProjects(); await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('壳子'), '辅助回来后项目名换上');
  h.close();

  // 主资源普通失败先回、辅助吊着 ⇒ 「待拍板读不到」立刻显示，⛔ 挡成「正在读取」
  const api2 = async (path) => {
    if (path === '/api/asks') throw new Error('db is locked');
    if (path === '/api/projects') return new Promise(() => {});
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    throw new Error(`unexpected ${path}`);
  };
  const h2 = mounted('board/BoardPage.jsx', { api: api2, route: { layer: 'pending' }, onRoute() {} });
  h2.render(); await flush(); h2.render();
  body = text(h2.render());
  assert.ok(body.includes('待拍板读不到'), '主体普通失败 ⇒ 读不到立刻显示');
  assert.ok(!body.includes('正在读取'), '⛔ 主体已败还显示读取中');
  h2.close();
});

test('map 层交叉顺序：主体地图根层与辅助 asks 各按各的', async () => {
  // 主体连不上、asks 后到成功 ⇒ 保持离线
  let mapDown = true;
  let releaseAsks = null;
  const api = async (path) => {
    if (path === '/api/maps/shell?parent=' && mapDown) throw new Error('家里连不上');
    if (path === '/api/asks') return new Promise((resolve) => { releaseAsks = () => resolve({ asks: ASKS }); });
    return homeApi()(path);
  };
  const timers = [];
  const env = { setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'map', project: 'shell' }, onRoute() {} }, 'default', env);
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('家里连不上'), 'map 主体连不上 ⇒ 整页离线');
  releaseAsks(); await flush(); h.render();
  body = text(h.render());
  assert.ok(body.includes('家里连不上'), 'asks 辅助后到成功不许清离线');
  mapDown = false;
  for (const tick of timers) tick();
  await flush(); h.render();
  body = text(h.render());
  assert.ok(!body.includes('家里连不上'), '主体恢复 ⇒ 离线清掉');
  assert.ok(body.includes('五、施工队'), '恢复后地图回来');
  h.close();

  // 主体成、asks 辅助连不上 ⇒ 不立离线
  const api2 = async (path) => {
    if (path === '/api/asks') throw new Error('家里连不上');
    return homeApi()(path);
  };
  const h2 = mounted('board/BoardPage.jsx', { api: api2, route: { layer: 'map', project: 'shell' }, onRoute() {} });
  h2.render(); await flush(); h2.render();
  body = text(h2.render());
  assert.ok(!body.includes('家里连不上'), '辅助连不上 ⛔ 立整页离线');
  assert.ok(body.includes('五、施工队'), '主体地图照显');
  h2.close();
});

test('C-003 整页 error 归主资源：项目层带着 error 切到待拍板，asks 自己清了它', async () => {
  // 项目层 threads 500 ⇒ error 立；切到待拍板层：asks 成 / 败两种，projects（辅助）都还是 500
  let asksDown = false;
  const api = async (path) => {
    if (path === '/api/threads?counts=project') throw new Error('PROJECTS_500');
    if (path === '/api/projects') throw new Error('PROJECTS_500');
    if (path === '/api/asks') {
      if (asksDown) throw new Error('db is locked');
      return { asks: ASKS };
    }
    if (path === '/api/asks/recipients') return { recipients: RECIPIENTS };
    if (path.startsWith('/api/maps/')) return { items: [], progress: { done: 0, total: 0 } };
    throw new Error(`unexpected ${path}`);
  };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'projects' }, onRoute() {} });
  h.render(); await flush(); h.render();
  let body = text(h.render());
  assert.ok(body.includes('这一层读不到'), '项目层 500 ⇒ 整层 error 立');
  assert.ok(body.includes('PROJECTS_500'), '带的是项目层那句话');
  // 切到待拍板层：asks 成功 ⇒ error 由它清，列表显示
  h.render({ route: { layer: 'pending' } }); await flush(); h.render();
  body = text(h.render());
  assert.ok(!body.includes('这一层读不到'), '主资源 asks 成功 ⇒ 上一层的 error 清掉');
  assert.ok(!body.includes('PROJECTS_500'), '⛔ 还带着别层的话');
  assert.ok(body.includes('收了的副窗要不要留在窗口列表？'), '待拍板列表显示');
  // 换成 asks 普通失败重来：error 同样清掉，待拍板那块自己说读不到
  asksDown = true;
  const h2 = mounted('board/BoardPage.jsx', { api, route: { layer: 'projects' }, onRoute() {} });
  h2.render(); await flush(); h2.render();
  body = text(h2.render());
  assert.ok(body.includes('这一层读不到'), '项目层 error 又立');
  h2.render({ route: { layer: 'pending' } }); await flush(); h2.render();
  body = text(h2.render());
  assert.ok(!body.includes('这一层读不到'), '主资源普通失败也清 error');
  assert.ok(body.includes('待拍板读不到'), '读不到由待拍板那块自己说');
  h2.close();
  h.close();
});

test('BoardPage 话事块闸：没结主线出；done/archived/分支线不出；灵感线只有一个入口', async () => {
  const env = { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  const NO_MAIN = { workspace: null, window: null, problem: 'missing' };
  const mount = (detail) => {
    const api = async (path) => {
      if (path === '/api/projects') return PROJECTS;
      if (path === '/api/asks') return { asks: [] };
      if (path === '/api/asks/recipients') return { recipients: [] };
      if (path === '/api/main-agent') return NO_MAIN;
      if (path.startsWith('/api/threads/')) return detail;
      if (path.startsWith('/api/maps/')) return { items: [], progress: { done: 0, total: 0 } };
      throw new Error(`unexpected ${path}`);
    };
    const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'thread', name: detail.name }, onRoute() {} }, 'default', env);
    return h;
  };
  const actionNodes = h => nodes(h.render()).filter(node => node.type?.name === 'BoardThreadActions');

  const open = mount({ ...THREADS[0], goal: 'g', plan: [], orders: [{ id: 'APP-1', title: 't', status: 'doing' }], branches: [] });
  open.render(); await flush(); open.render();
  assert.equal(actionNodes(open).length, 1, '没结的带单主线出话事块');
  open.close();

  const done = mount({ ...THREADS[0], status: 'done', plan: [], orders: [{ id: 'APP-1', title: 't', status: 'closed' }], branches: [] });
  done.render(); await flush(); done.render();
  assert.equal(actionNodes(done).length, 0, '已完成的主线不出这块');
  done.close();

  const archived = mount({ ...THREADS[0], archived: true, plan: [], orders: [{ id: 'APP-1', title: 't', status: 'closed' }], branches: [] });
  archived.render(); await flush(); archived.render();
  assert.equal(actionNodes(archived).length, 0, '已归档的主线不出这块');
  archived.close();

  const branch = mount({ name: '压缩与换窗 · 分支', project: 'shell', kind: 'branch', status: 'doing', holder: 'h', plan: [], orders: [], branches: [] });
  branch.render(); await flush(); branch.render();
  assert.equal(actionNodes(branch).length, 0, '分支线不出这块');
  branch.close();

  // 归档只写 archived_at、status 还是 idea：走得到灵感线那路的归档夹具才算数（变异：去掉归档判断 ⇒ 红）。
  const archivedIdea = mount({ ...THREADS[1], archived: true, goal: 'g', holder: '', plan: [], orders: [], branches: [] });
  archivedIdea.render(); await flush(); archivedIdea.render();
  assert.ok(!nodes(archivedIdea.render()).some(node => node.type?.name === 'BoardIdea'), '已归档的灵感线不走灵感线那路');
  assert.equal(actionNodes(archivedIdea).length, 0, '已归档的灵感线不出这块');
  archivedIdea.close();

  // nodes() 不展开嵌套组件：页面级应只剩 BoardIdea 一个元素，块在它肚子里（下个断言展开验）。
  const idea = mount({ ...THREADS[1], goal: 'g', holder: '', plan: [], orders: [], branches: [] });
  idea.render(); await flush(); idea.render();
  const ideaNode = nodes(idea.render()).find(node => node.type?.name === 'BoardIdea');
  assert.equal(ideaNode.props.actions?.type?.name, 'BoardThreadActions', '灵感线也由页面建一份块，交给 BoardIdea 摆');
  idea.close();

  const marker = React.createElement('div', { className: 'actions-marker' });
  const ideaHtml = renderToStaticMarkup(React.createElement(load('board/BoardIdea.jsx'), {
    thread: { ...THREADS[1], goal: 'g', holder: '', plan: [], orders: [], branches: [] }, actions: marker,
  }));
  assert.equal(ideaHtml.split('actions-marker').length - 1, 1, '灵感线只有一份聊的块');
  assert.ok(!ideaHtml.includes('<select'), 'BoardIdea 自己不出工作区下拉');
  assert.ok(!ideaHtml.includes('开副窗聊') && !ideaHtml.includes('和主 Agent 聊'), 'BoardIdea 自己不出第二个聊的入口');
  assert.ok(ideaHtml.indexOf('<h3>现在</h3>') < ideaHtml.indexOf('actions-marker') && ideaHtml.indexOf('actions-marker') < ideaHtml.indexOf('讨论日志'), '块紧跟在「现在」下面');
  const threadHtml = renderToStaticMarkup(React.createElement(load('board/BoardThread.jsx'), { detail: { ...THREADS[0], next: '下一步正文', plan: [], branches: [], asks: [] }, actions: marker }));
  assert.ok(threadHtml.indexOf('下一步正文') < threadHtml.indexOf('actions-marker') && threadHtml.indexOf('actions-marker') < threadHtml.indexOf('整件事的计划'), '施工中的线：块紧跟在「下一步」下面');
});

const DISCUSSION_REPLY = {
  name: 'fixture讨论', status: 'discussing', kind: 'main', space: 'public', next: '', settled: '', design_doc: '', discussion_log_count: 0,
  log: [{ at: '2026-11-01 15:47:29', who: 'fixture-author', what: '讨论一条', phase: 'discussing' }],
  progress: { done: 0, total: 0, current_idx: null }, plan: [],
};
const BUILDING_REPLY = {
  name: 'fixture施工', kind: 'main', status: 'building', next: '下一步', settled: '定到这里', design_doc: '~/x.md', discussion_log_count: 1,
  log: [{ at: '2026-11-01 15:47:29', who: 'fixture-author', what: '升格为施工中：方案 ~/x.md', phase: 'building' }],
  progress: { done: 0, total: 2, current_idx: 1 },
  plan: [{ idx: 1, done: false, text: '一', order_id: null, order: '' }, { idx: 2, done: false, text: '二', order_id: null, order: '' }],
};

test('recorded replies: discussion uses log count, building uses settled; at is UTC and date stays date', t => {
  const prior = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  t.after(() => { if (prior === undefined) delete process.env.TZ; else process.env.TZ = prior; });
  assert.equal(new Date('2026-11-01T15:47:29Z').getTimezoneOffset(), -480);
  const { threadLogTime } = load('board/board-data.js', '*');
  assert.equal(threadLogTime(DISCUSSION_REPLY.log[0]), '11-01 23:47');
  assert.equal(threadLogTime({ at: '2026-11-01T15:47:29Z' }), '11-01 23:47');
  assert.equal(threadLogTime({ date: '2026-11-01' }), '11-01');
  assert.equal(threadLogTime({}), '');
  const discussion = renderToStaticMarkup(React.createElement(load('board/BoardIdea.jsx'), { thread: DISCUSSION_REPLY }));
  assert.match(discussion, /讨论日志 · 1 条/);
  assert.match(discussion, /11-01 23:47/);
  assert.match(discussion, /还没写/);
  assert.doesNotMatch(discussion, /discussion-card/);
  const dated = renderToStaticMarkup(React.createElement(load('board/BoardIdea.jsx'), { thread: { ...DISCUSSION_REPLY, log: [{ date: '2026-11-01', who: 'fixture', what: '按天记' }] } }));
  assert.match(dated, /<time>11-01<\/time>/);
  const building = renderToStaticMarkup(React.createElement(load('board/BoardThread.jsx'), { detail: BUILDING_REPLY }));
  for (const part of ['施工中', '方案', '~/x.md', '共 2 项', 'discussion-card', '讨论期 1 条', '定到这里']) assert.ok(building.includes(part), part);
  assert.doesNotMatch(building, /升格为施工中：方案/);
});

test('discussion page admission keeps demoted orders and plans; no discussion card there', async t => {
  const detail = { ...DISCUSSION_REPLY, orders: [{ id: 'FIX-1', title: '原有单', status: 'closed' }], plan: [{ idx: 1, text: '原有计划', done: true }], branches: [{ name: '原有支线', status: 'building' }] };
  const api = async path => path === '/api/projects' ? PROJECTS : path === '/api/asks' ? { asks: [] } : path === '/api/asks/recipients' ? { recipients: [] } : detail;
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'thread', name: detail.name }, onRoute() {} });
  t.after(h.close);
  h.render(); await flush();
  const page = h.render(), idea = nodes(page).find(node => node.type?.name === 'BoardIdea');
  assert.ok(idea, '挂单的讨论线仍进讨论页');
  assert.ok(!nodes(page).some(node => node.type?.name === 'ThreadDiscussionCard'));
  const html = renderToStaticMarkup(React.createElement(load('board/BoardIdea.jsx'), idea.props));
  for (const part of ['FIX-1', '原有计划', '原有支线', '公共线']) assert.ok(html.includes(part));
  assert.doesNotMatch(html, /<button[^>]*>升格<\/button>/);
});

test('discussion card: collapsed sends nothing, opening deduplicates and caches, timestamps use shared function', async t => {
  const prior = process.env.TZ; process.env.TZ = 'Asia/Shanghai';
  t.after(() => { if (prior === undefined) delete process.env.TZ; else process.env.TZ = prior; });
  let resolve;
  const calls = [], api = path => { calls.push(path); return new Promise(done => { resolve = done; }); };
  const h = mounted('board/ThreadDiscussionCard.jsx', { thread: BUILDING_REPLY, api });
  t.after(h.close);
  h.render(); h.render();
  assert.equal(calls.length, 0);
  const open = h.node('button'); open.props.onClick(); open.props.onClick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0], `/api/threads/${encodeURIComponent(BUILDING_REPLY.name)}?discussion=1&paged=1`);
  assert.match(text(h.render()), /讨论期读取中/);
  resolve({ discussion_log: [{ at: '2026-11-01 15:47:29', who: 'fixture-author', what: '讨论一条' }, { date: '2026-11-01', who: 'fixture', what: '按天记' }] });
  await flush();
  let body = text(h.render());
  assert.match(body, /现在（最后的样子）：定到这里/);
  assert.match(body, /11-01 23:47/); assert.match(body, /按天记/);
  assert.match(body, /讨论期 1 条/);
  h.node('button').props.onClick(); h.render(); h.node('button').props.onClick();
  assert.equal(calls.length, 1, '收起再开仍是本线缓存');
  assert.match(text(h.render()), /讨论一条/);
});

test('discussion card failure stays failure and count is unchanged; retry can recover', async t => {
  let failed = true, calls = 0;
  const api = async () => { calls++; if (failed) throw new Error('offline'); return { discussion_log: [] }; };
  const h = mounted('board/ThreadDiscussionCard.jsx', { thread: { ...BUILDING_REPLY, discussion_log_count: 3 }, api });
  t.after(h.close);
  h.render(); h.node('button').props.onClick(); await flush();
  let body = text(h.render());
  assert.match(body, /讨论期读不到，点一下再试/);
  assert.doesNotMatch(body, /没有讨论日志/);
  assert.match(body, /讨论期 3 条/);
  failed = false;
  h.all('button').find(node => hasClass(node, 'discussion-retry')).props.onClick(); await flush();
  body = text(h.render());
  assert.equal(calls, 2); assert.match(body, /没有讨论日志/); assert.doesNotMatch(body, /读不到/); assert.match(body, /讨论期 3 条/);
});

test('discussion card switches line collapsed and rejects late old replies; zero/empty is absent and done retains card', async t => {
  const pending = [];
  const api = () => new Promise(resolve => pending.push(resolve));
  const h = mounted('board/ThreadDiscussionCard.jsx', { thread: BUILDING_REPLY, api });
  t.after(h.close);
  h.render(); h.node('button').props.onClick(); h.render();
  h.render({ thread: { ...BUILDING_REPLY, name: '另一线', settled: '新线定稿' } });
  assert.equal(h.node('button').props['aria-expanded'], false);
  h.node('button').props.onClick();
  pending[1]({ discussion_log: [{ who: 'fixture', what: '新线日志' }] }); await flush();
  pending[0]({ discussion_log: [{ who: 'fixture', what: '旧线迟到' }] }); await flush();
  const body = text(h.render());
  assert.match(body, /新线日志/); assert.doesNotMatch(body, /旧线迟到/);
  assert.equal(h.render({ thread: { name: '空线', discussion_log_count: 0, settled: '' } }), null);
  const Card = load('board/ThreadDiscussionCard.jsx');
  assert.match(renderToStaticMarkup(React.createElement(Card, { thread: { ...BUILDING_REPLY, status: 'done' } })), /discussion-card/);
  assert.match(renderToStaticMarkup(React.createElement(Card, { thread: { ...BUILDING_REPLY, discussion_log_count: 0 } })), /讨论期 0 条/);
});

test('discussion card shows 「更早的」 only while the reply has a discussion_cursor, and reading it joins older rows by id', async t => {
  const line = id => ({ id, at: '2026-11-01 15:47:29', who: 'fixture', what: `讨论 ${id}` });
  const calls = [];
  const replies = {
    [`/api/threads/${encodeURIComponent(BUILDING_REPLY.name)}?discussion=1&paged=1`]: { discussion_log: [line(3), line(4)], discussion_cursor: 'c1' },
    [`/api/threads/${encodeURIComponent(BUILDING_REPLY.name)}?discussion=1&paged=1&discussion_cursor=c1`]: { discussion_log: [line(1), line(2), line(3)], discussion_cursor: null },
  };
  const h = mounted('board/ThreadDiscussionCard.jsx', { thread: BUILDING_REPLY, api: async path => { calls.push(path); return replies[path]; } });
  t.after(h.close);
  h.render(); h.node('button').props.onClick(); await flush();
  const older = () => nodes(h.render()).find(node => node.type?.name === 'PageEnd');
  const shown = () => nodes(h.render()).filter(node => hasClass(node, 'thread-log-line')).map(node => text(node).match(/讨论 \d/)[0]);
  assert.equal(older().props.moreText, '更早的');
  assert.equal(older().props.nextCursor, 'c1');
  assert.deepEqual(shown(), ['讨论 3', '讨论 4']);
  older().props.onMore(); h.render(); await flush();
  assert.equal(calls.at(-1), `/api/threads/${encodeURIComponent(BUILDING_REPLY.name)}?discussion=1&paged=1&discussion_cursor=c1`);
  assert.deepEqual(shown(), ['讨论 1', '讨论 2', '讨论 3', '讨论 4']);
  assert.equal(older(), undefined, '翻到头不再有「更早的」');
  const last = mounted('board/ThreadDiscussionCard.jsx', { thread: { ...BUILDING_REPLY, name: '只有一页' }, api: async () => ({ discussion_log: [line(1)] }) });
  t.after(last.close);
  last.render(); last.node('button').props.onClick(); await flush();
  assert.equal(nodes(last.render()).find(node => node.type?.name === 'PageEnd'), undefined, '没有 discussion_cursor 就没有「更早的」');
});

test('plan labels use own text then order title, distinguish hand checks and cancelled orders', () => {
  const detail = { ...BUILDING_REPLY, plan: [
    { idx: 1, text: '手勾项', done: true, order_id: null },
    { idx: 2, text: '', done: false, order_id: 'FIX-3' },
    { idx: 3, text: '取消后完成', done: true, order_id: 'FIX-2' },
    { idx: 4, text: '未知单状态', done: false, order_id: 'FIX-4' },
  ], orders: [
    { id: 'FIX-2', title: '不盖计划', status: 'cancelled' },
    { id: 'FIX-3', title: '备用单标题', status: 'submitted' },
    { id: 'FIX-4', title: '不盖计划2', status: 'future-state' },
  ] };
  const html = renderToStaticMarkup(React.createElement(load('board/BoardThread.jsx'), { detail }));
  assert.ok(html.includes('✓ 手勾项')); assert.doesNotMatch(html, /手勾 · 已完成/);
  for (const part of ['FIX-2 · 已完成', '备用单标题', 'FIX-3 · 待审核', 'FIX-4 · 状态未知']) assert.ok(html.includes(part), part);
  assert.doesNotMatch(html, /不盖计划/);
});

test('plan folds runs of two or more finished items; a lone finished item and the current item stay as rows', () => {
  const detail = { ...BUILDING_REPLY, progress: { done: 3, total: 5, current_idx: 3 }, plan: [
    { idx: 1, text: '折起甲', done: true }, { idx: 2, text: '折起乙', done: true },
    { idx: 3, text: '现在丙', done: false }, { idx: 4, text: '单个丁', done: true }, { idx: 5, text: '没做戊', done: false },
  ], orders: [] };
  const html = renderToStaticMarkup(React.createElement(load('board/BoardThread.jsx'), { detail }));
  assert.ok(html.includes('已完成 01–02（2 项）'));
  assert.doesNotMatch(html, /折起甲|折起乙/);
  assert.ok(html.includes('现在丙') && html.includes('✓ 单个丁') && html.includes('没做戊'));
});

test('map item is read once on entering detail, not on ten-second refresh', async t => {
  const calls = [], timers = [];
  const detail = { ...BUILDING_REPLY, project: 'shell', map_item: 21 };
  const home = homeApi({ threads: [detail] }, { [`/api/threads/${encodeURIComponent(detail.name)}`]: () => ({ ...detail }), '/api/asks': { asks: [] } });
  const api = async path => { calls.push(path); return home(path); };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'thread', name: detail.name }, onRoute() {} }, 'default', { setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearInterval() {} });
  t.after(h.close);
  h.render(); await flush(); h.render(); await flush();
  assert.match(text(h.render()), /功能地图壳子 › 5.4 副窗和线程/);
  assert.deepEqual(calls.filter(path => path.startsWith('/api/maps/')), ['/api/maps/shell?item=21'], '只读那一项，⛔ 整棵地图');
  for (let i = 0; i < 3; i++) { timers.filter(timer => timer.ms === 10000).forEach(timer => timer.fn()); await flush(); h.render(); await flush(); h.render(); }
  assert.equal(calls.filter(path => path.startsWith('/api/maps/')).length, 1, '详情刷新不重读地图项');
  assert.equal(calls.filter(path => path.includes('discussion=1')).length, 0, '讨论卡收起不读');
});

test('map name missing/failure keeps numbered fallback and late old reply cannot land on next line', async t => {
  const pending = [];
  const api = path => new Promise((resolve, reject) => pending.push({ path, resolve: () => homeApi({ maps: { p: MAP_TREE } })(path).then(resolve, reject), reject }));
  const h = mounted('board/BoardThread.jsx', { api, projectName: '样例项目', detail: { ...BUILDING_REPLY, project: 'p', map_item: 21 } });
  t.after(h.close);
  h.render();
  assert.match(text(h.render()), /样例项目 › 第 21 项/);
  h.render({ detail: { ...BUILDING_REPLY, name: '下一线', project: 'p', map_item: 22 } });
  pending[1].reject(new Error('offline')); await flush();
  pending[0].resolve(); await flush();
  assert.match(text(h.render()), /样例项目 › 第 22 项/);
  assert.doesNotMatch(text(h.render()), /5.4 副窗和线程|没有地图/);
  h.render({ detail: { ...BUILDING_REPLY, name: '不存在的项', project: 'p', map_item: 99 } });
  pending[2].resolve(); await flush();
  assert.match(text(h.render()), /样例项目 › 第 99 项/);
  assert.deepEqual(pending.map(entry => entry.path), ['/api/maps/p?item=21', '/api/maps/p?item=22', '/api/maps/p?item=99']);
});

test('map rows take badges from the layer reply, never guess them, and keep discussion/finished rows apart', async t => {
  const row = (name, status = 'building') => ({ name, status, holder: '', progress: { done: 2, total: 2 }, project: 'shell', map_item: 1 });
  const rows = [row('blocked'), row('waiting'), row('branch'), row('unknown'), row('finished', 'done')];
  const threads = [
    { ...rows[0], kind: 'main', blocked_by: '等样例接口' }, { ...rows[1], kind: 'main' },
    { ...rows[2], kind: 'branch' }, { ...rows[4], kind: 'main' },
    { name: 'discussion', project: 'shell', kind: 'main', status: 'discussing', next: '先定阅读顺序' },
  ];
  const api = mapApi({ items: [{ id: 1, text: '示例项', done: false, threads: rows.map(({ name }) => ({ name })), children: [] }] }, [], { threads });
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api, onOpenThread() {} });
  t.after(h.close);
  h.render(); await flush();
  openMap(h, '示例项'); await flush();
  const lines = () => h.all('button').filter(node => hasClass(node, 'line-row'));
  const line = name => lines().find(node => nodes(node).some(child => child.type === 'strong' && text(child) === name));
  assert.match(text(line('blocked')), /卡在：等样例接口/); assert.match(text(line('blocked')), /卡住/);
  assert.match(text(line('waiting')), /全做完 · 等主人结题/);
  for (const name of ['branch', 'unknown']) assert.doesNotMatch(text(line(name)), /等结题|卡住/);
  assert.match(text(line('finished')), /已结题/); assert.match(line('finished').props.className, /thread-finished/);
  assert.equal(line('discussion'), undefined, '地图不混排别的线');
  await mapView(h, '其他');
  assert.match(text(line('discussion')), /现在：先定阅读顺序/);
  assert.doesNotMatch(text(h.render()), /没人拿着|定到哪了/);
});

test('homepage counts building aliases and branches, not archived/discussing; project discussions only count mains', async t => {
  const threads = [
    { name: 'one', project: 'shell', status: 'building', kind: 'main' },
    { name: 'two', project: 'shell', status: 'doing', kind: 'branch' },
    { name: 'three', project: 'chef', status: '施工中', kind: 'main' },
    { name: 'archive', project: 'other', status: 'building', archived: true },
    { name: 'discussion', project: 'shell', status: 'discussing', kind: 'main' },
    { name: 'legacy', project: 'shell', status: 'idea', kind: 'main' },
    { name: 'badbranch', project: 'shell', status: 'discussing', kind: 'branch' },
  ];
  const api = homeApi({ threads }, { '/api/asks': { asks: [] } });
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'projects' }, queued: [], onRoute() {} });
  t.after(h.close); h.render(); await flush();
  const tree = h.render();
  const metric = nodes(tree).find(node => hasClass(node, 'metric'));
  assert.match(text(metric), /施工中的线3跨 2 个项目 · 讨论中的不单数/);
  const card = projectCard(PROJECTS[0], threadCounts(threads), rootOf(EMPTY_MAP), []);
  assert.equal(card.discussionCount, 2);
  const html = renderToStaticMarkup(React.createElement(load('board/ProjectCard.jsx'), { card, onOpen() {} }));
  assert.match(html, /<strong>2<\/strong>条讨论中/);
});

test('inspector active cards prioritize blocked, then waiting, then next, never finish branches', async t => {
  const base = { project: 'shell', status: 'building', kind: 'main', next: '普通下一步', progress: { done: 2, total: 2 } };
  const threads = [{ ...base, name: 'normal', progress: { done: 1, total: 2 } }, { ...base, name: 'blocked', blocked_by: '等样例' }, { ...base, name: 'waiting' }, { ...base, name: 'branch', kind: 'branch' }];
  const api = homeApi({ threads }, { '/api/asks': { asks: [] }, '/api/asks/recipients': { recipients: [] } });
  const h = mounted('board/InspectorThreads.jsx', { api, agents: {}, avatars: {}, workspaces: [], sideWindows: [], onOpenBoard() {} });
  t.after(h.close); h.render(); await flush();
  h.all('button').find(node => node.props.role === 'tab' && text(node) === '施工中').props.onClick();
  const cards = h.all('button').filter(node => hasClass(node, 'active-thread-card'));
  const card = name => cards.find(node => nodes(node).some(child => child.type === 'h3' && text(child) === name));
  assert.match(text(card('normal')), /下一步：普通下一步/);
  assert.match(text(card('blocked')), /卡在：等样例/); assert.doesNotMatch(text(card('blocked')), /下一步：|✓ 计划全做完/);
  assert.match(text(card('waiting')), /等结题/); assert.match(text(card('waiting')), /计划全做完了，等主人结题或加下一项/);
  assert.doesNotMatch(text(card('branch')), /等结题/); assert.match(text(card('branch')), /下一步：/);
});

test('mapless projects put every main phase only in other and open existing detail callbacks', async t => {
  const at = index => `2026-11-0${9 - index}T00:00:00Z`;
  const threads = [
    { name: '讨论甲', kind: 'main', status: 'discussing', map_item: '' },
    { name: '讨论乙', kind: 'main', status: 'idea', map_item: '' },
    { name: '施工甲', kind: 'main', status: 'building', map_item: '' },
    { name: '施工乙', kind: 'main', status: 'doing', map_item: '' },
    { name: '完成甲', kind: 'main', status: 'done', map_item: '' },
    { name: '完成乙', kind: 'main', status: '已完成', map_item: '' },
    ...['discussing', 'building', 'done'].map(status => ({ name: `分支-${status}`, kind: 'branch', status, map_item: '' })),
  ].map((row, index) => ({ ...row, project: 'shell', updated_at: at(index) }));
  const mount = (rows, calls = [], opened = []) => {
    const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api: mapApi(EMPTY_MAP, calls, { threads: rows }), onOpenThread: name => opened.push(name) });
    t.after(h.close);
    return h;
  };
  const lineRows = tree => nodes(tree).filter(node => node.type === 'button' && hasClass(node, 'line-row'));
  const calls = [], opened = [];
  const h = mount(threads, calls, opened);
  h.render(); await flush();
  assert.match(text(h.render()), /还没有功能地图/);
  assert.equal(lineRows(h.render()).length, 0);
  for (const label of ['施工中', '讨论中', '完成']) {
    await mapView(h, label);
    assert.match(text(h.render()), /还没有线/);
  }
  await mapView(h, '其他');
  const tree = h.render();
  assert.doesNotMatch(text(tree), /还没有线|分支-/);
  const rows = lineRows(tree);
  assert.deepEqual(rows.map(row => text(nodes(row).find(node => node.type === 'strong'))), threads.slice(0, 6).map(row => row.name));
  for (const row of rows) row.props.onClick();
  assert.deepEqual(opened, threads.filter(thread => thread.kind === 'main').map(thread => thread.name));
  assert.equal(calls.filter(path => path.startsWith('/api/threads/')).length, 0, '分组不另外读详情');
  assert.deepEqual(calls.filter(path => path.startsWith('/api/threads?')), [
    '/api/threads?project=shell&kind=main&status=building&mapped=1&limit=50',
    '/api/threads?project=shell&kind=main&status=discussing&mapped=1&limit=50',
    '/api/threads?project=shell&kind=main&status=done&mapped=1&limit=50',
    '/api/threads?project=shell&kind=main&mapped=0&limit=50',
  ], '页签只读自己那一组');
  for (const remaining of [threads.filter(thread => thread.kind === 'branch'), []]) {
    const empty = mount(remaining);
    empty.render(); await flush(); await mapView(empty, '其他');
    assert.match(text(empty.render()), /还没有线/);
    assert.equal(lineRows(empty.render()).length, 0);
  }
  const doneOnly = mount([threads[4]]);
  doneOnly.render(); await flush(); await mapView(doneOnly, '其他');
  assert.doesNotMatch(text(doneOnly.render()), /还没有线/, '只有完成主线也不是没有线');
});

test('mapped projects show one group per entrance with no missing or repeated mains', async t => {
  const threads = [
    { name: '讨论', kind: 'main', status: 'discussing', map_item: '' },
    { name: '待挂施工', kind: 'main', status: 'building', map_item: '' },
    { name: '已挂施工', kind: 'main', status: 'building', map_item: 1 },
    { name: '待挂完成', kind: 'main', status: 'done', map_item: '' },
    { name: '已挂完成', kind: 'main', status: 'done', map_item: 1 },
    { name: '施工分支', kind: 'branch', status: 'building', map_item: '' },
    { name: '完成分支', kind: 'branch', status: 'done', map_item: '' },
  ].map((row, index) => ({ ...row, project: 'shell', updated_at: `2026-11-0${9 - index}T00:00:00Z` }));
  const tree = { items: [{ id: 1, text: '地图项', done: false, children: [], threads: [{ name: '已挂施工' }, { name: '已挂完成' }] }] };
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api: mapApi(tree, [], { threads }), onOpenThread() {} });
  t.after(h.close); h.render(); await flush();
  const rows = () => h.all('button').filter(node => hasClass(node, 'line-row'));
  assert.equal(rows().length, 0, '初始地图不展开也不混排线');
  const all = [];
  for (const [label, expected] of [['施工中', ['已挂施工']], ['讨论中', []], ['完成', ['已挂完成']], ['其他', ['讨论', '待挂施工', '待挂完成']]]) {
    await mapView(h, label);
    const names = rows().map(row => text(nodes(row).find(node => node.type === 'strong')));
    assert.deepEqual(names, expected);
    all.push(...names);
  }
  assert.equal(all.length, threads.filter(thread => thread.kind === 'main').length);
  assert.equal(new Set(all).size, all.length);
  await mapView(h, '地图'); openMap(h, '地图项'); await flush();
  assert.deepEqual(rows().map(row => text(nodes(row).find(node => node.type === 'strong'))), ['已挂施工', '已挂完成']);
});

for (const askCount of [2, 0]) test(`首页三格逐层跳转、同批施工线与待拍板${askCount}件`, async t => {
  const threads = [
    { name: '主线甲', project: 'shell', status: 'building', kind: 'main', updated_at: '2026-11-05T00:00:00Z' },
    { name: '分支乙', project: 'chef', status: 'doing', kind: 'branch', updated_at: '2026-11-04T00:00:00Z' },
    { name: '讨论丙', project: 'shell', status: 'discussing', updated_at: '2026-11-03T00:00:00Z' },
    { name: '归档丁', project: 'old', status: 'building', updated_at: '2026-11-02T00:00:00Z' },
    { name: '归档线', project: 'shell', status: 'building', archived: true, updated_at: '2026-11-01T00:00:00Z' },
  ];
  const asks = ASKS.slice(0, askCount), calls = [], routes = [];
  const projects = [...PROJECTS, { id: 'old', archived: true }];
  const home = homeApi({ threads }, { '/api/projects': projects, '/api/projects?archived=all': projects, '/api/asks': { asks } });
  const api = async path => { calls.push(path); return home(path); };
  const queued = [{ workspace: 'w', parent: 'main', thread: '主线甲', count: 3, since: new Date(Date.now() - 120000).toISOString() }, { workspace: 'w', parent: 'main', thread: '', count: 1, since: 'invalid' }];
  const onRoute = route => { routes.push(j(route)); h.render({ route }); };
  const h = mounted('board/BoardPage.jsx', { api, queued, orders: [], workspaces: [{ id: 'w', displayName: '工作区甲' }], route: { layer: 'projects' }, onRoute });
  t.after(h.close); h.render(); await flush(); h.render(); await flush();
  const metrics = () => h.all('button').filter(n => hasClass(n, 'metric'));
  assert.equal(metrics().length, 3);
  assert.equal(text(nodes(metrics()[0]).find(n => n.type === 'strong')), '2');
  const nav = nodes(h.render()).find(n => n.type === 'nav');
  assert.doesNotMatch(text(nav), /待拍板/);
  metrics()[0].props.onClick(); await flush();
  assert.deepEqual(routes.at(-1), { layer: 'active' });
  const active = nodes(h.render()).find(n => n.type?.name === 'BoardActiveLines');
  assert.equal(active.props.total, 2, '标题数和首页那格同一个数');
  const lines = mounted('board/BoardActiveLines.jsx', active.props);
  t.after(lines.close); lines.render(); await flush();
  assert.match(text(lines.render()), /施工中的线 · 2/);
  const rows = lines.all('button').filter(n => hasClass(n, 'board-summary-row'));
  assert.deepEqual(rows.map(row => text(nodes(row).find(n => n.type === 'strong'))), ['主线甲', '分支乙'], '归档项目里的线不列');
  rows[1].props.onClick();
  assert.deepEqual(routes.at(-1), { layer: 'thread', name: '分支乙' });
  h.render({ route: { layer: 'active' } }); await flush();
  h.all('button').find(n => hasClass(n, 'crumb-link')).props.onClick(); await flush();
  assert.deepEqual(routes.at(-1), { layer: 'projects' });
  metrics()[1].props.onClick(); await flush();
  assert.deepEqual(routes.at(-1), { layer: 'pending' });
  assert.equal(h.all('button').filter(n => hasClass(n, 'ask-reply-open')).length, askCount);
  if (!askCount) assert.match(text(h.render()), /没有等你拍的事/);
  h.all('button').find(n => hasClass(n, 'crumb-link')).props.onClick(); await flush();
  const beforeQueue = calls.length;
  metrics()[2].props.onClick(); await flush();
  assert.deepEqual(routes.at(-1), { layer: 'queued' });
  assert.equal(calls.length, beforeQueue, '排队层复用快照，不扫地图或候选');
  const queue = nodes(h.render()).find(n => n.type?.name === 'BoardQueuedWindows');
  const queueTree = queue.type(queue.props), queueRows = nodes(queueTree).filter(n => hasClass(n, 'board-summary-row'));
  assert.equal(queueRows.length, 2);
  assert.match(text(queueRows[0]), /工作区甲主线甲排着 3 条已等 2 分钟/);
  assert.equal(queueRows[1].type, 'div');
  assert.match(text(queueRows[1]), /已等 —/);
  queueRows[0].props.onClick(); assert.deepEqual(routes.at(-1), { layer: 'thread', name: '主线甲' });
  h.render({ route: { layer: 'queued' } }); await flush();
  h.all('button').find(n => hasClass(n, 'crumb-link')).props.onClick();
  assert.deepEqual(routes.at(-1), { layer: 'projects' });
});

test('施工中层按页：120 条点两次「再看 50 条」拿全不重；翻到第三页后过一次十秒轮询，已翻出的不丢、新线在最前', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const threads = Array.from({ length: 120 }, (_, i) => ({ name: `施工 ${i}`, project: 'shell', kind: 'main', status: 'building', updated_at: String(5000 - i) }));
  const calls = [], home = homeApi({ threads }), api = async path => { calls.push(path); return home(path); };
  const timers = { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: id => clearInterval(id) };
  const h = mounted('board/BoardActiveLines.jsx', { api, total: 120, projects: PROJECTS, onOpenThread() {} }, 'default', timers);
  t.after(h.close); h.render(); await flush();
  const names = () => h.all('button').filter(n => hasClass(n, 'board-summary-row')).map(row => text(nodes(row).find(n => n.type === 'strong')));
  const pageEnd = () => { const more = nodes(h.render()).find(n => n.type?.name === 'PageMore'); return more && more.type(more.props); };
  assert.equal(names().length, 50);
  assert.equal(pageEnd().props.moreText, '再看 50 条');
  pageEnd().props.onMore(); await flush();
  pageEnd().props.onMore(); await flush();
  assert.equal(names().length, 120); assert.equal(new Set(names()).size, 120);
  assert.equal(pageEnd(), null, '拿全以后没有「再看」');
  assert.equal(calls.filter(path => path.startsWith('/api/threads?status=building&limit=50&cursor=')).length, 2);
  threads.push({ name: '新线', project: 'shell', kind: 'main', status: 'building', updated_at: '9999' });
  const before = calls.length;
  t.mock.timers.tick(10000); await flush();
  assert.deepEqual(calls.slice(before), ['/api/threads?status=building&limit=50'], '轮询只重读第一页');
  assert.equal(names()[0], '新线'); assert.equal(names().length, 121); assert.equal(new Set(names()).size, 121);
});

test('whole-read check flags each kind of whole read and passes the paged forms', () => {
  const whole = ['/api/threads', '/api/threads?unassigned=1', '/api/threads?project=shell', '/api/asks?state=closed', '/api/maps/shell', `/api/maps/${encodeURIComponent('甲 项目')}`, '/api/thread-watches', '/api/thread-watches?limit=20'];
  const paged = ['/api/threads?counts=project', '/api/threads?unassigned=1&limit=50', '/api/asks?state=closed&limit=20', '/api/asks?state=closed&id=1', '/api/asks', '/api/threads?status=building&limit=50', '/api/maps/shell?root=1', '/api/maps/shell?parent=', '/api/maps/shell?parent=2', '/api/maps/shell?item=3',
    '/api/thread-watches?open=1', '/api/thread-watches?ended=1&limit=20', '/api/threads/x?part=plan', '/api/threads/x', '/api/thread-watches/x'];
  assert.deepEqual(wholeReads([...whole, ...paged]), whole);
});

test('every board layer, including ungrouped, map tab and inspector tab reads paged without whole-list requests', async t => {
  const projects = [...PROJECTS, { id: 'old', name: '旧项目', archived: true }];
  const threads = [
    ...THREADS.map((thread, i) => ({ ...thread, updated_at: `2026-11-0${i + 1}` })),
    { name: '根项自己的线', project: 'shell', kind: 'main', status: 'doing', map_item: 1, updated_at: '2026-11-05' },
    { name: '细分上的线', project: 'shell', kind: 'main', status: 'doing', map_item: 3, updated_at: '2026-11-06', discussion_log_count: 2, settled: '定了' },
    { name: '没挂图的讨论', project: 'shell', kind: 'main', status: 'discussing', updated_at: '2026-11-07' },
    { name: '没有项目', project: '', kind: 'main', status: 'doing', updated_at: '2026-11-08' },
    { name: '项目表里没有', project: 'ghost', kind: 'main', status: 'idea', updated_at: '2026-11-09' },
    { name: '归档项目里的', project: 'old', kind: 'main', status: 'doing', updated_at: '2026-11-10' },
    { name: '私有', project: '', kind: '', status: 'idea', space: 'private', owner: 'fixture-heng', updated_at: '2026-11-11' },
  ];
  const watches = [{ id: 1, thread: '私有', owner: 'fixture-heng', waiting_for: '等', fire_at: '2030-01-01T00:00:00Z', state: 'active' }, { id: 2, thread: '细分上的线', owner: 'fixture-heng', waiting_for: '等过', fire_at: '2026-01-01T00:00:00Z', state: 'done', ended_at: '2026-01-02T00:00:00Z', ended_why: 'fired' }];
  const detail = name => ({ ...threads.find(thread => thread.name === name), plan: [], log: [] });
  const home = homeApi({ threads, maps: { shell: THREE_LEVEL_TREE, chef: EMPTY_MAP }, watches }, {
    '/api/projects': projects, '/api/projects?archived=all': projects,
    [`/api/threads/${encodeURIComponent('细分上的线')}`]: () => detail('细分上的线'),
  });
  const seen = {};
  const walk = async (label, run) => { const calls = seen[label] = []; await run(async path => { calls.push(path); return home(path); }); };
  const mount = (file, props) => { const h = mounted(file, props); t.after(h.close); return h; };
  const children = ['BoardActiveLines', 'BoardUngrouped', 'BoardPrivate', 'BoardWatches'];
  const page = route => walk(route.layer, async api => {
    const h = mount('board/BoardPage.jsx', { api, route, queued: [], orders: [], workspaces: [], onRoute() {} });
    h.render(); await flush(); h.render(); await flush();
    for (const child of nodes(h.render()).filter(node => children.includes(node.type?.name))) {
      const inner = mount(`board/${child.type.name}.jsx`, child.props);
      inner.render(); await flush(); inner.render(); await flush();
    }
  });
  for (const layer of ['projects', 'ungrouped', 'active', 'pending', 'queued', 'settings', 'private', 'watches']) await page({ layer });
  await page({ layer: 'thread', name: '细分上的线' });
  await walk('map', async api => {
    const h = mount('board/BoardPage.jsx', { api, route: { layer: 'map', project: 'shell' }, queued: [], orders: [], workspaces: [], onRoute() {} });
    h.render(); await flush();
    for (const label of ['大类', '小类', '细分']) { openMap(h, label); h.render(); await flush(); }
    for (const label of ['施工中', '讨论中', '完成', '其他', '地图']) await mapView(h, label);
  });
  await walk('inspector', async api => {
    const h = mount('board/InspectorThreads.jsx', { api, agents: {}, avatars: {}, workspaces: [], sideWindows: [], onOpenBoard() {} });
    h.render(); await flush();
    for (const label of ['待拍板', '讨论中', '项目', '施工中']) { h.all('button').find(n => n.props.role === 'tab' && text(n) === label).props.onClick(); h.render(); await flush(); }
  });
  assert.ok(seen.map.some(path => path === `/api/maps/shell?parent=3`), '地图真展开到了第三层');
  assert.ok(seen.map.some(path => path.endsWith('?part=plan')), '展开层读了计划');
  assert.equal(seen.map.filter(path => /^\/api\/threads\/[^?]+$/.test(path)).length, 0, '地图层的详情读只有 part=plan');
  assert.ok(seen.watches.some(path => path.startsWith('/api/thread-watches?ended=1')), '盯梢页真读了');
  assert.ok(seen.ungrouped.includes('/api/threads?counts=project'));
  for (const [label, calls] of Object.entries(seen)) assert.deepEqual(wholeReads(calls), [], label);
});

test('新层空/未知分清，盯梢说明删除但卡片保留，空holder显示横线', async t => {
  const Queued = load('board/BoardQueuedWindows.jsx');
  assert.match(text(Queued({ queued: [], workspaces: [] })), /现在没有排队的窗/);
  assert.match(text(Queued({ queued: null, workspaces: [] })), /排队状态读不到/);
  assert.doesNotMatch(text(Queued({ queued: null, workspaces: [] })), /没有排队/);
  const active = mounted('board/BoardActiveLines.jsx', { api: homeApi({ threads: [] }), projects: [] });
  t.after(active.close); active.render(); await flush();
  assert.match(text(active.render()), /现在没有施工中的线/);
  const watch = { id: 1, owner: 'one', thread: '盯梢甲', waiting_for: '等回复', state: 'active', fire_at: new Date().toISOString() };
  const h = mounted('board/BoardWatches.jsx', { api: homeApi({ threads: [], watches: [watch] }), recipients: [] });
  t.after(h.close); h.render(); await flush();
  assert.doesNotMatch(text(h.render()), /一条线一个盯梢|鼠自己写脚本/);
  assert.match(text(h.render()), /盯梢甲.*等回复/);
  assert.equal(h.all('button').filter(n => n.props['aria-label'] === '停盯梢：盯梢甲').length, 1);
  const detail = { name: '空持有', status: 'building', holder: '', plan: [], branches: [{ name: '分支', holder: '' }], asks: [] };
  const html = renderToStaticMarkup(React.createElement(load('board/BoardThread.jsx'), { detail }));
  assert.doesNotMatch(html, /在谁手里|thread-holder|branch-holder/, '没人拿着就不写占位');
  const ungrouped = mounted('board/BoardUngrouped.jsx', { api: homeApi({ threads: [detail] }), items: { lineCount: 1, strayProjects: [], orders: [] } });
  t.after(ungrouped.close); ungrouped.render(); await flush();
  assert.doesNotMatch(text(ungrouped.render()), /没人拿着/); assert.match(text(ungrouped.render()), /空持有—/);
});

test('方案值整段就是一个认得出的文件路径才是链接，点了按原路径交给右栏打开；几份文件加说明的一段话、认不出或没有文件上下文是纯文字', () => {
  const Thread = load('board/BoardThread.jsx');
  const detail = path => ({ ...BUILDING_REPLY, design_doc: path });
  const opened = [];
  const designDoc = props => {
    const h = mounted('board/BoardThread.jsx', props);
    const node = nodes(h.render()).find(n => n.type?.name === 'DesignDoc');
    h.close();
    return node.type(node.props);
  };
  for (const [path, location, rest] of [['/srv/docs/a.md', 'disk', 'srv/docs/a.md'], ['C:\\docs\\a.md', 'disk:C', 'docs/a.md'], ['~/x.md', 'home', 'x.md']]) {
    const link = designDoc({ detail: detail(path), fileContext: { deviceId: 'dev-1' }, onOpenFile: target => opened.push(target) });
    assert.equal(text(link), path, '链接上显示原路径');
    link.props.onClick();
    assert.deepEqual(j(opened.pop()), { deviceId: 'dev-1', location, path: rest });
    assert.ok(renderToStaticMarkup(React.createElement(Thread, { detail: detail(path), fileContext: { deviceId: 'dev-1' }, onOpenFile() {} })).includes(`>${path}</button></dd>`), path);
  }
  const sentences = ['~/docs/a.md（§1）、~/docs/b.md（§2）', '~/docs/a.md 和 ~/docs/b.md', '/srv/docs/a.md；/srv/docs/b.md', 'C:\\docs\\a.md，见第二节', '~/docs/a.md\t~/docs/b.md'];
  for (const props of [...['docs/a.md', ...sentences].map(path => ({ detail: detail(path), fileContext: { deviceId: 'dev-1' }, onOpenFile() {} })), { detail: detail('/srv/docs/a.md') }]) {
    const html = renderToStaticMarkup(React.createElement(Thread, props));
    assert.ok(html.includes(`<dd>${props.detail.design_doc}</dd>`), props.detail.design_doc);
    assert.equal(designDoc(props), props.detail.design_doc, props.detail.design_doc);
  }
});

test('分支一行：对得上副窗（含收起的）出左栏同一张头像，对不上或副窗还没读到出空圆位', () => {
  const Thread = load('board/BoardThread.jsx');
  const detail = { ...BUILDING_REPLY, branches: [{ name: '在跑的分支', status: 'building' }, { name: '收起的分支', status: 'building' }, { name: '没窗的分支', status: 'done' }] };
  const sideWindows = [
    { id: 'side-old', displayName: '旧窗', side: { branch: '在跑的分支', collected: true } },
    { id: 'side-live', displayName: '新窗', mouseName: '甲鼠', side: { branch: '在跑的分支', collected: false } },
    { id: 'side-folded', displayName: '收着', side: { branch: '收起的分支', collected: true } },
    { id: 'side-other', displayName: '别的', side: { branch: '另一条线 · 分支', collected: false } },
  ];
  const avatars = { 'side-old': 'blob:old', 'side-live': 'blob:live', 'side-folded': 'blob:folded', 'side-other': 'blob:other' };
  const rows = renderToStaticMarkup(React.createElement(Thread, { detail, sideWindows, avatars })).split('class="branch-row"').slice(1);
  assert.equal(rows.length, 3);
  assert.match(rows[0], /<img class="branch-avatar" src="blob:live" alt="甲鼠"/, '几扇对上先取没收起的');
  assert.match(rows[1], /<img class="branch-avatar" src="blob:folded"/, '收起没归档的照样认');
  assert.match(rows[2], /<i class="branch-avatar" aria-hidden="true"><\/i><strong>没窗的分支/);
  assert.doesNotMatch(rows[2], /<img/);
  const unread = renderToStaticMarkup(React.createElement(Thread, { detail, sideWindows: null, avatars }));
  assert.doesNotMatch(unread, /<img/, '副窗还没读到不猜头像');
  assert.equal(unread.match(/<i class="branch-avatar"/g).length, 3);
});

test('大章进度条按下面所有叶子算：直属全是分组时也不是 0，悬停提示用同一组数；没子项的大章不画条', async t => {
  const leaf = (id, done) => ({ id, text: `叶${id}`, done, threads: [], children: [] });
  const tree = { project: 'shell', progress: { done: 4, total: 8 }, items: [
    { id: 1, text: '四、分组大章', done: false, threads: [], children: [
      { id: 11, text: '组一', done: false, threads: [], children: [leaf(111, true), leaf(112, true), { id: 113, text: '组一里的组', done: false, threads: [], children: [leaf(1131, true), leaf(1132, false)] }] },
      { id: 12, text: '组二', done: false, threads: [], children: [leaf(121, false), leaf(122, false)] },
    ] },
    { id: 2, text: '八、全是叶子', done: false, threads: [], children: [leaf(21, false), leaf(22, false)] },
    { id: 3, text: '没子项的大章', done: true, threads: [], children: [] },
  ] };
  const h = mounted('board/BoardMap.jsx', { project: PROJECTS[0], api: mapApi(tree), onOpenThread() {} });
  t.after(h.close); h.render(); await flush();
  const head = label => h.all('button').find(n => hasClass(n, 'map-item-head') && text(n).includes(label));
  const bar = label => nodes(head(label)).find(n => n.type === 'span' && n.props.className === 'progress');
  const tip = label => nodes(head(label)).find(n => n.props.children?.props?.className === 'progress').props.text;
  assert.equal(tip('四、分组大章'), '3 / 6 项做完了');
  assert.equal(bar('四、分组大章').props.children.props.style.width, '50%');
  assert.equal(tip('八、全是叶子'), '0 / 2 项做完了');
  assert.equal(bar('八、全是叶子').props.children.props.style.width, '0%');
  assert.equal(bar('没子项的大章'), undefined);
});
