// 这几份测试共用的帮手；一条测试正文都别放这里。
require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const childProcess = require('node:child_process');
const { execFileSync } = require('child_process');
const { EventEmitter, once } = require('events');
const { PassThrough } = require('stream');
const { DatabaseSync } = require('node:sqlite');
const { createDeliveryFlowStub } = require('./delivery-flow-stub.cjs');
const { closeWithTest } = require('./server-cli-fixture.cjs');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const express = require('express');
const { build, start } = require('../src/server');
const { load, normalizeAgent, validateAgents } = require('../src/config');
const { autoWashSettings } = require('../src/lib/auto-wash');
const { capabilitiesFor } = require('../src/lib/runner-capabilities');
const { buildIdentity } = require('../src/lib/identity');
const { migrateWorkspaceIdentity } = require('../src/lib/workspace-identity-migration');
const homeRoster = require('../src/lib/homeRoster');
const homeTargets = require('../src/lib/homeTargets');
const { collectAssignees } = require('../src/lib/side-briefing');
const McpConfig = require('../src/lib/McpConfig');
const { open } = require('../src/db');
const claudeProjectDirectory = require('../kit/import/claudeProjectDirectory');
const windowAvatarPath = require('../kit/windowAvatarPath');
const workspaceAvatarPath = require('../src/lib/workspace-avatar-path');
const { createWorkspaceArchive } = require('../src/lib/workspace-archive');
const { createSideQueue } = require('../src/lib/side-queue');
const { createWorkspacesRouter } = require('../src/routes/workspaces');
const TelegramConfig = require('../src/lib/telegram-config');
const TelegramBotBridge = require('../src/lib/telegram-bot-bridge');
const { CAPABILITIES, loadServerManifest } = require('../src/lib/server-manifest');
const { readDeviceResources } = require('../src/lib/device-resources');
const bus = require('../src/lib/event-bus');
const DmAttachments = require('../src/lib/dm-attachments');
const createProjectCandidates = require('../src/lib/project-candidates');
const { OFFLINE } = require('../src/routes/home-data');

// 每个 boot() 的收尾都挂在自己的 t.after 上，但 node:test 的钩子按登记顺序跑、前面一个抛了
// 后面的全不跑。测试常把「删临时目录」登记在 boot 之前，Windows 上那一下碰着还开着的
// SQLite 会抛 EBUSY，boot 的收尾就永远轮不到，服务器 / watcher / socket 全留着、进程不退出。
// 文件末尾兜一次：谁还没收就在这儿收。
const liveBoots = new Set();
// 收尾先关后删：把管理员里的子进程放掉，并等到它们真退了再删目录
// （Windows 上子进程的工作目录拿着临时目录，删不掉；产品 destroy 只发信号、不等退，
// 而且 stop() 一进来就把 rt.proc 清成 null，所以 boot() 那儿另外登记了一份）。
async function destroyAllProcesses(manager, spawned) {
  const children = new Set(spawned);
  for (const runtime of manager.instances.values()) if (runtime.proc) children.add(runtime.proc);
  await manager.destroyAll();
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    await new Promise(resolve => child.once('exit', resolve));
  }
  spawned.clear();
}

test.after(async () => {
  for (const release of [...liveBoots]) await release();
  liveBoots.clear();
});
const ROOT_VERSION = require('../package.json').version;
const LEGACY_SIDE_BASELINE = require('./fixtures/legacy-side-baseline.json');
const perms = require('./permission-fixture');

// Route-level tests.
//
// Everything else in this suite proves the *decisions* are right: canWork says no,
// the state table refuses an edge. None of that proves the decision is
// actually consulted on the way through. Delete a check from a handler and a suite made
// only of unit tests stays green while the gate is wide open.
//
// So these tests speak HTTP. If an enforcement point is removed from a route, one of them
// goes red.

const TOKEN = 'test-token-abcdefghijklmnop';

function telegramResponse(result, ok = true) {
  return { ok, json: async () => ({ ok, result }) };
}

function flushEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

