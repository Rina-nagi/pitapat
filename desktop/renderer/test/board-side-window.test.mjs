import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDeviceClient } from '../src/deviceClient.js';
import { flush, load, mounted, nodes, plain, text } from './board-test-harness.mjs';

const THREAD = { name: '<img onerror=thread>', goal: '想聊聊', holder: '', plan: [], branches: [] };
const WORKSPACES = [{ id: 'architect', displayName: 'Architect', windows: ['main'], lockedMouse: false }];
const AGENTS = { main: { displayName: '<img onerror=main>' } };
const MAIN = { workspace: 'architect', window: 'main', problem: null };
const failed = (message, status = 500, code) => Object.assign(new Error(message), { status, code });

const {
  queuedGroupCount, workspaceSideState, awakeSidesFor, matchingSideWindow, windowKnown,
} = load('board/board-side-window.js', '*');

test('副窗纯函数只认同一份快照：排队读不到不是 0，匹配看 workspace/thread/collected，名册要 agents 与 workspace 都有', () => {
  const sides = [
    { id: 'one', displayName: '一号', workspace: 'architect', side: { parent: 'main', parentThread: '想法', collected: false } },
    { id: 'two', displayName: '二号', workspace: 'architect', side: { parent: 'main', parentThread: '别的', collected: true } },
  ];
  assert.equal(queuedGroupCount(null), null);
  assert.equal(queuedGroupCount([]), 0);
  assert.equal(queuedGroupCount([{ parent: 'a' }, { parent: 'b' }]), 2);
  assert.deepEqual(plain(workspaceSideState([{ workspace: 'architect', awake: 1, limit: 3 }], 'architect')), { workspace: 'architect', awake: 1, limit: 3 });
  assert.deepEqual(plain(awakeSidesFor(sides, 'architect').map(item => item.id)), ['one']);
  assert.equal(matchingSideWindow(sides, 'architect', '想法').id, 'one');
  assert.equal(matchingSideWindow(sides, 'architect', '别的'), null, '收了的不算排队开好');
  assert.equal(windowKnown('one', { one: {} }, [{ id: 'architect', windows: ['one'] }], []), false, '名册有 id 但名字没到，不算能显示的窗口');
  assert.equal(windowKnown('one', { one: {} }, [{ id: 'architect', windows: ['one'] }], sides), true);
  assert.equal(windowKnown('one', { one: { displayName: '一号' } }, [{ id: 'architect', windows: [] }], sides), false);
});

test('项目页同时保留待拍板三态和 queued 第三格；读不到都不冒充 0', () => {
  const BoardProjects = load('board/BoardProjects.jsx');
  const common = { cards: [], totals: { active: 0, activeProjects: 0 }, pendingCount: 0, pendingState: 'ok', discovery: { mode: 'readonly' }, ungrouped: { threads: [], orders: [] }, onOpenProject() {} };
  const known = renderToStaticMarkup(React.createElement(BoardProjects, { ...common, queued: [{}, {}] }));
  assert.match(known, /排队中的窗/);
  assert.match(known, /<strong>2<\/strong>/);
  const loading = renderToStaticMarkup(React.createElement(BoardProjects, { ...common, pendingCount: null, pendingState: 'loading', queued: [] }));
  assert.match(known, /待拍板<\/small><strong>0<\/strong>/);
  assert.match(loading, /待拍板<\/small><strong><span[^>]*role="status">读取中<\/span><\/strong>/);
  const unknown = renderToStaticMarkup(React.createElement(BoardProjects, { ...common, pendingCount: null, pendingState: 'failed', queued: null }));
  assert.match(unknown, /待拍板<\/small><strong><span[^>]*role="alert">读不到<\/span><\/strong>/);
  assert.match(unknown, /排队中的窗<\/small><strong>读不到<\/strong>/);
  assert.ok(!/排队中的窗[\s\S]*<strong>0<\/strong>/.test(unknown));
});

