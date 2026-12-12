'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { closeWithTest } = require('./server-cli-fixture.cjs');

const LOCAL_TOKEN = 'home-data-local-test-token';
const HOME_TOKEN = 'home-data-upstream-test-token';
const PROJECTS = [{ id: 'app', name: 'Application', prefix: 'APP' }];
const HUMAN_FIELD = 'pending_owner';

function threadRow(name = '主线 · 一') {
  return {
    thread: name,
    owner: 'fixture-mouse',
    project: 'app',
    status: '进行中',
    goal: 'goal',
    next: 'next',
    blocked: '依赖',
    [HUMAN_FIELD]: '要拍板',
    kind: '主线',
    parent: '',
    map_item: 7,
    holder: 'fixture-holder',
    updated: '2026-10-21',
    settled: '定稿A',
    design_doc: 'docs/a.md',
    discussion_log: [{ date: '2026-10-01', who: 'a', what: 'd1', phase: '讨论中' }],
    archived_at: null,
    source: 'fixture',
    plan: [{ idx: 1, done: false, text: 'one', order: 'APP-001' }],
    branches: [{ thread: '分支一', status: '待办', holder: '', progress: { done: 0, total: 1 } }],
  };
}

function mapTree() {
  return {
    project: 'app',
    generated_at: 'now',
    progress: { done: 0, total: 1 },
    items: [{
      id: 7, project: 'app', parent_id: '', idx: 1, text: 'root', legacy_done: false, done: false,
      threads: [{ thread: '主线 · 一', status: '进行中', holder: 'fixture-holder', progress: { done: 0, total: 1 } }],
      children: [],
    }],
  };
}

function askRow(overrides = {}) {
  return {
    id: 'ask-1', thread: '主线 · 一', project: 'app', text: '怎么定',
    asked_by: 'fixture-mouse', asked_at: '2026-10-22T00:00:00Z', asked_at_estimated: false,
    order_id: 'APP-001', state: 'open', reply: null, closed: null, ...overrides,
  };
}

