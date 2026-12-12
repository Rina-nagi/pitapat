// Every service build()/start() hands the logbook to must actually be wired: this
// file makes each wired family say one line through the real built server and finds
// it in the book. Drop any one of the wiring lines in src/server.js and the matching
// assertion here goes red.
const { createDeliveryFlowStub } = require('./delivery-flow-stub.cjs');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('node:http');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wiring-'));
}

function readLines(dir) {
  const file = path.join(dir, 'server-log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Builds the real server (not listening), with the traps each family needs:
// archivePath is a directory so appends fail; one local agent whose exec command
// does not exist so sending to it fails fast; a manual lifetick clock.
async function bootWiring(t) {
  const { build } = require('../src/server');
  const root = makeDir();
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  const archiveDir = path.join(root, 'archive-as-directory');
  fs.mkdirSync(archiveDir); // a directory: every append must fail
  const token = 'wiring-token';
  const tokenFile = path.join(data, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const telegramFile = path.join(data, 'telegram.json');
  fs.writeFileSync(telegramFile, JSON.stringify({
    windows: { sleeper: { token: 'tg-token', username: 'wiringbot', chatId: 42 } },
  }));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(data, 'mousecrew.db'),
    archivePath: archiveDir, projectsDir: path.join(data, 'projects'),
    projectDiscoveryFile: path.join(data, 'project-discovery.json'),
    tokenFile, telegramFile,
    nudge: {
      enabled: true, claimIdleMs: 0, progressIdleMs: 0,
      baseIntervalMs: 60_000, backoffCapMs: 600_000, backoffAfter: 1,
    },
    delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const agents = [{
    id: 'sleeper', workspace: 'sleeper', displayName: 'sleeper', transport: 'local', runner: 'exec',
    lifetick: true, workDir, exec: { command: 'definitely-missing-cli', args: [] },
  }];
  const timers = [];
  const lifetickClock = {
    setTimeout: (fn) => { timers.push(fn); return { unref() {} }; },
    clearTimeout: () => {},
  };
  let ctx = null;
  let server = null;
  t.after(() => new Promise((resolve) => {
    if (ctx) {
      ctx.meetings.detach();
      ctx.projectDocuments.detach();
      ctx.hub.detach();
      ctx.dispatcher.detach();
      ctx.lifetick.stop();
      ctx.threadWatcher.stop();
      ctx.telegram.destroy();
      ctx.manager.destroyAll();
      ctx.login.destroy();
    }
    server?.closeAllConnections?.();
    const closed = async () => {
      try { ctx?.logbook.close(); } catch {}
      try { await ctx?.store.close(); } catch {}
      resolve();
    };
    if (server?.listening) server.close(closed);
    else closed();
  }));
  ctx = build({ config, agents }, { lifetickClock, deliveryFlow: createDeliveryFlowStub() });
  server = http.createServer(ctx.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, { method = 'GET', body, auth = token } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json };
  };
  return { ctx, call, data, timers };
}


test('all twelve wired families say one line each into the real built book', async (t) => {
  const { ctx, call, data, timers } = await bootWiring(t);

  // 1. the token gate: one bad knock is one warn line with only the fingerprint
  const knocked = await call('/api/agents/status', { auth: 'wrong-token' });
  assert.equal(knocked.status, 401);

  // 2+3. the archive and the group route. The real archive never rethrows (it says
  // its own line and swallows), so the route's catch only fires with a throwing
  // archive — swap the reference on the built hub (the wiring under test is the
  // route's logbook, not the archive). First a post against the real archive:
  const posted = await call('/api/group/chat', {
    method: 'POST', body: { message: 'a group hello', sender: 'human' },
  });
  assert.equal(posted.status, 200, 'a committed post is not rolled back by the archive');
  const realArchive = ctx.hub.archive;
  ctx.hub.archive = { append: () => { throw new Error('archive full'); } };
  const posted2 = await call('/api/group/chat', {
    method: 'POST', body: { message: 'a second hello', sender: 'human' },
  });
  assert.equal(posted2.status, 200, 'the send stands even when the archive throws');
  ctx.hub.archive = realArchive;

  // 4. the notifier
  await ctx.notifier.send('wiring probe', 'the notifier says this');

  // 5. the agent manager: refusing a remote that is not on the roster
  assert.equal(ctx.manager.registerRemote('ghost-remote'), false);

  // 6. telegram: the built instance with its network layer swapped (the book wiring
  // is the thing under test, not telegram's API)
  const attachment = path.join(data, 'proof.txt');
  fs.writeFileSync(attachment, 'proof');
  ctx.telegram.fetch = async () => ({ ok: false, json: async () => ({ ok: false }) });
  assert.equal(await ctx.telegram.send('sleeper', '', [{ path: attachment, type: 'text/plain', name: 'proof.txt' }]), false);

  // 7. the dispatcher: mentioning the agent whose command does not exist fails
  ctx.dispatcher.dispatchMentions('@sleeper come look', 'human');
  await sleep(50);

  // 8. meetings: a mention dispatch that fails names the member
  await ctx.meetings.queueMention('m-wiring', 'sleeper');
  await sleep(20);

  // 9. lifetick: the wake send to the unstartable agent fails through the real manager
  ctx.lifetick.humanMessage('sleeper');
  assert.equal(timers.length, 1, 'the wake timer rides the injected clock');
  await timers[0]();
  await sleep(50);

  // 10. the nudger: an in-progress order whose log read fails is logged, not thrown
  const order = await call('/api/orders', {
    method: 'POST',
    body: { title: 'wiring probe order', project: 'wiring', assignee: 'sleeper' },
  });
  assert.ok([200, 201].includes(order.status), JSON.stringify(order.body));
  const orderId = order.body && (order.body.id || (order.body.order || {}).id);
  assert.ok(orderId, `order id in ${JSON.stringify(order.body)}`);
  const assigned = await call(`/api/orders/${orderId}/transition`, {
    method: 'POST', body: { to_status: 'assigned', actor: 'sleeper' },
  });
  assert.ok([200, 201].includes(assigned.status), `assign: ${assigned.status} ${JSON.stringify(assigned.body)}`);
  const accepted = await call(`/api/orders/${orderId}/accept`, { method: 'POST', body: { actor: 'sleeper' } });
  assert.ok([200, 201].includes(accepted.status), `accept: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  t.mock.method(ctx.store.log.byOrder, 'all', () => { throw new Error('logs gone'); });
  ctx.nudger.scanOnce(Date.now());
  // the nudge's own dispatch to the unstartable agent rejects and settles asynchronously
  await sleep(120);

  // 11. the thread watcher reaches its own store, timer, delivery path, and log kind
  ctx.store.thread.create.run('wiring watch', 'sleeper', 'building', 'public', 'main', '', 'next', null, '', '', null, '');
  ctx.watchStore.create({
    thread: 'wiring watch', owner: 'sleeper', waiting_for: 'wiring result',
    fire_at: '2000-01-01T00:00:00Z',
  });
  ctx.threadWatcher.start();
  await sleep(80);

  const lines = readLines(data);
  const byKind = (kind) => lines.filter((line) => line.kind === kind);
  assert.ok(byKind('auth').some((line) => line.level === 'warn' && line.text.includes('401')), `auth: ${JSON.stringify(lines)}`);
  assert.ok(byKind('archive').some((line) => line.text.includes('append failed')), 'archive');
  assert.ok(byKind('group').some((line) => line.text.includes('archive failed')), 'group route');
  assert.ok(byKind('notify').some((line) => line.text.includes('wiring probe')), 'notifier');
  assert.ok(byKind('manager').some((line) => line.text.includes('ghost-remote')), 'manager');
  assert.ok(byKind('telegram').some((line) => line.text.includes('sendDocument failed')), 'telegram');
  assert.ok(byKind('dispatch').some((line) => line.agent === 'sleeper'), `dispatch: ${JSON.stringify(byKind('dispatch'))}`);
  assert.ok(byKind('meeting').some((line) => line.agent === 'sleeper' && line.text.includes('mention dispatch failed')), 'meeting');
  assert.ok(byKind('lifetick').some((line) => line.agent === 'sleeper' && line.level === 'warn'), `lifetick: ${JSON.stringify(byKind('lifetick'))}`);
  assert.ok(byKind('nudge').some((line) => line.text.includes('could not read logs')), `nudge: ${JSON.stringify(byKind('nudge'))}`);
  assert.ok(byKind('thread-watch').some((line) => line.text.includes('盯梢到点')), `thread-watch: ${JSON.stringify(byKind('thread-watch'))}`);
});

test('model catalog uses the default PiLogin wiring and is readable in the built logbook', async (t) => {
  const { pathToFileURL } = require('node:url');
  const { PiPackage } = require('../src/lib/PiPackage');
  const entry = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const { ModelRuntime } = await import(pathToFileURL(entry).href);
  const { getBuiltinModels } = await import(pathToFileURL(path.resolve(__dirname,
    '../desktop/node_modules/@earendil-works/pi-ai/dist/providers/all.js')).href);
  const root = makeDir();
  fs.writeFileSync(path.join(root, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'catalog-wiring-fake' } }));
  fs.writeFileSync(path.join(root, 'models.json'), '{"providers":{}}');
  const catalog = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'last-modified': 'Thu, 01 Jan 2099 00:00:00 GMT' });
    res.end(JSON.stringify({ models: [{ ...getBuiltinModels('openai')[0], id: 'catalog-wiring-only' }] }));
  });
  await new Promise(resolve => catalog.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { catalog.closeAllConnections(); catalog.close(resolve); }));
  t.mock.method(PiPackage.prototype, 'locate', () => ({ entry, authDir: root, appContext: true }));
  const create = ModelRuntime.create.bind(ModelRuntime);
  t.mock.method(ModelRuntime, 'create', options => create({ ...options, catalogBaseUrl: `http://127.0.0.1:${catalog.address().port}` }));
  const { ctx, call, data } = await bootWiring(t);
  for (let i = 0; i < 400 && !readLines(data).some(line => line.kind === 'model-catalog'); i += 1) await sleep(5);
  const lines = readLines(data).filter(line => line.kind === 'model-catalog');
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0].text, /模型目录：成了 1 家.*openai：成了/);
  const result = await call('/api/logs?q=模型目录');
  assert.equal(result.status, 200);
  assert.ok(result.body.entries.some(line => line.seq === lines[0].seq && line.kind === 'model-catalog'));
  assert.ok((await ctx.login.listModels('openai')).some(model => model.id === 'catalog-wiring-only'));
});

test('both normal shutdown and failed-start cleanup stop the thread watcher', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const stopServices = source.match(/function stopServices\(ctx\) \{[\s\S]*?\n\}/)?.[0] || '';
  const shutdown = source.match(/const shutdown = \(\) => \{[\s\S]*?\n  \};/)?.[0] || '';
  const failedStart = source.match(/async function disposeFailedStart\(ctx\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(stopServices, /ctx\.threadWatcher\.stop\(\)/);
  assert.match(shutdown, /stopServices\(ctx\)/);
  assert.match(failedStart, /stopServices\(ctx\)/);
});

test('the real start path runs the watcher first beat and completes only at onStart', async (t) => {
  const root = makeDir();
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  const tokenFile = path.join(data, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'watch-start-token' }), { mode: 0o600 });
  const dbPath = path.join(data, 'mousecrew.db');
  const { open } = require('../src/db');
  const { createThreadWatchStore } = require('../src/lib/thread-watch-store');
  const seeded = open(dbPath);
  seeded.thread.create.run('startup watch', 'mouse', 'building', 'public', 'main', '', 'first beat', null, '', '', null, '');
  const seededWatches = createThreadWatchStore({ store: seeded });
  const watch = seededWatches.create({
    thread: 'startup watch', owner: 'mouse', waiting_for: 'startup proof',
    fire_at: '2000-01-01T00:00:00Z',
  });
  seeded.close();

  const workspaces = [{
    id: 'seat', displayName: 'Mouse', workDir: root,
    homeIdentity: { id: 'mouse', name: '鼠', aliases: [] },
  }];
  const { normalizeAgent } = require('../src/config');
  const agents = [normalizeAgent({
    id: 'watch-window', workspace: 'seat', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'kimi-coding', model: 'watch-start', sessionDir: path.join(data, 'sessions'), extensions: [], args: [] },
  }, workspaces)];
  const config = {
    host: '127.0.0.1', port: 0, dbPath,
    archivePath: path.join(data, 'archive.jsonl'), projectsDir: path.join(data, 'projects'),
    projectDiscoveryFile: path.join(data, 'project-discovery.json'),
    tokenFile, nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces,
  };
  const { start } = require('../src/server');
  let ctx = null;
  t.after(async () => {
    if (!ctx) return;
    process.off('SIGINT', ctx.shutdown);
    process.off('SIGTERM', ctx.shutdown);
    ctx.threadWatcher.stop();
    ctx.nudger.stop();
    ctx.lifetick.stop();
    ctx.watchdogFollowup.stop();
    ctx.telegram.destroy();
    ctx.homeBridge?.destroy();
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    ctx.login.destroy();
    ctx.server.closeAllConnections?.();
    if (ctx.server.listening) await new Promise(resolve => ctx.server.close(resolve));
    ctx.logbook.close();
    await ctx.store.close();
  });
  ctx = start({ loaded: { config, agents, roster: agents }, kimiQuota: { get: () => Promise.resolve(null) } });
  ctx.server.unref();
  let delivered = null;
  ctx.manager.sendBackgroundMessage = async (id, text, options) => {
    delivered = { id, text, options };
    assert.equal(ctx.watchStore.get(watch.id).state, 'firing');
    options.onStart();
    return { text: 'ok' };
  };

  if (!ctx.server.listening) await new Promise((resolve, reject) => {
    ctx.server.once('listening', resolve);
    ctx.server.once('error', reject);
  });
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 100 && ctx.watchStore.get(watch.id).state !== 'done'; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.watchStore.get(watch.id).state, 'done');
  assert.equal(delivered.id, 'watch-window');
  assert.equal(delivered.options.delivery, 'watch');
  assert.equal(delivered.options.caller, 'watch');
  assert.match(delivered.text, /startup proof/);
});