test('设置层不读看板主资源，且别层留下的 offline/error 不能挡住设置页', async t => {
  const calls = [];
  const api = async route => {
    calls.push(route);
    if (route === '/api/asks') throw new Error('家里连不上');
    if (route === '/api/projects' || route === '/api/threads') throw new Error('PROJECTS_500');
    throw new Error(`unexpected ${route}`);
  };
  const h = mounted('board/BoardPage.jsx', { api, route: { layer: 'projects' }, onRoute() {} });
  t.after(h.close);
  h.render(); await flush();
  const projectsTree = h.render();
  const readProblem = tree => nodes(tree).some(node => ['BoardLayerError', 'BoardOffline'].includes(node.type?.name));
  assert.ok(readProblem(projectsTree), '项目层读不到要显示');
  const topNote = tree => text(nodes(tree).find(node => node.props?.className === 'board-top-note'));
  assert.equal(topNote(projectsTree), '项目状态', '看板顶上那句说整个看板，每一页都一样');
  const beforeSettings = calls.length;
  const tree = h.render({ route: { layer: 'settings' } });
  await flush();
  assert.equal(calls.length, beforeSettings, 'settings effect 不读 projects/threads/asks');
  assert.ok(nodes(tree).some(node => node.type?.name === 'BoardSettings'), '设置页排在旧 offline/error 判断前面');
  assert.equal(topNote(tree), '项目状态', '设置页顶上那句也不说成「项目发现设置」');
  assert.ok(!readProblem(tree));
  assert.doesNotMatch(text(tree), /这一层读不到|家里连不上/);
});

function timers() {
  let serial = 0;
  const intervals = new Map(), timeouts = new Map(), clearedIntervals = [];
  return {
    env: {
      setInterval(fn, ms) { const id = ++serial; intervals.set(id, { fn, ms }); return id; },
      clearInterval(id) { clearedIntervals.push(id); intervals.delete(id); },
      setTimeout(fn, ms) { const id = ++serial; timeouts.set(id, { fn, ms }); return id; },
      clearTimeout(id) { timeouts.delete(id); },
    },
    intervals, timeouts, clearedIntervals,
  };
}

function baseProps(overrides = {}) {
  return {
    api: async route => route === '/api/main-agent' ? MAIN : null,
    thread: THREAD,
    workspaces: WORKSPACES,
    agents: AGENTS,
    sideWindows: [],
    sideWindowWorkspaces: [{ workspace: 'architect', awake: 0, limit: 3 }],
    refreshSideWindows: async () => {},
    onOpenWindow() {}, onNotice() {}, onRoute() {}, onShowWorkspace() {},
    ...overrides,
  };
}

const WORKSPACES_TWO = [...WORKSPACES, { id: 'attic', displayName: 'Attic', windows: ['main-a'], lockedMouse: false }];
const NO_MAIN = { workspace: null, window: null, problem: 'missing' };

const openButton = h => h.all('button').find(node => ['开副窗聊', '去那个窗口', '正在开副窗…', '正在等窗口列表…'].includes(text(node)));
const forwardButton = h => h.all('button').find(node => ['和主窗聊', '正在转…'].includes(text(node)));
const picker = h => h.all('select')[0];

test('设了主 Agent 默认选中它的工作区；没设不预选，不选时两个钮都灰（变异：默认选第一个 ⇒ 红）', async t => {
  const withMain = mounted('board/BoardThreadActions.jsx', baseProps({ workspaces: WORKSPACES_TWO }));
  t.after(withMain.close);
  withMain.render(); await flush(); withMain.render();
  assert.equal(picker(withMain).props.value, 'architect');
  assert.equal(openButton(withMain).props.disabled, false);
  assert.equal(forwardButton(withMain).props.disabled, false);

  const noMain = mounted('board/BoardThreadActions.jsx', baseProps({
    workspaces: WORKSPACES_TWO,
    api: async route => route === '/api/main-agent' ? NO_MAIN : null,
  }));
  t.after(noMain.close);
  noMain.render(); await flush(); noMain.render();
  assert.equal(picker(noMain).props.value, '', '没设主 Agent 不预选，更不能默认选第一个');
  assert.equal(openButton(noMain).props.disabled, true);
  assert.equal(forwardButton(noMain).props.disabled, true);
  assert.match(text(noMain.render()), /主 Agent 还没设好：还没选哪个工作区代表主 Agent。/, 'problem 照实说人话');
  assert.deepEqual(noMain.all('option').map(node => node.props.value), ['', 'architect', 'attic'], '下拉列全部工作区');
  picker(noMain).props.onChange({ target: { value: 'attic' } });
  noMain.render();
  assert.equal(openButton(noMain).props.disabled, false, '手动选了就能点');
});

