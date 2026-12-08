'use strict';

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { savedSessionLedger } = require('./fixtures/runtime-contract-harness');
const { open } = require('../src/db');
const { buildIdentity } = require('../src/lib/identity');
const { createDispatchWindowRoute } = require('../src/lib/dispatch-window-route');
const { createAgentsRouter } = require('./routes-helpers.cjs');

async function flush(times = 1) {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => setImmediate(resolve));
}

test('the production agents assembly preserves the side-failure event name and null window', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-side-failure-report-'));
  cleanupDirs.push(dir);
  const workspaces = [
    { id: 'control', name: '控制', displayName: '控制', workDir: dir },
    { id: 'empty', name: '空台', displayName: '空台', workDir: dir },
  ];
  const raw = [{
    id: 'main-window', displayName: '主 agent', workspace: 'control', transport: 'local', runner: 'pi',
    workDir: dir, permissions: 'never', localMcp: false, kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: dir, extensions: [], args: [] },
  }];
  const cfg = normalizeAgent(raw[0], workspaces);
  const manager = new AgentManager([cfg], {
    dataDir: dir, spawn: () => assert.fail('reporting must not start a window'),
  });
  t.after(() => manager.destroyAll());
  const dbPath = path.join(dir, 'test.db');
  const store = open(dbPath);
  t.after(() => store.close());
  const identity = buildIdentity([cfg], () => workspaces);
  const mainAgent = { resolve: () => ({ window: cfg.id, workspace: cfg.workspace,
    problem: null, agent: cfg }) };
  const delivered = [];
  const pushes = [];
  let sideRouter = null;
  const dispatcher = {
    setSideRouter(router) { sideRouter = router; },
    deliverDirect(id, message, options) {
      delivered.push({ id, message, options });
      options.onAccepted?.({ id });
      return Promise.resolve();
    },
  };
  createAgentsRouter({
    manager, identity, workspace: 'control', store,
    requireToken: (_req, _res, next) => next(),
    config: { workspaces, dbPath, tokenFile: path.join(dir, 'auth.json') },
    roster: raw, agentsFile: path.join(dir, 'agents.json'), meetings: null,
    telegram: { on() {}, setOrderRouter() {} },
    phonePush: { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } },
    lifetick: null, serverStartedAt: new Date().toISOString(),
    conversationArchive: { record() {} }, pi: null, homeBridge: null, logbook: null,
    mainAgent, projects: null, dispatcher,
  });
  assert.ok(sideRouter, 'the real agents assembly installs the side router');
  const groupPosts = [];
  const route = createDispatchWindowRoute({
    manager, identity, config: { workspaces },
    getRouter: () => sideRouter, say: () => {}, hub: { post: message => groupPosts.push(message) },
  });
  assert.deepEqual(await route.routeWorkspace('empty', '原话-装配回归-7Q3', 'system', {
    sender: 'system', orderRef: { id: 'APP-ASSEMBLY' },
  }, async () => {}), { handled: true, result: '' });
  for (let i = 0; i < 20 && delivered.length < 1; i += 1) await flush();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].id, cfg.id);
  assert.match(delivered[0].message, /原话第一行：原话-装配回归-7Q3/);
  assert.equal(groupPosts.length, 1);
  assert.equal(pushes.length, 1);

  const state = JSON.parse(fs.readFileSync(path.join(dir, 'user-reports.json'), 'utf8'));
  assert.equal(state.reports.length, 1);
  assert.equal(state.reports[0].eventName, '派单没开出副窗');
  assert.equal(state.reports[0].windowId, null);
});

test('a collected side window reports to the main window through the real agents assembly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-collect-report-'));
  cleanupDirs.push(dir);
  const workspaces = [{ id: 'control', name: '控制', displayName: '控制', workDir: dir }];
  const raw = [{
    id: 'main-window', displayName: '主 agent', workspace: 'control', transport: 'local', runner: 'pi',
    workDir: dir, permissions: 'never', localMcp: false, kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: dir, extensions: [], args: [] },
  }, {
    id: 'side-1', displayName: '主 agent · 主线', workspace: 'control', transport: 'local', runner: 'pi',
    workDir: dir, permissions: 'never', localMcp: false, kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: dir, extensions: [], args: [] },
    side: { parent: 'main-window', branch: '主 agent · 主线', parentThread: '主线',
      collected: true },
  }];
  const agentsPath = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsPath, JSON.stringify({ workspaces, agents: raw }));
  const cfg = normalizeAgent(raw[0], workspaces);
  const sideCfg = normalizeAgent(raw[1], workspaces);
  const manager = new AgentManager([cfg, sideCfg], {
    dataDir: dir, spawn: () => assert.fail('reporting must not start a window'),
  });
  t.after(() => manager.destroyAll());
  const sent = [];
  // A runtime stub standing in for the main window's turn queue.
  manager.instances.set('main-window', { send: (message, opts) => {
    sent.push({ message, opts }); return Promise.resolve({ text: '' });
  }, _sessionLedger: savedSessionLedger(), destroy() { return true; }, on() {}, emit() {} });
  const dbPath = path.join(dir, 'test.db');
  const store = open(dbPath);
  t.after(() => store.close());
  const identity = buildIdentity([cfg, sideCfg], () => workspaces);
  const mainAgent = { resolve: () => ({ window: cfg.id, workspace: cfg.workspace,
    problem: null, agent: cfg }) };
  const dispatcher = { setSideRouter() {}, deliverDirect() { return Promise.resolve(); } };
  createAgentsRouter({
    manager, identity, workspace: { id: 'control', refresh() {} }, store,
    requireToken: (_req, _res, next) => next(),
    config: { workspaces, dbPath, tokenFile: path.join(dir, 'auth.json') },
    roster: raw, agentsFile: agentsPath, meetings: null,
    telegram: { on() {}, setOrderRouter() {} },
    phonePush: { notify: async () => ({ targets: 0 }) },
    lifetick: null, serverStartedAt: new Date().toISOString(),
    conversationArchive: { record() {} }, pi: null, homeBridge: null, logbook: null,
    mainAgent, projects: null, dispatcher,
  });

  // Seed after the router built: it runs ensureMetadataSchema which adds the
  // work_orders.thread column this insert needs.
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES (?,?,?,?,?,NULL,?,?,?,?)`).run('主线', 'control', 'building', '主', '', 'mousecrew', 'main', '', '');
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES (?,?,?,?,?,NULL,?,?,?,?)`).run('主 agent · 主线', 'control', 'building', '分', '', 'mousecrew', 'branch', '主线', '');
  store.db.prepare(`INSERT INTO work_orders (id, title, status, assignee, thread, timeline)
    VALUES (?,?,?,?,?,?)`).run('APP-1', '合上的', 'closed', 'control', '主线',
    JSON.stringify([{ from: 'auditing', status: 'closed', actor: 'gate' }]));

  manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  const reported = () => JSON.parse(fs.readFileSync(agentsPath, 'utf8'))
    .agents.find(a => a.id === 'side-1').side.reported?.orders?.includes('APP-1');
  // send() lands before the reported mark does — wait for the roster write.
  for (let i = 0; i < 40 && !reported(); i += 1) await flush();
  assert.equal(sent.length, 1, 'the production wiring delivers the collect report to the main window');
  assert.equal(sent[0].opts.caller, 'side-collect-report');
  assert.ok(sent[0].message.includes('APP-1｜合上的'));
  assert.equal(reported(), true, 'the mark landed on the roster file');
});