async function fakeHome(t) {
  // sockets 和 requests 同下标：同一个连接复用时 remotePort 一样，用来认「连接是池子里那条」。
  const state = { requests: [], sockets: [], hang: null, drop: null, partial: null, status: new Map(), delay: new Map(), orders: [], onCreate: null };
  // 写线程会先发一次 GET 预读、再发同路径的写：这三个开关照 status / delay 的写法
  // 认「METHOD 路径」，只写路径就跟以前一样不分方法、两条都中。
  const armed = (setting, req) => {
    if (!setting) return false;
    const match = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (.*)$/.exec(setting);
    return match ? match[1] === req.method && match[2] === req.url : setting === req.url;
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined; } catch { body = null; }
      state.requests.push({ method: req.method, path: req.url, body,
        authorized: req.headers.authorization === `Bearer ${HOME_TOKEN}` });
      state.sockets.push(req.socket.remotePort);
      if (armed(state.hang, req)) return;
      // 收下了请求、那头也办了，回话之前把连接掐掉：客户端说不清成没成。
      if (armed(state.drop, req)) { req.socket.destroy(); return; }
      // 回了头、body 只写一截就掐：content-length 说 500，实际到不了那么多。
      // 头和那几个字节得真到客户端（隔一拍再掐），同一拍里 writeHead+write+destroy 客户端
      // 根本收不到头，走的是 request.on('error')，到不了读懂半截的那一支（C-011 B）。
      if (armed(state.partial, req)) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
        res.write('{"id":"half');
        setTimeout(() => req.socket.destroy(), 50);
        return;
      }
      const forced = state.status.get(`${req.method} ${req.url}`) || state.status.get(req.url);
      if (forced) {
        res.writeHead(forced.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(forced.body));
        return;
      }
      const url = new URL(req.url, 'http://fixture');
      if (req.method === 'GET' && state.read) {
        const answer = state.read(url);
        if (answer !== undefined) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(answer));
          return;
        }
      }
      let payload;
      if (req.method === 'GET' && url.pathname === '/api/threads') {
        let rows = [threadRow(), { ...threadRow('字面 owner'), owner: 'fixture-literal' }];
        const owners = url.searchParams.getAll('owner'), names = url.searchParams.getAll('thread');
        if (owners.length) rows = rows.filter(row => owners.includes(row.owner));
        if (names.length) rows = rows.filter(row => names.includes(row.thread));
        payload = url.searchParams.has('counts') ? { counts: [{ project: 'app', lines: rows.length }] }
          : { threads: rows, ...(url.searchParams.has('limit') ? { nextCursor: null } : {}), generated_at: 'now' };
      } else if (req.method === 'GET' && url.pathname.startsWith('/api/threads/')) {
        payload = threadRow(decodeURIComponent(url.pathname.slice('/api/threads/'.length)));
      } else if (req.method === 'POST' && /^\/api\/threads\/[^/]+\/asks$/.test(url.pathname)) {
        payload = { ask: askRow({
          thread: decodeURIComponent(url.pathname.split('/')[3]), text: body.text,
          asked_by: body.who, order_id: body.order || null,
        }) };
      } else if (req.method === 'GET' && url.pathname === '/api/asks/recipients') {
        payload = { recipients: [
          { id: 'fixture-mouse', name: '潮' },
          { id: 'side-identity', name: '副窗身份' },
          { id: 'server-only', name: '服务器鼠' },
        ] };
      } else if (req.method === 'GET' && url.pathname === '/api/asks') {
        payload = { asks: [askRow()] };
      } else if (req.method === 'POST' && /^\/api\/asks\/[^/]+\/reply$/.test(url.pathname)) {
        payload = {
          ask: askRow({ state: 'replied', reply: { ...body, at: '2026-10-22T00:01:00Z' } }),
          undelivered: ['offline-window'],
        };
      } else if (req.method === 'POST' && /^\/api\/asks\/[^/]+\/close$/.test(url.pathname)) {
        payload = {
          ask: askRow({ state: 'closed', closed: { by: body.who, decision: body.decision, at: '2026-10-22T00:02:00Z' } }),
          order: { id: 'APP-001', resumed: true },
        };
      } else if (req.method === 'POST' && url.pathname === '/api/threads') {
        payload = { ok: true, data: { ...threadRow(body.thread), ...body, status: '新想法', updated: 'today' } };
      } else if (['PATCH', 'PUT', 'POST'].includes(req.method) && url.pathname.startsWith('/api/threads/')) {
        payload = { ok: true, data: threadRow() };
      } else if (req.method === 'GET' && url.pathname === '/api/map-items') {
        const item = { id: 7, parent_id: null, text: 'root', done: false };
        if (url.searchParams.has('root')) payload = { project: 'app', progress: { done: 0, total: 1 }, has_items: true };
        else if (url.searchParams.has('item')) payload = { project: 'app', item };
        else payload = { project: 'app', item: url.searchParams.get('parent') ? item : null,
          items: url.searchParams.get('parent') ? [] : [{ ...item, children_count: 0, children_done: 0, thread_count: 1, leaf_progress: { done: 0, total: 1 } }],
          threads: url.searchParams.get('parent') ? [{ thread: '主线 · 一', status: '进行中', holder: 'fixture-holder', kind: '主线', progress: { done: 0, total: 1 } }] : [] };
      } else if (url.pathname === '/api/map-items' || url.pathname.startsWith('/api/map-items/')) {
        payload = { ok: true, data: mapTree().items[0] };
      } else if (req.method === 'GET' && url.pathname === '/api/projects') {
        payload = [
          { id: 'server-app', name: 'ServerApp', prefix: 'SRV', description: 'd', color: 'c', icon: 'i', sort_order: 1, repo_url: 'u' },
          { id: '77cf0ca6', name: '壳子', prefix: 'PJ', description: null, color: null, icon: null, sort_order: 2, repo_url: null },
        ];
      } else if (req.method === 'GET' && url.pathname === '/api/projects/prefix-suggestion') {
        if (!url.searchParams.get('name')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_project_name', detail: 'name 不能是空的' }));
          return;
        }
        payload = { prefix: 'SUG' };
      } else if (req.method === 'POST' && url.pathname === '/api/projects') {
        // 测试自己扮「档案在途那一刻闯进来的东西」：写文件进刚建的文件夹、按前缀拒、压住先到的那发。
        const override = state.onCreate && state.onCreate(body);
        if (override) {
          const reply = () => {
            const answer = override.decide ? override.decide() : override;
            res.writeHead(answer.status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(answer.body));
          };
          if (override.delayMs) setTimeout(reply, override.delayMs); else reply();
          return;
        }
        // 服务器那边多回颜色、图标、排序、说明：每一个口子都只透界面和鼠认的那几样。
        payload = { id: 'new-server-project', name: body.name, prefix: body.prefix || 'AUTO',
          description: '服务器那一份的说明', color: '#123456', icon: 'flask', sort_order: 7, created_at: 'now' };
      } else if (req.method === 'GET' && url.pathname === '/api/orders') {
        const rows = [
          { id: 'APP-001', project_id: 'app', status: 'in_progress', assignee: 'one', title: 'one' },
          { id: 'APP-002', project_id: 'app', status: 'closed', assignee: 'other', title: 'two' },
          ...state.orders,
        ];
        const limit = url.searchParams.get('limit');
        payload = limit
          ? { orders: rows.slice(0, Number(limit)), nextCursor: rows.length > Number(limit) ? 'older' : null }
          : rows;
      } else if (req.method === 'GET' && url.pathname === '/api/orders/APP-001') {
        const since = url.searchParams.get('since');
        payload = {
          id: 'APP-001', status: 'in_progress',
          timeline: url.searchParams.get('full') === '1'
            ? '[{"status":"submitted","comment":"全文正文"}]'
            : '[{"status":"submitted","comment":"全文（旧版，加 full=1 看全文）"}]',
          logs: since
            ? [{ id: 3, detail: 'new' }]
            : [{ id: 2, detail: 'old' }, { id: 3, detail: 'new' }],
        };
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'not_found', message: '没有这条线' } }));
        return;
      }
      const reply = () => {
        res.writeHead(req.method === 'POST' && (url.pathname === '/api/threads' || url.pathname.endsWith('/asks')) ? 201 : 200,
          { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      // 家里很慢：这一样东西回话要等这么久（看方法 + 原样路径，查询串不算）。
      const delayMs = state.delay.get(`${req.method} ${url.pathname}`);
      if (delayMs) setTimeout(reply, delayMs); else reply();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.stop = async () => {
    server.closeAllConnections?.();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  };
  await closeWithTest(t, state.stop);
  return state;
}

async function boot(t, { home = null, humanField = HUMAN_FIELD, windows = null, workspaceList = null, mainAgent: mainAgentWorkspace = null } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-data-'));
  const tokenFile = path.join(directory, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: LOCAL_TOKEN }), { mode: 0o600 });
  let homeBridge = null;
  if (home) {
    const homeTokenFile = path.join(directory, 'home-token.json');
    fs.writeFileSync(homeTokenFile, JSON.stringify({ token: HOME_TOKEN }), { mode: 0o600 });
    homeBridge = { privateUrl: home.url, publicUrl: home.url, tokenFile: homeTokenFile,
      ...(home.kind ? { kind: home.kind } : {}),
      ...(humanField ? { humanField } : {}) };
  }
  const workspaces = workspaceList || [
    { id: 'seat', displayName: '潮', workDir: directory,
      homeIdentity: { id: 'fixture-mouse', aliases: ['潮'] } },
    { id: 'plain-seat', displayName: 'Plain', workDir: path.join(directory, 'plain') },
  ];
  const raw = windows || [
    { id: 'one', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
      homeIdentity: { id: 'fixture-mouse', aliases: ['潮'] } },
    { id: 'plain', workspace: 'plain-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
  ];
  if (mainAgentWorkspace) {
    fs.writeFileSync(path.join(directory, 'main-agent.json'), JSON.stringify({ workspace: mainAgentWorkspace }));
  }
  const agents = raw.map(agent => normalizeAgent(agent, workspaces));
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(directory, 'test.db'),
    archivePath: path.join(directory, 'archive.jsonl'),
    projectsDir: path.join(directory, 'projects'),
    projectDiscoveryFile: path.join(directory, 'project-discovery.json'),
    claudeAccountsDir: path.join(directory, 'accounts'),
    tokenFile,
    projects: PROJECTS,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    homeBridge, workspaces,
  };
  const ctx = build({ config, agents, roster: raw });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, agent = 'one', token = LOCAL_TOKEN) => {
    const response = await fetch(base + route, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(agent ? { 'X-Mousecrew-Agent': agent } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await response.json(); } catch {}
    return { status: response.status, body: json };
  };
  await closeWithTest(t, async () => {
    ctx.homeBridge?.destroy();
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { call, ctx, directory };
}

module.exports = {
  LOCAL_TOKEN, HOME_TOKEN, PROJECTS, HUMAN_FIELD, threadRow, mapTree, askRow, fakeHome, boot,
};