test('迟到的默认值不盖人手选：先手选、默认值再回，POST 仍带人选的工作区（B2）', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const posts = [];
  const h = mounted('board/BoardThreadActions.jsx', baseProps({
    workspaces: WORKSPACES_TWO,
    api: async (route, init) => {
      if (route === '/api/main-agent') { await gate; return MAIN; }
      if (route === '/api/board/thread/side-window') { posts.push(init?.body || {}); return { id: 'side-9', existing: true }; }
      return null;
    },
  }));
  t.after(h.close);
  h.render(); await flush(); h.render();
  picker(h).props.onChange({ target: { value: 'attic' } });
  h.render();
  release(); await flush(); h.render();
  assert.equal(picker(h).props.value, 'attic', '迟到的默认值不许盖过手选');
  await openButton(h).props.onClick(); await flush();
  assert.equal(posts[0]?.workspace, 'attic', '实际 POST 带的是人选的工作区');
});

test('开副窗和转交同帧互锁，转交失败留选择和原因、可再试', async t => {
  const writes = [], gates = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const api = (route, { method } = {}) => {
    if (route === '/api/main-agent') return Promise.resolve(MAIN);
    assert.equal(method, 'POST');
    writes.push(route);
    return gates[writes.length - 1].promise;
  };
  const h = mounted('board/BoardThreadActions.jsx', baseProps({ api })); t.after(h.close);
  h.render(); await flush(); h.render();
  const open = openButton(h).props.onClick, forward = forwardButton(h).props.onClick;
  const opening = open(); await forward();
  assert.equal(writes.length, 1);
  gates[0].reject(failed('暂时开不了'));
  await opening;
  assert.match(text(h.render()), /暂时开不了/);
  const forwarding = forward(); await forward(); await open();
  assert.equal(writes.length, 2);
  gates[1].reject(failed('暂时递不了'));
  await forwarding;
  assert.match(text(h.render()), /暂时递不了/);
  assert.equal(picker(h).props.value, 'architect');
  const retry = forward();
  gates[2].resolve({ window: 'main', target: 'main' });
  await retry;
  assert.doesNotMatch(text(h.render()), /暂时递不了/);
  assert.match(text(h.render()), /已把.*交给/);
});

test('开副窗请求同步锁连点、POST 带选中的工作区；201 等名册和工作区都认识后才跳并提示，外来名字只当字', async t => {
  let resolveOpen; const bodies = [];
  const api = async (route, options = {}) => {
    if (route === '/api/main-agent') return MAIN;
    if (route === '/api/board/thread/side-window') {
      bodies.push(options.body);
      return new Promise(resolve => { resolveOpen = resolve; });
    }
    throw new Error(`unexpected ${route}`);
  };
  const opened = [], notices = [];
  const clock = timers();
  const h = mounted('board/BoardThreadActions.jsx', baseProps({ api, onOpenWindow: id => opened.push(id), onNotice: value => notices.push(value) }), 'default', clock.env);
  t.after(h.close);
  h.render(); await flush(); h.render();
  const button = openButton(h);
  const first = button.props.onClick();
  const second = button.props.onClick();
  assert.equal(bodies.length, 1);
  assert.deepEqual(plain(bodies[0]), { workspace: 'architect', thread: THREAD.name });
  resolveOpen({ ok: true, status: 201, id: 'side-one' });
  await first; await second; await flush(); h.render();
  assert.deepEqual(opened, [], '名册未认识前不跳空白聊天');
  h.render({ agents: { ...AGENTS, 'side-one': {} }, workspaces: [{ ...WORKSPACES[0], windows: ['main', 'side-one'] }] });
  await flush(); h.render();
  assert.deepEqual(opened, [], '只有 id、窗口名还没到时也不跳');
  h.render({
    agents: { ...AGENTS, 'side-one': { displayName: '<img onerror=side>' } },
    workspaces: [{ ...WORKSPACES[0], windows: ['main', 'side-one'] }],
    sideWindows: [{ id: 'side-one', displayName: '<img onerror=side>', workspace: 'architect', side: { parent: 'main', parentThread: THREAD.name, collected: false } }],
  });
  await flush(); h.render();
  assert.deepEqual(opened, ['side-one']);
  assert.deepEqual(notices, ['已打开「<img onerror=side>」并跳到聊天']);
  const html = renderToStaticMarkup(h.render());
  assert.ok(!html.includes('<img onerror=side>'));
});