function fakeShellProcess(pid = 998877) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc._mousecrewSpawnedAt = [Date.now(), Date.now()];
  proc.stdin = { writable: true, end() {} };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => {};
  return proc;
}


// Terminal transport on purpose: dispatch treats those as pull-mode and returns without
// touching a process, so no test ever spawns a CLI.
const CREW = [
  { id: 'backend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'auditor', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'frontend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
].map(normalizeAgent);

const REMOTE_GATE_CREW = [
  { id: 'backend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'auditor', transport: 'remote', repos: ['server'] },
  { id: 'frontend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
].map(normalizeAgent);

// `t` is required: cleanup is registered with t.after() so it runs even when an
// assertion throws. Without that, a failing test leaves its HTTP server listening and the
// runner never exits — a suite that hangs the moment it goes red is barely more useful
// than one that never goes red at all, because you cannot tell the two apart.
async function boot(t, crew = CREW, configOverrides = {}, rawRoster = crew, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-routes-'));
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }));
  fs.chmodSync(tokenFile, 0o600);
  const rosterDocument = Array.isArray(rawRoster) ? { agents: rawRoster } : rawRoster;
  const roster = JSON.parse(JSON.stringify(rosterDocument.agents));
  const workspaces = JSON.parse(JSON.stringify(rosterDocument.workspaces || []));
  fs.writeFileSync(agentsFile, JSON.stringify({
    ...(workspaces.length ? { workspaces } : {}),
    agents: roster,
  }, null, 2));

  // 交付流程：这个现场没有工作区、也没有主 agent，三格真档案在这里解析不出来；
  // 给一份「已经定好、此刻能派」的替身（test/delivery-flow-stub.cjs，只此一份）。
  // 传 deliveryFlow: false 的现场拿到真档案（空的），只有测这一层的测试这么用。
  const { deliveryFlow: flowFixture = true, ...overrides } = configOverrides;
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'),
    claudeAccountsDir: path.join(dir, 'claude-accounts'),
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces,
    ...overrides,
  };
  let ctx = null;
  let server = null;
  const closed = { value: false };
  const release = async () => {
    if (closed.value) return;
    closed.value = true;
    // Tearing the bridge down fails its in-flight sends home, and each failure writes
    // to the logbook: let those land before the logbook below is closed.
    if (ctx?.homeBridge) {
      ctx.homeBridge.destroy();
      await new Promise(resolve => setImmediate(resolve));
    }
    if (ctx) {
      // Detach before closing the store: the hub and dispatcher are subscribed to a
      // module-level bus, and a later test's emit would otherwise reach this closed one.
      ctx.meetings.detach();
      ctx.projectDocuments.detach();
      if (ctx.browserMcp) ctx.browserMcp.destroy();
      ctx.hub.detach();
      ctx.dispatcher.detach();
      if (ctx.browserClient) ctx.browserClient.destroy();
      ctx.lifetick.stop();
      ctx.threadWatcher.stop();
      await ctx.manager.destroyAll();
    }
    // fetch() keeps its sockets alive, and server.close() waits for every one of them —
    // without this the suite hangs after the last assertion passes.
    // HTTP stops before the store closes, as the product's own shutdown does: a member
    // booted in this process may still be reconnecting, and a read landing on a closed
    // store answers 500.
    if (server?.closeAllConnections) server.closeAllConnections();
    await new Promise((resolve) => { if (server?.listening) server.close(resolve); else resolve(); });
    if (ctx) {
      ctx.logbook.close();
      await ctx.store.close();
    }
  };
  liveBoots.add(release);
  ctx = build({ config, agents: crew, roster, agentsFile }, flowFixture === false ? deps : {
    ...deps,
    deliveryFlow: deps.deliveryFlow || createDeliveryFlowStub({
      ...(flowFixture === true ? {} : { cells: flowFixture }),
      onStamp: (order, flow) => ctx.store.order.setDeliveryFlow.run(JSON.stringify(flow), order.id),
    }),
  });
  // 产品 stop() 一进来就把 rt.proc 清成 null，收尾等不到它；在这儿把每一只起过的子进程记下来。
  const spawned = new Set();
  const spawnDefault = ctx.manager.deps.spawn || childProcess.spawn;
  ctx.manager.deps.spawn = (...args) => {
    const child = spawnDefault(...args);
    spawned.add(child);
    return child;
  };
  server = http.createServer(ctx.app);
  // 后台和测试共用一个事件循环：测试在两次请求之间同步干活超过保活时限（5 秒加 1 秒缓冲），
  // 下一拍后台的保活计时器会先于读到已写出的请求把复用的连接掐掉（fetch failed / ECONNRESET）。
  // 关掉它，闲着的连接留给 fetch 自己关、收尾的 closeAllConnections 全关。
  server.keepAliveTimeout = 0;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await closeWithTest(t, () => release().then(() => { liveBoots.delete(release); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, route, body, { token = TOKEN, agent = null } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(agent ? { 'X-Mousecrew-Agent': agent } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, body: json };
  };

  return { call, ctx, base, dir, agentsFile, spawned, server, close: release };
}


async function dmSentFixture(t) {
  const workspaces = [{ id: 'dm-seat', displayName: 'DM fixture', workDir: os.tmpdir(),
    homeIdentity: { id: 'fixture-mouse', aliases: ['Fixture Mouse'] } }];
  const raw = [
    { id: 'dm-main', homeIdentity: { id: 'fixture-mouse', aliases: [] } },
    { id: 'dm-side', homeIdentity: { id: 'fixture-mouse-s12345678', aliases: [] },
      side: { parent: 'dm-main', parentThread: 'dm-topic', branch: 'dm-branch', collected: true } },
  ].map(window => ({ ...window, workspace: 'dm-seat', transport: 'terminal', terminal: { adapter: 'none' } }));
  const h = await boot(t, raw.map(window => normalizeAgent(window, workspaces)), {
    homeBridge: { kind: 'mousecrew', privateUrl: 'http://127.0.0.1:1' },
  }, { workspaces, agents: raw });
  const sentWindow = () => h.ctx.homeBridge.dmSent.windowFor(h.ctx.manager.list())?.id || null;
  return { ...h, sentWindow, processToken: h.ctx.scopedTokens.create('dm-side') };
}


/** Create an order and put it in a given state without going through the guarded routes. */
function place(ctx, id, status) {
  ctx.store.db.prepare('UPDATE work_orders SET status = ? WHERE id = ?').run(status, id);
}

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

function makeRepo(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mousecrew-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  fs.writeFileSync(path.join(dir, `${name}.txt`), name);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', `add ${name}`);
  return { dir, commit: git(dir, 'rev-parse', 'HEAD') };
}

function addOrigin(t, repo) {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-origin-'));
  t.after(() => fs.rmSync(remote, { recursive: true, force: true }));
  git(remote, 'init', '--bare', '-q');
  git(repo.dir, 'remote', 'add', 'origin', remote);
  git(repo.dir, 'push', '-q', '-u', 'origin', 'main');
  return remote;
}

function deliveryNote(commit, overrides = {}) {
  // Returns spreadable request fields: `...deliveryNote(commit)` in a transition body.
  const types = (overrides.kind || '普通').split('、');
  const delivery = {
    tier: overrides.tier || '重',
    types,
    ...(Object.hasOwn(overrides, 'done') ? { handled_to: overrides.done } : { handled_to: '无' }),
  };
  if (overrides.repo !== '无') {
    const value = overrides.repo || `mousecrew 0000000→${commit}`;
    delivery.repos = value.split('\n').map((line) => {
      const match = /^(\S+)\s+(无|[0-9a-f]{7,40})\s*→\s*([0-9a-f]{7,40})/i.exec(line);
      return match
        ? { name: match[1], base: match[2], head: match[3] }
        : { name: 'mousecrew', base: '0000000', head: String(commit || '0000000').padEnd(7, '0').slice(0, 40) };
    });
  }
  if (overrides.bug && overrides.bug !== '无') delivery.bug = overrides.bug;
  if (types.includes('界面') && overrides.appearance) {
    const match = /样张在\s*(\S+)/.exec(overrides.appearance);
    if (match) delivery.samples = match[1];
  }
  return { delivery, comment: overrides.body || '交付说明' };
}

async function newOrder(call, { assignee, repo, project_id, thread, title = 'a task' }) {
  const r = await call('POST', '/api/orders', {
    title, assignee, repo, project_id, actor: 'human', ...(thread ? { thread } : {}),
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id;
}

async function openAgentFeed(base, query = {}, token = TOKEN, route = '/api/agents/events') {
  const params = new URLSearchParams();
  if (query.server) params.set('server', query.server);
  if (query.since !== undefined) params.set('since', String(query.since));
  const search = params.toString();
  const response = await fetch(`${base}${route}${search ? `?${search}` : ''}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  const next = async () => {
    for (;;) {
      const boundary = buffered.indexOf('\n\n');
      if (boundary !== -1) {
        const raw = buffered.slice(0, boundary + 2);
        buffered = buffered.slice(boundary + 2);
        const lines = raw.trimEnd().split('\n');
        const idLine = lines.find(line => line.startsWith('id: '));
        const dataLine = lines.find(line => line.startsWith('data: '));
        if (!dataLine) continue;
        return {
          raw,
          id: idLine ? Number(idLine.slice(4)) : null,
          data: JSON.parse(dataLine.slice(6)),
        };
      }
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for an agent feed frame')), 2_000);
      });
      const chunk = await Promise.race([reader.read(), timeout]);
      clearTimeout(timer);
      if (chunk.done) throw new Error('agent feed stream ended');
      buffered += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
    }
  };
  // A test's own t.after(feed.cancel) runs after boot's release, which has already
  // dropped every connection: by then the stream may be errored and cancel() rejects.
  return { next, cancel: () => reader.cancel().catch(() => {}) };
}

async function captureAgentEvents(base, id, expectedCount, action) {
  const feed = await openAgentFeed(base);
  const events = [];
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(
      `Timed out waiting for ${expectedCount} event(s) for ${id}; received: ${JSON.stringify(events)}`,
    )), 2_000);
  });
  const next = async () => {
    for (;;) {
      const frame = await Promise.race([feed.next(), timeout]);
      if (frame.data.type === 'turn' || frame.data.type === 'stale' || frame.data.type === 'message:stored') continue;
      if (frame.data.windowId !== id) continue;
      const event = { ...frame.data };
      delete event.windowId;
      delete event.seq;
      events.push(event);
      return;
    }
  };
  try {
    await Promise.race([action(), timeout]);
    while (events.length < expectedCount) await next();
    return events;
  } finally {
    clearTimeout(timeoutId);
    await feed.cancel();
  }
}

async function openNumberedAgentEvents(base, id) {
  const feed = await openAgentFeed(base);
  const next = async () => {
    for (;;) {
      const frame = await feed.next();
      if (frame.data.windowId && frame.data.windowId !== id) continue;
      const data = { ...frame.data };
      delete data.windowId;
      delete data.seq;
      return { ...frame, data };
    }
  };
  return { next, cancel: () => feed.cancel() };
}

function replayTurnEvents(events, snapshot = null, effort = '') {
  let turn = snapshot ? structuredClone(snapshot) : null;
  const ensureTurn = (event) => {
    if (!turn) {
      turn = { version: 1, id: event.turnId, startedAt: '<time>', items: [] };
    }
    return turn;
  };
  const activeText = () => turn?.items.findLast(
    item => item.type === 'text' && !Object.hasOwn(item, 'durationMs'),
  );
  for (const { data: event } of events) {
    if (event.type === 'chunk') {
      const current = ensureTurn(event);
      let item = activeText();
      if (!item) {
        item = {
          type: 'text', id: `text-${current.items.filter(value => value.type === 'text').length + 1}`,
          text: '', startedAt: '<time>',
        };
        current.items.push(item);
      }
      item.text += event.text;
    } else if (event.type === 'text:end') {
      ensureTurn(event);
      let item = activeText();
      if (!item) {
        item = {
          type: 'text', id: `text-${turn.items.filter(value => value.type === 'text').length + 1}`,
          text: '', startedAt: '<time>',
        };
        turn.items.push(item);
      }
      item.text = event.content;
      item.durationMs = 0;
    } else if (event.type === 'thinking') {
      ensureTurn(event);
      let item = turn.items.find(value => value.type === 'thought' && value.id === event.id);
      if (!item && event.phase === 'start') {
        item = {
          type: 'thought', id: event.id, text: '', status: 'running',
          startedAt: '<time>', effort,
        };
        turn.items.push(item);
      }
      if (item && event.phase === 'delta') item.text += event.text || '';
      if (item && event.phase === 'end') {
        item.status = 'done';
        item.durationMs = 0;
      }
    } else if (event.type === 'tool') {
      ensureTurn(event);
      let item = turn.items.find(value => value.type === 'tool' && value.id === event.id);
      if (!item && event.phase === 'start') {
        item = {
          type: 'tool', id: event.id, name: event.name || 'Tool', status: 'running',
          startedAt: '<time>',
        };
        turn.items.push(item);
      }
      if (item && event.name) item.name = event.name;
      if (item && event.input !== undefined) item.input = event.input;
      if (item && event.display !== undefined) item.display = event.display;
      if (item && event.phase === 'end') {
        if (event.output !== undefined) item.output = event.output;
        item.status = event.isError ? 'error' : 'done';
        item.durationMs = 0;
      }
    } else if (event.type === 'flow' && event.turn) {
      ensureTurn(event);
      const next = {
        type: 'flow', id: event.id, kind: event.kind, text: event.text, ts: event.ts,
        ...(Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}),
      };
      const index = turn.items.findIndex(value => value.type === 'flow' && value.id === event.id);
      if (index === -1) turn.items.push(next);
      else turn.items[index] = next;
    }
  }
  return turn;
}

function comparableTurn(turn) {
  if (!turn) return null;
  return {
    version: turn.version,
    id: turn.id,
    items: turn.items.map(({ startedAt: _startedAt, durationMs: _durationMs, ...item }) => item),
  };
}

function png(width, height, extraBytes = 0) {
  const bytes = Buffer.alloc(33 + extraBytes);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function bytesCall(base, method, route, body, token = TOKEN) {
  const response = await fetch(base + route, {
    method,
    headers: {
      'Content-Type': 'image/png',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  let json = null;
  try { json = JSON.parse(bytes.toString('utf8')); } catch { /* binary response */ }
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    bytes,
    body: json,
  };
}

// ---------- the door ----------

const HEALTH_CAPABILITIES = [
  'agent-commands', 'agent-live-feed', 'agent-restart-wake', 'agent-shell', 'agent-status-detail', 'attachment-files', 'device-keys', 'device-prerequisites', 'device-resources', 'file-preview', 'files', 'files-anywhere', 'files-image', 'login', 'login-custom-providers', 'login-key-only', 'logs', 'phone', 'resident-services', 'standalone-tools', 'thread-asks', 'usage',];

function assertHealth(body, expected) {
  const { now, startedAt, ...rest } = body;
  assert.ok(Number.isFinite(Date.parse(now)), `healthz now is a timestamp: ${now}`);
  assert.ok(Number.isFinite(Date.parse(startedAt)), `healthz startedAt is a timestamp: ${startedAt}`);
  assert.deepEqual(rest, { ...expected, apiVersions: ['v1'] });
  return { now, startedAt };
}


// ---------- projects and order ids ----------

const PROJECTS = [
  { id: 'app', name: 'Application', prefix: 'APP' },
  { id: 'docs', name: 'Documentation', prefix: 'DOC' },
];

// ---------- review snapshots ----------

async function submittedOrder(call, ctx, suffix) {
  const id = await newOrder(call, { assignee: 'backend', repo: 'server', title: `review ${suffix}` });
  place(ctx, id, 'submitted');
  ctx.store.order.setCommitFields.run(`commit-${suffix}`, `branch-${suffix}`, JSON.stringify([`${suffix}.js`]), id);
  return id;
}


// ---------------------------------------------------------------------------
// Bridged roster (选一台当家): the home registers a member's pushed windows in
// memory, in the pulled-terminal shape — agents.json never learns them.

const BRIDGED_CREW = [
  { id: 'local-one', transport: 'local', runner: 'exec', exec: { command: '/bin/true' },
    workDir: '/tmp', displayName: '本机窗' },
].map(normalizeAgent);

const BRIDGED_PUSH = [
  { id: 'mouseb', mouse: 'mouseb', name: 'B鼠', kind: 'main', thread: null, collected: false },
  { id: 'mouseb-s1234abc', mouse: 'mouseb', name: 'B鼠 · 实验线', kind: 'side',
    thread: '实验线', collected: false },
];

// ---------------------------------------------------------------------------
// 私聊走家（文字）：成员 App 里发一句先经家；回话推送只由家响；插话续轮的回话回家。
// 假家是一台本机 http 服务，记请求；成员这边真路由、真 HomeBridge。

async function fakeChatHome(t, { chatStatus = 200, chatError = 'unknown agent "kimi"', chatNoId = false } = {}) {
  const state = { chat: [], posts: [], group: [], streams: new Set(), seq: 0, byClient: new Map() };
  const server = http.createServer((req, res) => {
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': opened\n\n');
      state.streams.add(res);
      res.on('close', () => state.streams.delete(res));
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : null;
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/api/agent/') && req.url.endsWith('/chat')) {
        state.chat.push({ path: req.url, body: parsed });
        if (chatStatus !== 200) {
          res.writeHead(chatStatus);
          res.end(JSON.stringify({ error: chatError }));
          return;
        }
        if (chatNoId) { res.end(JSON.stringify({ ok: true })); return; }
        // 照真家的样子：同一个 clientMessageId 回同一个 dmId
        const cmid = parsed?.clientMessageId;
        if (cmid && state.byClient.has(cmid)) {
          res.end(JSON.stringify({ ok: true, dmId: state.byClient.get(cmid) }));
          return;
        }
        const dmId = `home-dm-${++state.seq}`;
        if (cmid) state.byClient.set(cmid, dmId);
        res.end(JSON.stringify({ ok: true, dmId }));
        return;
      }
      if (req.url.startsWith('/api/dm/') && req.url.endsWith('/post')) {
        state.posts.push({ path: req.url, body: parsed });
        if (state.failPost) { res.writeHead(503); res.end('{"error":"down"}'); return; }
      }
      if (req.url === '/api/group/post') state.group.push(parsed);
      if (req.url.startsWith('/api/group/history')) res.end('{"messages":[],"older":null}');
      else if (req.url === '/api/dm/pending') res.end('{"pending":[]}');
      else if (req.url === '/api/group/roster') res.end('{"ok":true,"accepted":[],"rejected":[]}');
      else res.end('{"ok":true}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  state.url = `http://127.0.0.1:${server.address().port}`;
  return state;
}

// 假 Telegram：成员那台只用到「收信监听 + 回话发 TG」两样。username 和真 bridge 一样从
// status 里出（算 clientMessageId 用），token 不进任何东西。
function fakeTelegram(username = 'member_bot') {
  const telegram = new EventEmitter();
  telegram.available = true;
  telegram.status = id => ({ available: true, state: 'connected', username });
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  return { telegram, sent };
}

async function bootMember(t, { homeUrl, kind = 'mousecrew', windows = null, workspaces, phonePush = null, telegram = null, homeKey, commandHandlers, homeGroup } = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-home-token-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const homeTokenFile = path.join(homeDir, 'token.json');
  fs.writeFileSync(homeTokenFile, JSON.stringify({ token: homeKey ?? 'member-to-home-fixture-token' }), { mode: 0o600 });
  const raw = windows || [{ id: 'w1', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: '甲窗',
    homeIdentity: { id: 'kimi', aliases: [] } }];
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const deps = { ...(phonePush ? { phonePush } : {}), ...(telegram ? { telegram } : {}),
    ...(commandHandlers ? { commandHandlers } : {}) };
  const { call, ctx, dir } = await boot(t, crew, homeUrl ? {
    homeBridge: { ...(kind === null ? {} : { kind }), privateUrl: homeUrl, publicUrl: homeUrl, tokenFile: homeTokenFile, group: homeGroup },
  } : {}, workspaces === undefined ? undefined : { agents: raw, workspaces }, deps);
  return { call, ctx, dir };
}


// ---------------------------------------------------------------------------
// TG 的话先存进家：机器人留在成员那台，话经家存一份、家递回来起 dm:home。
// 生死表第一列（家是外面那种 / 没家）就是上面那几格，原样绿。

async function untilDone(check, what) {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise(r => setTimeout(r, 10)); }
  assert.fail(what);
}

// 本机 runtime 一次都不该被叫到（走家那几格共用）。
function noLocalTurn(ctx, id = 'w1') {
  const runtime = ctx.manager.runtime(id);
  const calls = { n: 0 };
  runtime.send = async () => { calls.n++; throw new Error('不该交给 runtime'); };
  runtime.interject = () => { calls.n++; throw new Error('不该交给 runtime'); };
  return calls;
}


// ---------------------------------------------------------------------------
// Threads.
//
// The gates are unit-tested in thread-rules.test.js. These prove each one is actually
// consulted on the way through — delete a check from a handler and one of these goes red
// while every unit test stays green.

const THREAD_PROJECTS = new WeakMap();
async function newThread(call, name, owner = 'shu') {
  if (!THREAD_PROJECTS.has(call)) {
    const made = await call('POST', '/api/projects', {
      name: 'Thread fixtures', prefix: 'THR', actor: 'test',
    });
    assert.ok([200, 201].includes(made.status), JSON.stringify(made.body));
    THREAD_PROJECTS.set(call, made.body.id);
  }
  const r = await call('POST', '/api/threads', { name, owner, project: THREAD_PROJECTS.get(call) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
}

function createAgentsRouter(deps) {
  const rosterStore = require('../src/lib/roster-store').createRosterStore(deps);
  return require('../src/routes/agents').createAgentsRouter({ ...deps, rosterStore });
}

module.exports = {
  createAgentsRouter,
  BRIDGED_CREW,
  BRIDGED_PUSH,
  CAPABILITIES,
  CREW,
  Client,
  DatabaseSync,
  DmAttachments,
  EventEmitter,
  HEALTH_CAPABILITIES,
  LEGACY_SIDE_BASELINE,
  McpConfig,
  OFFLINE,
  PROJECTS,
  PassThrough,
  REMOTE_GATE_CREW,
  ROOT_VERSION,
  StreamableHTTPClientTransport,
  THREAD_PROJECTS,
  TOKEN,
  TelegramBotBridge,
  TelegramConfig,
  addOrigin,
  assert,
  assertHealth,
  autoWashSettings,
  boot,
  bootMember,
  build,
  buildIdentity,
  bus,
  bytesCall,
  capabilitiesFor,
  captureAgentEvents,
  claudeProjectDirectory,
  collectAssignees,
  comparableTurn,
  createProjectCandidates,
  createSideQueue,
  createWorkspaceArchive,
  createWorkspacesRouter,
  crypto,
  deliveryNote,
  destroyAllProcesses,
  dmSentFixture,
  execFileSync,
  express,
  fakeChatHome,
  fakeShellProcess,
  fakeTelegram,
  flushEventLoop,
  fs,
  git,
  homeRoster,
  homeTargets,
  http,
  load,
  loadServerManifest,
  makeRepo,
  migrateWorkspaceIdentity,
  newOrder,
  newThread,
  noLocalTurn,
  normalizeAgent,
  once,
  open,
  openAgentFeed,
  openNumberedAgentEvents,
  os,
  path,
  perms,
  place,
  png,
  readDeviceResources,
  replayTurnEvents,
  start,
  submittedOrder,
  telegramResponse,
  test,
  untilDone,
  validateAgents,
  windowAvatarPath,
  workspaceAvatarPath,
};