test('the worker bridge wiring rides the real start() path', async (t) => {
  const root = makeDir();
  const data = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'workspaces');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(data, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'wiring-bridge' }), { mode: 0o600 });
  const configFile = path.join(data, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1', port: 0,
    dbPath: path.join(data, 'mousecrew.db'),
    archivePath: path.join(data, 'archive.jsonl'),
    projectsDir: path.join(data, 'projects'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: true },
  }));
  const agentsFile = path.join(data, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ id: 'w1', transport: 'remote', repos: ['server'] }],
  }));

  const { start } = require('../src/server');
  const ctx = start({ root: data, configFile, agentsFile, workspaceRoot });
  t.after(async () => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.threadWatcher.stop();
    ctx.telegram.destroy();
    ctx.manager.destroyAll();
    ctx.server.closeAllConnections?.();
    if (ctx.server.listening) await new Promise(resolve => ctx.server.close(resolve));
    ctx.logbook.close();
    await ctx.store.close();
  });

  const ws = new EventEmitter();
  ws.send = () => {};
  ws.isAlive = true;
  ctx.bridge.wss.emit('connection', ws);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'register', agents: ['w1'] })));
  await sleep(20);
  const lines = readLines(data).filter((line) => line.kind === 'bridge');
  assert.ok(lines.some((line) => line.text.includes('worker registered: w1')), 'registration reaches the book');
});