test('这条线在选中的工作区已有醒着副窗：钮变「去那个窗口」，直接跳不发 POST', async t => {
  let posts = 0;
  const api = async (route, options = {}) => {
    if (route === '/api/main-agent') return MAIN;
    if (route === '/api/board/thread/side-window') { posts++; return { ok: true, status: 201, id: 'new' }; }
    throw new Error(`unexpected ${route}`);
  };
  const opened = [];
  const h = mounted('board/BoardThreadActions.jsx', baseProps({
    api,
    sideWindows: [{ id: 'side-old', displayName: '旧副窗', workspace: 'architect', side: { parent: 'main', parentThread: THREAD.name, collected: false } }],
    agents: { ...AGENTS, 'side-old': { displayName: '旧副窗' } },
    workspaces: [{ ...WORKSPACES[0], windows: ['main', 'side-old'] }],
    onOpenWindow: id => opened.push(id),
  }));
  t.after(h.close);
  h.render(); await flush(); h.render();
  const button = openButton(h);
  assert.equal(text(button), '去那个窗口');
  button.props.onClick(); await flush();
  assert.deepEqual(opened, ['side-old']);
  assert.equal(posts, 0, '已有副窗不重复开');
});

test('开好后 10 秒名册仍没有就留在原地提示，不在迟到后把人拽走', async t => {
  const clock = timers(), opened = [];
  const h = mounted('board/BoardThreadActions.jsx', baseProps({
    api: async route => route === '/api/main-agent' ? MAIN : { ok: true, status: 201, id: 'late' },
    onOpenWindow: id => opened.push(id),
  }), 'default', clock.env);
  t.after(h.close);
  h.render(); await flush(); h.render();
  await openButton(h).props.onClick(); await flush(); h.render();
  const timeout = [...clock.timeouts.values()].find(timer => timer.ms === 10000);
  assert.ok(timeout);
  timeout.fn(); h.render();
  assert.match(text(h.render()), /开好了，在窗口列表里/);
  h.render({ agents: { ...AGENTS, late: { displayName: '迟到' } }, workspaces: [{ ...WORKSPACES[0], windows: ['main', 'late'] }] });
  await flush(); h.render();
  assert.deepEqual(opened, []);
});

test('202 进入排队幕列醒着副窗；只在这一幕 5 秒刷新，出现匹配副窗后按名册规则自动跳', async t => {
  const clock = timers(), opened = [], notices = [];
  let refreshes = 0;
  const awake = [{ id: 'side-a', displayName: '主窗 · A', workspace: 'architect', side: { parent: 'main', parentThread: 'A', collected: false } }];
  const h = mounted('board/BoardThreadActions.jsx', baseProps({
    api: async route => route === '/api/main-agent' ? MAIN : { ok: true, queued: true, workspace: 'architect', thread: THREAD.name },
    sideWindows: awake,
    sideWindowWorkspaces: [{ workspace: 'architect', awake: 1, limit: 1 }],
    agents: { ...AGENTS, 'side-a': { displayName: '主窗 · A' } },
    workspaces: [{ ...WORKSPACES[0], windows: ['main', 'side-a'] }],
    refreshSideWindows: async () => { refreshes++; },
    onOpenWindow: id => opened.push(id), onNotice: value => notices.push(value),
  }), 'default', clock.env);
  t.after(h.close);
  h.render(); await flush(); h.render();
  await openButton(h).props.onClick(); await flush(); h.render();
  let body = text(h.render());
  assert.match(body, /Architect 的副窗已经满了/);
  assert.match(body, /当前 1 \/ 1 个副窗醒着/);
  assert.match(body, /主窗 · A/);
  const poll = [...clock.intervals.values()].find(timer => timer.ms === 5000);
  assert.ok(poll);
  await poll.fn();
  assert.equal(refreshes, 1);
  h.render({
    sideWindows: [...awake, { id: 'side-b', displayName: '主窗 · B', workspace: 'architect', side: { parent: 'main', parentThread: THREAD.name, collected: false } }],
    agents: { ...AGENTS, 'side-a': {}, 'side-b': { displayName: '主窗 · B' } },
    workspaces: [{ ...WORKSPACES[0], windows: ['main', 'side-a', 'side-b'] }],
  });
  await flush(); h.render();
  assert.deepEqual(opened, ['side-b']);
  assert.deepEqual(notices, ['已打开「主窗 · B」并跳到聊天']);
});

