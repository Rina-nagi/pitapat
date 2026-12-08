'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { fixture, until } = require('./brain-switch-fixture.cjs');
const { buildIdentity } = require('../src/lib/identity');
const { createMainAgent } = require('../src/lib/main-agent');
const { createOrderBrain } = require('../src/lib/order-brain');
const { createSideWindows } = require('../src/lib/side-window');
const { createSideQueue } = require('../src/lib/side-queue');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createSideWindowsRouter } = require('../src/routes/side-windows');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { mouseConfigError } = require('../src/lib/window-entry');
const { resumeOrdersMessage } = require('../src/lib/side-briefing');
const HomeThreadProtocol = require('../src/lib/HomeThreadProtocol');
const { homeThreadName } = require('./home-thread-url.cjs');

async function sideFixture(t, options = {}) {
  const f = fixture(t, { accounts: true, collected: true, workspace: true, ...options });
  const rows = [
    { name: 'line', kind: '主线', status: '施工中', owner: 'workspace', project: 'proj', orders: [] },
    { name: 'parked', kind: '分支', parent: 'line', status: '施工中', owner: 'workspace', orders: [] },
  ];
  const orders = new Map();
  const homeBridge = {
    config: { kind: 'external' }, threadProtocol: new HomeThreadProtocol('external'),
    async requestData(method, endpoint, body) {
      if (endpoint.startsWith('/api/threads?')) return rows.filter(row => row.parent === 'line');
      if (endpoint.startsWith('/api/threads/')) {
        const row = rows.find(item => item.name === homeThreadName(endpoint));
        if (method === 'patch') Object.assign(row, body);
        return row;
      }
      if (endpoint.startsWith('/api/orders/')) return orders.get(endpoint.slice(12));
      throw new Error(`unexpected fixture request: ${method} ${endpoint}`);
    },
  };
  const sides = createSideWindows({ manager: f.manager, rosterStore: f.roster, homeBridge });
  const identity = buildIdentity(f.roster.roster, f.roster.workspaces);
  const mainAgent = createMainAgent({ dataDir: f.dir, roster: () => f.roster.roster,
    workspaces: () => f.roster.workspaces, manager: f.manager });
  assert.equal(mainAgent.write('workspace').ok, true);
  let queue;
  const orderBrain = createOrderBrain({ mainAgent, manager: f.manager, identity, rosterStore: f.roster,
    queue: () => queue, claudeAccountsDir: f.accountsRoot,
    validateConfig: body => mouseConfigError(body, { claudeAccountsDir: f.accountsRoot }),
    login: {
      piWindowStartup() { return { command: [process.execPath] }; },
      async listModels() { return ['model-a', 'model-b'].map(id => ({ id, name: id })); },
      async listProviders() { return { providers: [{ id: 'claude', loggedIn: true,
        accounts: ['acc-a', 'acc-b'].map(id => ({ id, loggedIn: true })) },
      { id: 'provider-a', loggedIn: true, credential: 'key' }] }; },
    },
  });
  const openings = createWindowOpening({ manager: f.manager, rosterStore: f.roster, sides, homeBridge,
    validateConfig: () => null, workspaceBrain: orderBrain.workspaceBrain, orderBrain,
    brainSwitch: () => f.service });
  queue = createSideQueue({ sides, openings, threads: sides.threads, rosterStore: f.roster,
    say() {}, failMessage() {} });
  openings.setQueue(queue);
  const scopedTokens = new ScopedTokenRegistry();
  const guard = createRequireToken({ loadToken: () => 'side-brain-fixture-server-token', scopedTokens });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { if (guard(req, res)) next(); });
  app.use(createSideWindowsRouter({ sides, queue, mainAgent, openings, manager: f.manager,
    identity, workspaceBrain: orderBrain.workspaceBrain }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const api = async (route, body, token = 'side-brain-fixture-server-token', agent = null) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        ...(agent ? { 'X-Mousecrew-Agent': agent } : {}) }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const open = (brain, token, agent) => api('/api/main-agent/side-windows', {
    workspace: 'workspace', thread: 'line', ...(brain ? { brain } : {}),
  }, token, agent);
  if (options.unloaded !== false) {
    f.runtime.destroy();
    f.manager.instances.delete('switcher');
    assert.equal(f.manager.instances.has('switcher'), false);
  }
  return { ...f, sides, openings, api, open, orders, scopedTokens, until,
    persisted: () => JSON.parse(fs.readFileSync(f.agentsFile, 'utf8')).agents.find(row => row.id === 'switcher'),
    original: { runner: 'claude', provider: 'claude', model: 'model-a', account: 'acc-a' },
    selected: { runner: 'claude', provider: 'claude', model: 'model-b', account: 'acc-b' },
    fixturePath: name => path.join(f.dir, name),
  };
}

async function firstRound(f, expected) {
  await f.until(() => f.received().length > 0 && f.manager.runtime('switcher').sessionId, f.diagnostic);
  const first = f.received()[0];
  for (const key of ['runner', 'provider', 'model', 'account']) assert.equal(first[key], expected[key], key);
  assert.equal(first.sessionId, f.manager.runtime('switcher').sessionId, 'CLI实参和接回会话一致');
  assert.equal(f.received().length, 1, '没有额外的交接或摘要轮');
  if (f.persisted().side.resume === 'fresh') assert.ok(first.text.includes('— 以上是上一份交接 —'));
  else assert.equal(first.text, resumeOrdersMessage({ orders: [] }), '真实接回开场到了子进程');
  return first;
}

module.exports = { sideFixture, firstRound };