test('the real start() path writes where its startup time went on the server-start line', async (t) => {
  const root = makeDir();
  const data = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'workspaces');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(data, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'wiring-startup' }), { mode: 0o600 });
  const configFile = path.join(data, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1', port: 0,
    dbPath: path.join(data, 'mousecrew.db'),
    archivePath: path.join(data, 'archive.jsonl'),
    projectsDir: path.join(data, 'projects'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' },
  }));
  const agentsFile = path.join(data, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: [{ id: 'w1', transport: 'remote', repos: ['server'] }] }));

  const { start } = require('../src/server');
  const ctx = start({ root: data, configFile, agentsFile, workspaceRoot });
  t.after(async () => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.threadWatcher.stop();
    ctx.telegram.destroy();
    ctx.manager.destroyAll();
    ctx.server.closeAllConnections?.();
    if (ctx.server.listening) await new Promise(resolve => ctx.server.close(resolve));
    ctx.logbook.close();
    await ctx.store.close();
  });
  if (!ctx.server.listening) await new Promise(resolve => ctx.server.once('listening', resolve));

  const lines = readLines(data).filter((line) => line.kind === 'server-start');
  assert.equal(lines.length, 1);
  const match = lines[0].text.match(
    /^server started · version \S+ · pid (\d+) · listening on http:\/\/127\.0\.0\.1:\d+ · 1 agents · startup (\d+) ms \(boot (\d+) · config (\d+) · build (\d+) · listen (\d+)\)$/);
  assert.ok(match, `server-start line carries the laps: ${lines[0].text}`);
  assert.equal(Number(match[1]), process.pid);
  const [total, ...laps] = match.slice(2).map(Number);
  assert.equal(total, laps.reduce((sum, ms) => sum + ms, 0));
});