test('离开排队幕立即停 5 秒读取', async t => {
  const clock = timers();
  const h = mounted('board/BoardThreadActions.jsx', baseProps({
    api: async route => route === '/api/main-agent' ? MAIN : { ok: true, queued: true, workspace: 'architect', thread: THREAD.name },
  }), 'default', clock.env);
  t.after(h.close);
  h.render(); await flush(); h.render();
  await openButton(h).props.onClick(); await flush(); h.render();
  const pollId = [...clock.intervals.entries()].find(([, timer]) => timer.ms === 5000)[0];
  h.all('button').find(node => text(node) === '返回这条线').props.onClick();
  h.render();
  assert.ok(clock.clearedIntervals.includes(pollId));
});

test('开副窗失败照后台原因显示；无正文 404 说后台太旧，409 锁定工作区显示人话', async t => {
  const old = mounted('board/BoardThreadActions.jsx', baseProps({
    api: async (route) => {
      if (route === '/api/main-agent') return MAIN;
      if (route === '/api/board/thread/side-window') throw failed('HTTP 404', 404);
      throw new Error(`unexpected ${route}`);
    },
  }));
  t.after(old.close);
  old.render(); await flush(); old.render();
  await openButton(old).props.onClick(); await flush(); old.render();
  assert.match(text(old.render()), /这台后台太旧，没有这项/);

  const business = mounted('board/BoardThreadActions.jsx', baseProps({
    api: async route => {
      if (route === '/api/main-agent') return MAIN;
      if (route === '/api/board/thread/side-window') throw failed('锁定工作区不开副窗', 409, 'locked_workspace');
      throw new Error(`unexpected ${route}`);
    },
  }));
  t.after(business.close);
  business.render(); await flush(); business.render();
  await openButton(business).props.onClick(); await flush(); business.render();
  assert.match(text(business.render()), /锁定工作区不开副窗/);
  assert.ok(!text(business.render()).includes('locked_workspace'), '错误码不许糊上去');
  assert.doesNotMatch(text(business.render()), /后台太旧/);
});

test('主 Agent 五种 problem 各显示一句人话，不显示错误码（变异：显示错误码 ⇒ 红）', async t => {
  const COPIES = {
    missing: '还没选哪个工作区代表主 Agent。',
    invalid: '主 Agent 设置文件坏了，需要重新选择工作区。',
    unknown_workspace: '原来选的主 Agent 工作区已经不在了。',
    no_window: '主 Agent 工作区里一个窗口都没有。',
    ambiguous: '主 Agent 工作区里有不止一只主窗，现在认不出该找谁。',
  };
  for (const [problem, copy] of Object.entries(COPIES)) {
    const h = mounted('board/BoardThreadActions.jsx', baseProps({
      workspaces: WORKSPACES_TWO,
      api: async route => (route === '/api/main-agent' ? { workspace: null, window: null, problem } : null),
    }));
    t.after(h.close);
    h.render(); await flush(); h.render();
    const shown = text(h.render());
    assert.ok(shown.includes(`主 Agent 还没设好：${copy}`), `${problem} 要显示那句人话`);
    assert.ok(!shown.includes(problem), `${problem} 的错误码不许糊上去`);
    assert.equal(picker(h).props.value, '', `${problem} 不预选`);
  }
});

test('主 Agent 初读失败：不预选、钮灰，但手动选工作区后照样能开（不能把按钮永久锁死）', async t => {
  let posts = 0;
  const h = mounted('board/BoardThreadActions.jsx', baseProps({
    workspaces: WORKSPACES_TWO,
    api: async (route, options = {}) => {
      if (route === '/api/main-agent') throw failed('暂时没连上', 500);
      if (route === '/api/board/thread/side-window') { posts++; return { ok: true, queued: true, workspace: options.body.workspace, thread: THREAD.name }; }
      throw new Error(`unexpected ${route}`);
    },
  }));
  t.after(h.close);
  h.render(); await flush(); h.render();
  assert.match(text(h.render()), /暂时没连上/);
  assert.equal(openButton(h).props.disabled, true);
  picker(h).props.onChange({ target: { value: 'attic' } });
  h.render();
  assert.equal(openButton(h).props.disabled, false);
  await openButton(h).props.onClick(); await flush(); h.render();
  assert.equal(posts, 1);
  assert.match(text(h.render()), /Attic 的副窗已经满了/);
});

