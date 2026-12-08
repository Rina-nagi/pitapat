'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { runDailyBackup } = require('../src/lib/db-backup');
const { closeWithTest } = require('./server-cli-fixture.cjs');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture');

const TOKEN = 'home-memory-server-fixture-not-a-real-key';
const QUOTE = '我在鲸鱼模型上挂了一个橙色风铃。';
const ITEM = { content: '她给鲸鱼模型挂了橙色风铃，想在下次见到模型时听它响。',
  title: '橙色风铃', quote: QUOTE, triggers: ['鲸鱼风铃'] };

async function until(check, what, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`${what} did not settle`);
}

async function backend(t, { homeBridge, agents = [], mouse = 'seat' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-memory-'));
  const tokenFile = path.join(root, 'auth.json');
  const agentsFile = path.join(root, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = [{ id: 'seat', displayName: '试验鼠', workDir: root,
    homeIdentity: { id: mouse, name: mouse, aliases: [] } }];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents }));
  const ctx = build({ agentsFile, config: { host: '127.0.0.1', port: 0, dbPath: path.join(root, 'store.db'),
    archivePath: path.join(root, 'archive.jsonl'), tokenFile, crewMcp: true, workspaces,
    projectsDir: path.join(root, 'projects'), projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false },
    ...(homeBridge ? { homeBridge } : {}),
  }, agents: agents.map(agent => normalizeAgent({ ...agent, workDir: root }, workspaces)) });
  const h = { ctx, root, tokenFile, agentsFile, intercept: null, onPrompt: null, requests: [], prompts: [], clients: [] };
  const inflight = new Set();
  if (ctx.homeBridge) for (const name of ['reportDm', 'reportGroup', 'requestData']) {
    const request = ctx.homeBridge[name].bind(ctx.homeBridge);
    ctx.homeBridge[name] = (...args) => {
      const work = Promise.resolve(request(...args));
      inflight.add(work);
      work.then(() => inflight.delete(work), () => inflight.delete(work));
      return work;
    };
  }
  ctx.manager.deps.spawn = () => {
    const proc = createFakeProcess({ input: 'json' });
    const sessionId = randomUUID();
    proc.on('stdin-message', request => {
      if (request.type === 'get_state') queueMicrotask(() => proc.say(piRpc.getState({ sessionId })));
      if (request.type === 'prompt') {
        h.prompts.push(request.message);
        if (h.onPrompt?.(proc, request) === false) return;
        queueMicrotask(() => {
          proc.say(piRpc.messageEnd('记忆试验收到。'));
          proc.say(piRpc.agentEnd());
          proc.say(piRpc.agentSettled());
        });
      }
    });
    return proc;
  };
  const server = http.createServer((req, res) => {
    h.requests.push({ method: req.method, url: req.url });
    if (!h.intercept?.(req, res)) ctx.app(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  h.base = `http://127.0.0.1:${server.address().port}`;
  h.stop = async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  };
  h.request = async (method, route, body, token = TOKEN) => {
    const reply = await fetch(h.base + route, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: reply.status, body: await reply.json() };
  };
  h.client = async id => {
    const client = new Client({ name: 'home-memory-fixture', version: '1.0.0' });
    h.clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/memory', h.base), {
      requestInit: { headers: { Authorization: `Bearer ${ctx.scopedTokens.create(id)}`, 'X-Mousecrew-Agent': id } },
    }));
    return client;
  };
  h.backfill = () => {
    const backup = runDailyBackup({ db: ctx.store.db, dbPath: path.join(root, 'store.db') });
    assert.equal(ctx.conversationArchive.backfill(backup).ready, true);
  };
  await closeWithTest(t, async () => {
    ctx.homeBridge?.destroy();
    await Promise.allSettled([...inflight]);
    for (const client of h.clients) await client.close();
    ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    if (server.listening) await h.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return h;
}

async function pair(t, kind = 'mousecrew') {
  const cleanups = [];
  const site = { signal: t.signal, after: cleanup => cleanups.unshift(cleanup) };
  t.after(async () => {
    let failure;
    for (const cleanup of cleanups) {
      try { await cleanup(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  });
  const home = await backend(site, { mouse: 'home-seat', agents: [{ id: 'local-home', workspace: 'seat', transport: 'terminal',
    terminal: { adapter: 'none' } }] });
  const issued = await home.request('POST', '/api/device-keys', { name: '记忆设备', issueId: randomUUID() });
  assert.equal(issued.status, 200);
  const key = issued.body.key;
  const tokenFile = path.join(home.root, 'member-key.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: key }), { mode: 0o600 });
  const peer = await backend(site, { homeBridge: { ...(kind === 'mousecrew' ? { kind } : {}),
    privateUrl: home.base, publicUrl: home.base, tokenFile },
    agents: [{ id: 'member', workspace: 'seat', displayName: '成员窗', transport: 'local', runner: 'pi',
      compactKind: 'companion', localMcp: false, homeIdentity: { id: 'seat', aliases: [] },
      pi: { command: ['pi'], provider: 'fixture', model: 'fixture', extensions: [], args: [] } }] });
  if (kind === 'mousecrew') {
    peer.ctx.homeBridge.start();
    await until(() => peer.ctx.homeBridge.connected && home.ctx.manager.get('seat'), 'home bridged roster');
    home.ctx.store.msg.insert.run('dm-seat', 'user', QUOTE,
      new Date(Date.now() - 86400000).toISOString(), JSON.stringify({ dmId: randomUUID() }));
  } else {
    peer.ctx.store.msg.insert.run('dm-member', 'user', QUOTE,
      new Date(Date.now() - 86400000).toISOString(), JSON.stringify({}));
  }
  home.backfill(); peer.backfill();
  const scope = kind === 'mousecrew' ? conversationScope(home.ctx.manager.get('seat')) : null;
  return { home, peer, key, scope };
}

async function addSide(home, peer) {
  const main = peer.ctx.manager.get('member');
  const side = normalizeAgent({ ...main, id: 'member-side', displayName: '成员副窗',
    homeIdentity: { id: 'seat-s11111111', aliases: [] },
    side: { parent: main.id, branch: '测试副窗', parentThread: '测试线', collected: false },
  }, [{ id: main.workspace, workDir: peer.root, homeIdentity: main.workspaceIdentity }]);
  assert.equal(peer.ctx.manager.add(side), true);
  await until(() => home.ctx.manager.get(side.homeIdentity.id), 'home side roster');
  assert.deepEqual(conversationScope(home.ctx.manager.get(side.homeIdentity.id)),
    conversationScope(home.ctx.manager.get(main.homeIdentity.id)));
  return side.id;
}

module.exports = { backend, pair, addSide, until, ITEM, QUOTE, TOKEN };