test('转交入口：和主窗聊使用共用小紫按钮，没选工作区时跟一行短说明', async t => {
  const h = mounted('board/BoardThreadActions.jsx', baseProps({ api: async () => null }));
  t.after(h.close);
  h.render(); await flush(); h.render();
  assert.equal(text(forwardButton(h)), '和主窗聊');
  for (const button of [forwardButton(h), openButton(h)]) {
    assert.equal(button.props['data-ui-control'], 'button');
    assert.equal(button.props['data-variant'], 'primary');
    assert.equal(button.props['data-size'], 'compact');
  }
  assert.equal(text(openButton(h)), '开副窗聊');
  assert.equal(text(h.all('small')[0]), '先选一个工作区，再开副窗或和主窗聊。');
});

function forwardClient(status, response) {
  const device = { id: 'local', kind: 'local', state: 'ready' };
  const source = { devices: () => [device], subscribe: () => () => {}, localBridge: () => null,
    connection: async () => ({ baseUrl: 'http://127.0.0.1:43210', token: 'board-forward-fixture' }) };
  const bodies = [];
  const client = createDeviceClient(source, 'local', async (url, options) => {
    const route = new URL(url).pathname;
    if (route === '/api/main-agent') return Response.json(MAIN);
    assert.equal(route, '/api/board/thread/forward');
    assert.equal(options.method, 'POST');
    bodies.push(JSON.parse(options.body));
    return Response.json(response, { status });
  });
  return { client, bodies };
}

const FORWARD_RESULTS = [
  ['main', { target: 'main', window: 'main' }, `已把「${THREAD.name}」交给 Architect 的主窗「<img onerror=main>」。`],
  ['side', { target: 'side', window: 'side-one' }, `已把「${THREAD.name}」交给 Architect 在这条线上的副窗「<img onerror=side>」。`],
  ['side 排队', { target: 'side', window: 'side-one', queued: true }, `Architect 这条线的副窗已满，「${THREAD.name}」已排队；有空位就递过去。`],
  ['main_agent 不猜工作区列表', { target: 'main_agent', window: 'main' }, `Architect 这边没有能接的主窗，也没有这条线的副窗，已把「${THREAD.name}」交给主 Agent「<img onerror=main>」。`],
  ['main_agent 排队主语', { target: 'main_agent', window: 'main', queued: true }, `「${THREAD.name}」已交给主 Agent，它那边副窗已满，正在排队；有空位就递过去。`],
  ['无 target 旧后台', { window: 'main' }, `已把「${THREAD.name}」转给 Architect 的主窗，它的回话在那个窗口里看得到。`],
  ['名册没有窗口名', { target: 'side', window: 'unknown' }, `已把「${THREAD.name}」交给 Architect 在这条线上的副窗「那个窗口」。`],
];
for (const [label, result, copy] of FORWARD_RESULTS) test(`转交回执：${label}`, async t => {
  const status = result.queued ? 202 : 200;
  const { client, bodies } = forwardClient(status, { ok: true, status, workspace: 'architect', thread: THREAD.name, ...result });
  t.after(client.dispose);
  const opened = [];
  const h = mounted('board/BoardThreadActions.jsx', baseProps({
    api: client.api, onOpenWindow: id => opened.push(id),
    agents: { ...AGENTS, 'side-one': { displayName: '<img onerror=side>' }, 'other-side': { displayName: '另条线' } },
    workspaces: [{ ...WORKSPACES[0], windows: ['other-side'] }, { id: 'control', windows: ['main'] }],
    sideWindows: [{ id: 'other-side', workspace: 'architect', side: { parentThread: '不是这条线', collected: true } }],
  }));
  t.after(h.close);
  h.render(); await flush(); h.render();
  await forwardButton(h).props.onClick(); await flush(); h.render();
  assert.deepEqual(bodies, [{ workspace: 'architect', thread: THREAD.name }]);
  const shown = h.all('p').find(node => node.props.className === 'idea-action-message');
  assert.equal(text(shown), copy + (result.queued ? '' : '去那个窗口'));
  const html = renderToStaticMarkup(h.render());
  assert.ok(!html.includes('<img onerror='), '外来线名和窗口名只当字');
  assert.deepEqual(opened, [], '回执不自动跳走');
  const go = h.all('button').find(node => text(node) === '去那个窗口');
  assert.equal(Boolean(go), !result.queued, 'queued 优先，排队不显示跳窗钮');
  if (go) { go.props.onClick(); assert.deepEqual(opened, [result.window]); }
});

test('开副窗409 home_identity_pending：恢复按钮并显示后台原话', async t => {
  const h = mounted('board/BoardThreadActions.jsx', baseProps({
    api: async route => {
      if (route === '/api/main-agent') return MAIN;
      assert.equal(route, '/api/board/thread/side-window');
      throw failed('这个工作区还没有家里身份', 409, 'home_identity_pending');
    },
  }));
  t.after(h.close);
  h.render(); await flush(); h.render();
  const request = openButton(h).props.onClick();
  assert.equal(text(openButton(h)), '正在开副窗…');
  await request; await flush();
  assert.equal(text(openButton(h)), '开副窗聊');
  assert.equal(openButton(h).props.disabled, false);
  assert.equal(text(h.all('p').find(node => node.props.className === 'idea-action-message')), '这个工作区还没有家里身份');
});

const UNAVAILABLE = '这个工作区没有窗口，主 agent 也没设好';
const FORWARD_ERRORS = [
  ...['missing', 'invalid', 'unknown_workspace'].map(problem => [problem, 409, { error: UNAVAILABLE, code: 'main_agent_unavailable', problem }, `${UNAVAILABLE} 请去设置页选主 Agent。`]),
  ['no_window', 409, { error: UNAVAILABLE, code: 'main_agent_unavailable', problem: 'no_window' }, `${UNAVAILABLE} 主 Agent 的工作区还没有窗口，请先在那里开一个。`],
  ['ambiguous', 409, { error: UNAVAILABLE, code: 'main_agent_unavailable', problem: 'ambiguous' }, `${UNAVAILABLE} 主 Agent 的工作区主窗不止一个，分不清该交给谁。`],
  ['没有 problem', 409, { error: UNAVAILABLE, code: 'main_agent_unavailable' }, UNAVAILABLE],
  ['未知 problem', 409, { error: UNAVAILABLE, code: 'main_agent_unavailable', problem: 'future' }, UNAVAILABLE],
  ['thread_not_found', 404, { error: '这条线不在了', code: 'thread_not_found' }, '这条线不在了'],
  ['thread_unreadable', 502, { error: '这条线读不到，稍后再试', code: 'thread_unreadable' }, '这条线读不到，稍后再试'],
  ['forward_window_missing', 404, { error: '目标窗口不在了', code: 'forward_window_missing' }, '目标窗口不在了'],
  ['工作区不在了', 404, { error: 'unknown workspace' }, 'unknown workspace'],
  ['5xx 无 code', 500, { error: 'side window "side-one" could not be resumed' }, '没递过去。side window "side-one" could not be resumed'],
];
for (const [label, status, response, copy] of FORWARD_ERRORS) test(`转交错误经过 deviceClient：${label}`, async t => {
  const { client } = forwardClient(status, response);
  t.after(client.dispose);
  const h = mounted('board/BoardThreadActions.jsx', baseProps({ api: client.api }));
  t.after(h.close);
  h.render(); await flush(); h.render();
  await forwardButton(h).props.onClick(); await flush(); h.render();
  assert.equal(text(h.all('p').find(node => node.props.className === 'idea-action-message')), copy);
  assert.equal(h.all('button').some(node => text(node) === '去那个窗口'), false);
  assert.equal(forwardButton(h).props.disabled, false, '失败可以重试');
});

test('deviceClient 409 仅透传字符串 problem；没带或不是字符串就没有这个键', async t => {
  for (const data of [{ problem: 'no_window' }, {}, { problem: null }, { problem: 3 }]) {
    const { client } = forwardClient(409, { error: UNAVAILABLE, code: 'main_agent_unavailable', ...data });
    t.after(client.dispose);
    await assert.rejects(client.api('/api/board/thread/forward', { method: 'POST', body: {} }), error => {
      assert.equal(Object.hasOwn(error, 'problem'), typeof data.problem === 'string');
      if (typeof data.problem === 'string') assert.equal(error.problem, data.problem);
      assert.equal(error.status, 409); assert.equal(error.code, 'main_agent_unavailable');
      return true;
    });
  }
});

const failureParts = h => nodes(h.render()).filter(node => ['ReadFailure', 'ActionFailure'].includes(node.type?.name)).map(node => node.type(node.props)).filter(Boolean);
const failureText = h => failureParts(h).map(text).join('');
const failureButton = (h, label) => failureParts(h).flatMap(nodes).find(node => node.props?.onClick && text(node) === label);

test('手机传 rereadable：主 Agent、副窗清单读不到说清楚并能重新读取；桌面不传不出这颗钮', async t => {
  let mainReads = 0, refreshes = 0, fail = true;
  const api = async route => {
    if (route !== '/api/main-agent') return null;
    mainReads++;
    if (fail) throw failed('后台忙', 503);
    return MAIN;
  };
  const props = baseProps({ api, sideWindows: null, refreshSideWindows: () => { refreshes++; } });
  const reread = h => failureButton(h, '重新读取');
  const desk = mounted('board/BoardThreadActions.jsx', props); t.after(desk.close);
  desk.render(); await flush(); desk.render();
  assert.equal(reread(desk), undefined);
  const phone = mounted('board/BoardThreadActions.jsx', { ...props, rereadable: true }); t.after(phone.close);
  phone.render(); await flush();
  assert.match(failureText(phone), /主 Agent 读不到（.*后台忙.*）；副窗清单读不到。/);
  const before = mainReads;
  fail = false; reread(phone).props.onClick(); phone.render(); await flush();
  assert.equal(mainReads, before + 1, '重读 /api/main-agent');
  assert.equal(refreshes, 1, '重读副窗清单');
  assert.doesNotMatch(failureText(phone), /主 Agent 读不到/);
  assert.match(failureText(phone), /副窗清单读不到/);
  phone.render({ sideWindows: [] }); assert.equal(failureText(phone), '', '都读到了就不再出');
});

test('手机传 deskHint / retryable：主窗不止一个、没窗口补「请到电脑上处理」，连不上和 5xx 给「重新试」重发同一下；桌面原样', async t => {
  const posts = []; let reply;
  const api = async route => {
    if (route === '/api/main-agent') return MAIN;
    posts.push(route);
    throw reply;
  };
  const unavailable = problem => Object.assign(failed('主 Agent 现在接不了', 409, 'main_agent_unavailable'), { problem });
  const retry = h => failureButton(h, '重新试');
  const phone = mounted('board/BoardThreadActions.jsx', baseProps({ api, deskHint: true, retryable: true, rereadable: true })); t.after(phone.close);
  const desk = mounted('board/BoardThreadActions.jsx', baseProps({ api })); t.after(desk.close);
  for (const h of [phone, desk]) { h.render(); await flush(); h.render(); }
  const press = async (h, button) => { await button(h).props.onClick(); await flush(); return text(h.render()) + failureText(h); };

  reply = unavailable('ambiguous');
  assert.match(await press(phone, forwardButton), /主窗不止一个，分不清该交给谁。请到电脑上处理：收掉主 Agent 工作区里多出来的主窗，或在设置页换一个主 Agent。/);
  assert.equal(retry(phone), undefined, '要人处理的不给重新试');
  assert.doesNotMatch(await press(desk, forwardButton), /请到电脑上处理/);
  reply = unavailable('no_window');
  assert.match(await press(phone, forwardButton), /请到电脑上处理：在主 Agent 的工作区开一个窗口。/);

  reply = failed('后台忙', 503);
  await press(phone, forwardButton);
  const sent = posts.length;
  await retry(phone).props.onClick(); await flush();
  assert.deepEqual(posts.slice(sent), ['/api/board/thread/forward'], '重新试重发刚才那一下');
  assert.equal((await press(desk, forwardButton), retry(desk)), undefined);

  reply = new Error('家里连不上');
  await press(phone, openButton);
  await retry(phone).props.onClick(); await flush();
  assert.equal(posts.at(-1), '/api/board/thread/side-window');

  reply = failed('参数不对', 400);
  const body = await press(phone, forwardButton);
  assert.match(body, /参数不对/);
  assert.equal(retry(phone), undefined); assert.doesNotMatch(body, /请到电脑上处理/);
});
