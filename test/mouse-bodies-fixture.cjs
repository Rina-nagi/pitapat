'use strict';

const { assert, boot, bootMember, crypto, http, normalizeAgent, os, TOKEN, untilDone } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { temporaryRoot, writeConfig, startServer } = require('./server-cli-fixture.cjs');
const exportAll = require('./conversation-export-fixture.cjs');

const MOUSE = 'mouse-m';
const BODY = { id: 'body-b', mouse: MOUSE, name: '梅', mouseName: '梅', mouseAliases: ['M梅'],
  kind: 'main', thread: null, collected: false };
const ORIGIN = { ...BODY, id: 'origin-a' };

async function home(t, origin, configOverrides) {
  const workspaces = [{ id: 'space-other', displayName: '杏', workDir: os.tmpdir(), homeIdentity: { id: 'mouse-other', name: '杏', aliases: [] } }];
  if (origin === 'local') workspaces.push({ id: 'space-m', displayName: '梅', workDir: os.tmpdir(),
    homeIdentity: { id: MOUSE, name: '梅', aliases: ['M梅'] } });
  const raw = workspaces.map(workspace => ({ id: workspace.id === 'space-m' ? 'local-m' : 'local-other',
    workspace: workspace.id, displayName: workspace.displayName, transport: 'local', runner: 'exec',
    exec: { command: process.execPath, args: ['--version'] }, workDir: os.tmpdir(),
    homeIdentity: workspace.homeIdentity }));
  const h = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), configOverrides, { agents: raw, workspaces });
  h.a = (await h.call('POST', '/api/device-keys', { name: '成员A', issueId: crypto.randomUUID() })).body;
  h.b = (await h.call('POST', '/api/device-keys', { name: '身体B', issueId: crypto.randomUUID() })).body;
  h.push = (device, entries, key) => h.call('POST', '/api/group/roster', { device, entries }, key ? { token: key } : {});
  assert.equal((await h.push('device-b', [], h.b.key)).status, 200);
  if (origin === 'member') assert.deepEqual((await h.push('device-a', [ORIGIN], h.a.key)).body.accepted, [ORIGIN.id]);
  h.workspaces = workspaces;
  h.add = (mouse = MOUSE, device = 'device-b') => h.call('POST', '/api/mouse-bodies', { mouse, device });
  h.remove = () => h.call('DELETE', `/api/mouse-bodies/${MOUSE}/device-b`);
  return h;
}

async function standalone(t, broken) {
  const { root, home: fakeHome } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const workspace = { id: 'space-m', displayName: '梅', workDir: fakeHome,
    homeIdentity: { id: MOUSE, name: '梅', aliases: ['M梅'] } };
  writeConfig(dataDir, { host: '127.0.0.1', port: 0, dbPath: path.join(dataDir, 'test.db'),
    archivePath: path.join(dataDir, 'archive.jsonl'), tokenFile: path.join(dataDir, 'auth.json'),
    notify: { type: 'none' }, nudge: { enabled: false }, contextWatch: { enabled: false } });
  fs.writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify({ workspaces: [workspace], agents: [
    { id: 'local-m', workspace: workspace.id, displayName: '梅', workDir: fakeHome, transport: 'local',
      runner: 'exec', exec: { command: process.execPath, args: ['--version'] }, homeIdentity: workspace.homeIdentity },
  ] }));
  const file = path.join(dataDir, 'mouse-bodies.json');
  if (broken) fs.writeFileSync(file, broken);
  const server = await startServer(t, fakeHome, dataDir);
  const token = JSON.parse(fs.readFileSync(server.runtime.tokenFile, 'utf8')).token;
  const call = async (target, method, route, body, key) => {
    const reply = await fetch(`http://127.0.0.1:${target.runtime.port}${route}`, { method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key || token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: reply.status, body: await reply.json() };
  };
  return { fakeHome, dataDir, server, file, call };
}

async function commandHome(t) {
  const h = await home(t, 'member');
  h.issue = (device, changes) => h.ctx.deviceCommands.issue({ device, name: 'probe', params: { private: 'command-params-private' },
    ttlMs: 30000, timeoutMs: 1000, ...changes });
  h.next = key => h.call('GET', '/api/device-commands/next', undefined, { token: key });
  h.result = (key, id, body) => h.call('POST', `/api/device-commands/${id}/result`, body, { token: key });
  return h;
}

async function commandKey(h) {
  const issued = await h.call('POST', '/api/device-keys', { name: '命令成员', issueId: crypto.randomUUID() });
  assert.equal(issued.status, 200);
  return issued.body;
}

async function commandMember(t, h, handlers) {
  const key = await commandKey(h);
  const member = await bootMember(t, { homeUrl: h.base, homeKey: key.key, commandHandlers: handlers,
    windows: [{ id: 'command-window', displayName: '命令成员', transport: 'local', runner: 'exec',
      exec: { command: process.execPath, args: ['--version'] }, workDir: os.tmpdir(), homeIdentity: { id: 'command-mouse', aliases: [] } }] });
  const device = member.ctx.homeBridge.rosterDevice();
  assert.equal((await h.push(device, [], key.key)).status, 200);
  return { ...member, device, key: key.key };
}

async function commandState(h, id, status) {
  await untilDone(() => h.ctx.deviceCommands.read(id)?.status === status, `command ${id} did not become ${status}`);
  return h.ctx.deviceCommands.read(id);
}

async function commandProxy(t, h, intercept) {
  const server = http.createServer((req, res) => {
    if (intercept(req, res)) return;
    const upstream = http.request(h.base + req.url, { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => { if (!res.destroyed) { res.writeHead(502); res.end('{"error":"proxy_unavailable"}'); } });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

const commandBootstrap = String.raw`
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
let ctx, server, release, clock;
process.on('message', message => {
  try {
    if (message.op === 'boot') {
      if (message.mode === 'copy') {
        clock = require('node:test').mock.timers;
        clock.enable({ apis: ['Date', 'setTimeout'], now: message.now });
      }
      const { build } = require(process.argv[1]);
      const { load } = require(path.join(path.dirname(process.argv[1]), 'config'));
      const handlers = message.mode === 'none' ? {} : { probe: async value => {
        fs.appendFileSync(message.marker, 'ran\n');
        process.send({ event: 'entered' });
        if (message.mode === 'hold') return new Promise(resolve => { release = resolve; });
        return value;
      } };
      ctx = build(load({ root: message.directory, configFile: path.join(message.directory, 'config.json'),
        agentsFile: path.join(message.directory, 'agents.json'), workspaceRoot: message.workspaceRoot }),
        message.mode === 'copy' ? {} : { commandHandlers: handlers });
      server = http.createServer(ctx.app);
      server.listen(0, '127.0.0.1', () => {
        process.send({ id: message.id, value: { port: server.address().port, pid: process.pid } });
        ctx.homeBridge?.start();
      });
    } else if (message.op === 'tick') {
      if (!clock) throw Object.assign(new Error('clock_not_enabled'), { code: 'clock_not_enabled' });
      clock.tick(message.value);
      process.send({ id: message.id, value: true });
    } else if (message.op === 'copyCrash') {
      const Sessions = require(path.join(path.dirname(process.argv[1]), 'lib/mouse-copy-sessions'));
      const reset = Sessions.prototype.reset;
      Sessions.prototype.reset = function(held, snapshots, timestamp) {
        reset.call(this, held.slice(0, message.value), snapshots, timestamp);
        fs.writeFileSync(path.join(message.directory, 'copy-crash.json'), JSON.stringify({ snapshots, completed: message.value }));
        process.kill(process.pid, 'SIGKILL');
      };
      process.send({ id: message.id, value: true });
    } else if (message.op === 'issue') process.send({ id: message.id, value: ctx.deviceCommands.issue(message.value) });
    else if (message.op === 'read') process.send({ id: message.id, value: ctx.deviceCommands.read(message.value) });
    else if (message.op === 'release') { release(message.value); process.send({ id: message.id, value: true }); }
  } catch (error) { process.send({ id: message.id, error: error.code || 'backend_operation_failed' }); }
});
`;

async function commandProcess(t, options) {
  const { root, home: fakeHome } = temporaryRoot(t);
  const dir = path.join(root, 'commands');
  fs.mkdirSync(dir);
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'command-process-fixture-token' }), { mode: 0o600 });
  if (options.homeBridge) {
    fs.writeFileSync(path.join(dir, 'home-key.json'), JSON.stringify({ token: options.homeKey }), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'home-bridge.json'), JSON.stringify({ ...options.homeBridge, tokenFile: 'home-key.json' }), { mode: 0o600 });
  }
  const config = { host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'), archivePath: path.join(dir, 'archive.jsonl'),
    tokenFile, projectsDir: path.join(dir, 'projects'), notify: { type: 'none' }, nudge: { enabled: false }, contextWatch: { enabled: false } };
  writeConfig(dir, config);
  const roster = options.roster ? options.roster(fakeHome) : { agents: [], workspaces: [
    { id: 'command-space', displayName: '命令测试', workDir: fakeHome, homeIdentity: { id: 'command-mouse', name: '命令测试', aliases: [] } },
  ] };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(roster));
  return commandBackend(t, { dir, fakeHome, mode: options.mode, authToken: 'command-process-fixture-token',
    workspaceRoot: options.mode === 'copy' ? path.join(root, 'workspaces') : undefined });
}

async function commandBackend(t, { dir, fakeHome, mode, authToken, workspaceRoot }) {
  const state = { dir, marker: path.join(dir, 'executions'), events: [], base: null, backend: null };
  state.start = async () => {
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', commandBootstrap, path.join(__dirname, '..', 'src/server.js')],
      { cwd: path.join(__dirname, '..'), env: require('./server-cli-fixture.cjs').cleanEnv(fakeHome), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const observed = require('./server-cli-fixture.cjs').collect(child);
    const pending = new Map();
    let sequence = 0;
    child.on('message', message => {
      if (message.event) { state.events.push(message.event); return; }
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      if (message.error) waiting.reject(Object.assign(new Error(message.error), { code: message.error }));
      else waiting.resolve(message.value);
    });
    observed.closed.then(() => {
      for (const waiting of pending.values()) waiting.reject(new Error('command backend exited'));
      pending.clear();
    });
    const rpc = (op, value) => new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      child.send({ id, op, value, ...(op === 'copyCrash' ? { directory: dir } : {}),
        ...(op === 'boot' ? { directory: dir, marker: state.marker, mode, workspaceRoot, now: Date.now() } : {}) });
    });
    const backend = { child, rpc, ...observed, stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      return observed.closed;
    } };
    t.after(backend.stop);
    const ready = await rpc('boot');
    state.base = `http://127.0.0.1:${ready.port}`;
    state.backend = backend;
    return backend;
  };
  state.call = async (method, route, value, token) => {
    const response = await fetch(state.base + route, { method, headers: { 'Content-Type': 'application/json',
      Authorization: `Bearer ${token === undefined ? authToken : token}` },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    return { status: response.status, body: await response.json() };
  };
  return state;
}

async function filesHome(t, origin) {
  const { root } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  fs.mkdirSync(dataDir);
  const h = await home(t, origin, { dbPath: path.join(dataDir, 'test.db') });
  assert.equal((await h.add()).status, 200);
  const MouseFiles = require('../src/lib/mouse-files');
  const original = MouseFiles.prototype.list;
  let store;
  const capture = t.mock.method(MouseFiles.prototype, 'list', function(mouse) {
    store = this;
    return original.call(this, mouse);
  });
  assert.equal((await h.call('GET', `/api/mouse-files/${MOUSE}`)).status, 200);
  capture.mock.restore();
  assert.ok(store);
  return { ...h, root, dataDir, mouseFiles: store };
}

function fileChange(file, content, expectedSha256) {
  return { path: file, expectedSha256, content: content === null ? null : Buffer.from(content).toString('base64') };
}

function fileClient(h, mode, token) {
  const call = async (method, suffix, body) => {
    const reply = await h.call(method, `/api/mouse-files/${MOUSE}${suffix}`, body, token ? { token } : {});
    if (reply.status !== 200) throw Object.assign(new Error(reply.body?.message || reply.body?.error),
      { statusCode: reply.status, code: reply.body?.error });
    return reply.body;
  };
  return mode === 'local' ? {
    list: () => h.mouseFiles.list(MOUSE), read: paths => h.mouseFiles.read(MOUSE, paths),
    write: changes => h.mouseFiles.write(MOUSE, changes, null),
  } : {
    list: () => call('GET', '', undefined), read: paths => call('POST', '/read', { paths }),
    write: changes => call('POST', '/write', { changes }),
  };
}

async function fileState(client, expected, device) {
  const listed = (await client.list()).files;
  const present = Object.entries(expected).filter(([, content]) => content !== null);
  assert.deepEqual(listed.map(entry => entry.path).sort(), present.map(([file]) => file).sort());
  for (const entry of listed) {
    const data = Buffer.from(expected[entry.path]);
    assert.equal(entry.sha256, crypto.createHash('sha256').update(data).digest('hex'));
    assert.equal(entry.bytes, data.length);
    assert.equal(typeof entry.modifiedAt, 'string');
    assert.ok(Number.isFinite(Date.parse(entry.modifiedAt)));
    if (device !== undefined) assert.equal(entry.device, device);
  }
  let batch = [], bytes = 0;
  const read = async () => {
    const reply = (await client.read(batch)).files;
    assert.deepEqual(reply.map(entry => entry.path), batch);
    for (const entry of reply) {
      if (expected[entry.path] === null) assert.equal(entry.content, null);
      else {
        const actual = Buffer.from(entry.content, 'base64'), wanted = Buffer.from(expected[entry.path]);
        assert.equal(actual.length, wanted.length);
        assert.equal(crypto.createHash('sha256').update(actual).digest('hex'), crypto.createHash('sha256').update(wanted).digest('hex'));
      }
    }
  };
  for (const [file, content] of Object.entries(expected)) {
    const length = content === null ? 0 : Buffer.byteLength(content);
    if (bytes + length > 8 * 1024 * 1024) { await read(); batch = []; bytes = 0; }
    batch.push(file); bytes += length;
  }
  await read();
  return listed;
}

function fileTree(directory) {
  return fs.readdirSync(directory, { recursive: true }).sort().flatMap(file => {
    const target = path.join(directory, file);
    return fs.statSync(target).isFile() ? [[file, fs.readFileSync(target).toString('base64')]] : [];
  });
}

async function syncFixture(t, mode, count) {
  const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture.js');
  const { root } = temporaryRoot(t);
  const homeDir = path.join(root, '家里的工作区'), memberDir = path.join(root, '成员的工作区');
  fs.mkdirSync(homeDir); fs.mkdirSync(memberDir);
  const snapshots = [], flows = [], processes = [];
  const { EventEmitter } = require('node:events'), starts = new EventEmitter();
  const spawn = (command, args, options) => {
    const proc = createFakeProcess({ input: mode === 'exec' ? 'raw' : 'json' }), sessionId = crypto.randomUUID();
    proc.on('stdin-message', message => {
      if (message.type === 'get_state') queueMicrotask(() => proc.say(piRpc.getState({ sessionId })));
    });
    snapshots.push({ command, args, root: options.cwd, agents: fs.existsSync(path.join(options.cwd, 'AGENTS.md'))
      ? fs.readFileSync(path.join(options.cwd, 'AGENTS.md'), 'utf8') : null });
    processes.push(proc);
    const snapshot = snapshots.at(-1);
    queueMicrotask(() => starts.emit('spawn', proc, snapshot));
    return proc;
  };
  const workspace = directory => ({ id: 'sync-space', displayName: '同步测试', workDir: directory,
    homeIdentity: { id: MOUSE, name: '梅', aliases: [] } });
  const windows = (directory, prefix, number, runner) => Array.from({ length: number }, (_, index) => ({
    id: `${prefix}-${index}`, workspace: 'sync-space', displayName: `${prefix}-${index}`, transport: 'local', runner,
    ...(runner === 'exec' ? { exec: { command: process.execPath, args: ['--version'] } }
      : { pi: { provider: 'fixture', model: 'fixture', args: [], extensions: [] } }),
    workDir: directory, homeIdentity: { id: MOUSE, aliases: [] },
  }));
  const homeSpaces = [workspace(homeDir)], homeWindows = windows(homeDir, 'sync-home', mode === 'local' ? count : 1, mode === 'local' ? 'pi' : 'exec');
  const h = await boot(t, homeWindows.map(value => normalizeAgent(value, homeSpaces)), {},
    { agents: homeWindows, workspaces: homeSpaces });
  h.ctx.manager.deps.spawn = (...args) => { const child = spawn(...args); h.spawned.add(child); return child; };
  const key = (await h.call('POST', '/api/device-keys', { name: '同步成员', issueId: crypto.randomUUID() })).body;
  const push = (device, entries) => h.call('POST', '/api/group/roster', { device, entries }, { token: key.key });
  let member = null, device = 'sync-test-body';
  if (mode !== 'local') {
    const tokenFile = path.join(root, 'member-token.json');
    fs.writeFileSync(tokenFile, JSON.stringify({ token: key.key }), { mode: 0o600 });
    const spaces = [workspace(memberDir)], raw = windows(memberDir, 'sync-member', count, mode === 'exec' ? 'exec' : 'pi');
    const homeBridge = { ...(mode === 'foreign' ? {} : { kind: 'mousecrew' }), privateUrl: h.base, publicUrl: h.base, tokenFile };
    member = await boot(t, raw.map(value => normalizeAgent(value, spaces)), mode === 'none' ? {} : { homeBridge },
      { agents: raw, workspaces: spaces });
    member.ctx.manager.deps.spawn = (...args) => { const child = spawn(...args); member.spawned.add(child); return child; };
    device = member.ctx.homeBridge?.rosterDevice() || device;
  }
  assert.equal((await push(device, [])).status, 200);
  if (mode !== 'unregistered') assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device })).status, 200);
  const MouseFiles = require('../src/lib/mouse-files'), original = MouseFiles.prototype.list, registered = MouseFiles.prototype.registered;
  let store;
  const capture = t.mock.method(MouseFiles.prototype, 'registered', function(mouse) { store = this; return registered.call(this, mouse); });
  assert.equal((await h.call('GET', `/api/mouse-files/${MOUSE}`)).status, mode === 'unregistered' ? 404 : 200);
  capture.mock.restore();
  assert.ok(store);
  const lists = [];
  t.mock.method(store, 'list', function(mouse) { lists.push(mouse); return original.call(this, mouse); });
  if (member?.ctx.homeBridge) {
    member.ctx.homeBridge.start();
    await untilDone(() => member.ctx.homeBridge.connected, 'member bridge did not connect');
  }
  const target = member || h, targetDir = member ? memberDir : homeDir, dataRequests = [];
  if (target.ctx.homeBridge) {
    const bridge = target.ctx.homeBridge, request = bridge.requestData.bind(bridge);
    t.mock.method(bridge, 'requestData', (...args) => {
      if (args[1].startsWith('/api/mouse-files/')) dataRequests.push([args[0], args[1]]);
      return request(...args);
    });
  }
  target.ctx.manager.on('flow', value => flows.push(value));
  let httpCalls = 0;
  if (mode === 'local') {
    const request = http.request.bind(http), fetch = globalThis.fetch.bind(globalThis);
    t.mock.method(http, 'request', (...args) => { httpCalls++; return request(...args); });
    t.mock.method(globalThis, 'fetch', (...args) => { httpCalls++; return fetch(...args); });
    await new Promise((resolve, reject) => {
      const req = http.request(`${h.base}/api/mouse-files/${MOUSE}`, { headers: { Authorization: `Bearer ${TOKEN}` } }, res => {
        res.resume(); res.on('end', () => { assert.equal(res.statusCode, 200); resolve(); });
      });
      req.on('error', reject); req.end();
    });
    assert.equal(httpCalls, 1);
    assert.equal((await h.call('GET', `/api/mouse-files/${MOUSE}`)).status, 200);
    assert.equal(httpCalls, 2);
  }
  const ids = (member ? member.ctx.manager.list() : h.ctx.manager.list()).map(value => value.id);
  const runtime = index => target.ctx.manager.runtime(ids[index]);
  const wake = async index => {
    const held = runtime(index), before = httpCalls;
    const next = new Promise(resolve => {
      const started = (proc, value) => {
        if (held.proc !== proc) return;
        starts.off('spawn', started); resolve(value);
      };
      starts.on('spawn', started);
    });
    held.start();
    const value = await next;
    if (mode === 'local') assert.equal(httpCalls, before, '家本机同步不能HTTP绕回自己，两个真实正对照已证明计数会响');
    return value;
  };
  const stop = async index => {
    const proc = runtime(index).proc;
    runtime(index).stop();
    if (proc && proc.exitCode === null) await untilDone(() => proc.exitCode !== null, 'fake model did not stop');
  };
  const get = file => {
    const listed = client.list().then(reply => reply.files.find(entry => entry.path === file));
    return listed.then(async entry => ({ entry: entry || null, content: (await client.read([file])).files[0].content }));
  };
  const client = fileClient({ ...h, mouseFiles: store }, 'http');
  const set = async (file, content) => {
    const current = await get(file);
    const reply = await client.write([fileChange(file, content, current.entry?.sha256 ?? null)]);
    assert.equal(reply.results[0].written, true);
    return reply.results[0].sha256;
  };
  const local = (file, content) => {
    const target = path.join(targetDir, ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (content === null) { if (fs.existsSync(target)) fs.unlinkSync(target); }
    else fs.writeFileSync(target, content);
  };
  const read = file => fs.existsSync(path.join(targetDir, ...file.split('/'))) ? fs.readFileSync(path.join(targetDir, ...file.split('/')), 'utf8') : null;
  const status = async () => {
    const value = await target.call('GET', '/api/workspaces/sync-space/docs-sync');
    assert.equal(value.status, 200);
    return value.body;
  };
  const baseline = async (file, content) => { local(file, content); await set(file, content); await wake(0); await stop(0); };
  const conflicted = async file => {
    await baseline(file, '原来那份'); local(file, '本机这份'); await set(file, '家里这份'); await wake(0); await stop(0);
  };
  const backups = () => fs.readdirSync(path.join(targetDir, '.mousecrew', 'doc-history'))
    .map(name => ({ name, content: fs.readFileSync(path.join(targetDir, '.mousecrew', 'doc-history', name), 'utf8') }));
  t.after(async () => {
    for (const proc of processes) if (proc.exitCode === null) proc.kill('SIGTERM');
    await new Promise(resolve => setImmediate(resolve));
  });
  return { h, target, root, homeDir, memberDir, targetDir, device, key, lists, snapshots, flows, processes, dataRequests, mouseFiles: store,
    get httpCalls() { return httpCalls; }, runtime, wake, stop, get, set, local, read, status, baseline, conflicted, backups, client, piRpc };
}

function holdFilesList(t, store) {
  const ready = Promise.withResolvers(), gate = Promise.withResolvers(), original = store.list.bind(store);
  const hold = t.mock.method(store, 'list', async mouse => {
    hold.mock.restore();
    ready.resolve();
    await gate.promise;
    return original(mouse);
  });
  t.after(() => gate.resolve());
  return { ready: ready.promise, release: gate.resolve };
}

async function originHome(t, { registered = false, localCount = 2, sourceCount = 3, claim = true,
  runner = 'exec', otherLocal = false } = {}) {
  const { root, home: fakeHome } = temporaryRoot(t);
  const workspaces = [{ id: 'origin-local', displayName: '本机旧鼠', workDir: fakeHome }];
  const raw = [{ id: 'local-origin', workspace: workspaces[0].id, displayName: '本机旧窗', workDir: fakeHome,
    transport: 'local', runner, ...(runner === 'exec' ? { exec: { command: process.execPath, args: ['--version'] } }
      : { pi: { provider: 'fake', model: 'fake', extensions: [], args: [] } }), compactKind: 'companion' }];
  if (otherLocal) {
    raw[0].homeIdentity = { id: 'old-local-window', aliases: [] };
    const workDir = path.join(root, 'other-local');
    fs.mkdirSync(workDir);
    workspaces.push({ id: 'other-local', displayName: '另一间本机家', workDir });
    raw.push({ id: 'other-origin', workspace: 'other-local', displayName: '另一扇本机窗', workDir,
      transport: 'local', runner: 'exec', exec: { command: process.execPath, args: ['--version'] } });
  }
  const h = await boot(t, raw.map(cfg => normalizeAgent(cfg, workspaces)), {}, { agents: raw, workspaces });
  const archive = h.ctx.conversationArchive, db = h.ctx.store.db;
  assert.equal(archive.backfill({ created: true }).ready, true);
  const a = (await h.call('POST', '/api/device-keys', { name: '原身来源A', issueId: crypto.randomUUID() })).body;
  const b = (await h.call('POST', '/api/device-keys', { name: '原有身体B', issueId: crypto.randomUUID() })).body;
  const sourceEntry = { ...ORIGIN, name: '来源窗口', mouseName: '来源鼠', mouseAliases: [] };
  const push = (device, entries, key) => h.call('POST', '/api/group/roster', { device, entries }, { token: key });
  assert.deepEqual((await push('device-a', [sourceEntry], a.key)).body.accepted, [sourceEntry.id]);
  assert.equal((await push('device-b', [], b.key)).status, 200);
  if (registered) {
    assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' })).status, 200);
    assert.deepEqual((await push('device-b', [BODY], b.key)).body.accepted, [BODY.id]);
  }
  const archiveMessage = require('../kit/core/conversationArchive/ArchiveMessage');
  const scopeOf = require('../kit/core/conversationArchive/conversationScope');
  const sourceWindow = h.ctx.manager.get(sourceEntry.id);
  const sourceScope = scopeOf(sourceWindow), targetScope = { partition: '', workspaceId: workspaces[0].id };
  const insert = (windowId, content, at) => {
    const rowId = h.ctx.store.msg.insert.run(`dm-${windowId}`, 'user', content, at, JSON.stringify({ dm: true }));
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(rowId.lastInsertRowid));
    archive.record(row, h.ctx.manager.get(windowId));
    return row;
  };
  const localRows = Array.from({ length: localCount }, (_, index) => insert(raw[0].id,
    `本机备份独有的旧原话 ${index}`, `2026-01-01T00:00:0${index}.000Z`));
  const sourceLines = Array.from({ length: sourceCount }, (_, index) => ({ homeIdentityId: sourceEntry.id,
    entry: archiveMessage({ id: 101 + index, role: 'user', content: `来源独有的原话 ${index}`,
      ts: `2026-01-0${4 - index}T00:00:00.000Z`, metadata: '{}' }, sourceWindow).entry, pairKey: null }));
  if (sourceLines.length) {
    const imported = await h.call('POST', '/api/archive-move/import', { rows: sourceLines }, { token: a.key });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal(imported.body.imported, sourceLines.length);
  }
  const library = h.ctx.manager.deps.getMemory();
  const remembered = scope => library.write(scope, [{ content: scope === targetScope ? '本机备份独有的旧记忆。' : '来源独有的记忆。',
    triggers: [scope === targetScope ? '本机旧事' : '来源旧事'] }], { source: 'import' })[0];
  const localMemory = localCount ? remembered(targetScope) : null, sourceMemory = sourceCount ? remembered(sourceScope) : null;
  assert.ok((!localMemory || localMemory.id) && (!sourceMemory || sourceMemory.id));
  const RecallLog = require('../src/lib/MemoryRecallLog'), recallLog = new RecallLog(h.ctx.store);
  const recallScopes = [];
  if (localCount) recallScopes.push([targetScope, raw[0].id]);
  if (sourceCount) recallScopes.push([sourceScope, sourceEntry.id]);
  for (const [scope, windowId] of recallScopes) recallLog.record({
    at: '2026-01-05T00:00:00.000Z', scope, windowId, localSessionId: null, messageId: 0,
    messageAt: '2026-01-05T00:00:00.000Z', surfaced: [], blocked: [] });
  const claimIdentity = id => h.call('PATCH', `/api/agents/${raw[0].id}/settings`,
    { homeIdentity: id === null ? null : { id, aliases: [] } });
  if (claim) {
    const claimed = await claimIdentity(MOUSE);
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  }
  const swap = (body = { mouse: MOUSE, workspaceId: targetScope.workspaceId, device: 'device-a' }, auth) =>
    h.call('POST', '/api/mouse-bodies/origin', body, auth);
  const exportLocal = () => exportAll(h.call, `/api/workspaces/${targetScope.workspaceId}/conversation-export`);
  const snapshot = () => originSnapshot(db);
  const oldFile = (entries, device) => {
    const file = archive.fileFor(device ? MOUSE : targetScope.workspaceId, device);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    return file;
  };
  const localFile = () => oldFile(localRows.map(row => archiveMessage(row, h.ctx.manager.get(raw[0].id)).entry));
  const sourceFile = () => oldFile(sourceLines.map(line => line.entry), 'device-a');
  return { ...h, root, fakeHome, db, archive, library, a, b, push, sourceEntry, sourceWindow, targetScope, sourceScope,
    sourceLines, localRows, localMemory, sourceMemory, claimIdentity, swap, exportLocal, snapshot, localFile, sourceFile };
}

function originSnapshot(db) {
  return ['messages', 'conversation_message_origins', 'memory_entries', 'memory_recall_log']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY ${table === 'conversation_message_origins' ? 'message_id' : 'id'}`).all());
}

function originRegistration(h) {
  const file = path.join(h.dir, 'mouse-bodies.json');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function originChange(db) {
  return db.prepare('SELECT * FROM mouse_origin_changes WHERE mouse = ?').get(MOUSE) ?? null;
}

async function pendingOrigin(h) {
  h.db.exec(`CREATE TRIGGER deny_pending_origin BEFORE UPDATE OF partition ON memory_entries
    BEGIN SELECT RAISE(ABORT, 'fixture_pending_write_denied'); END`);
  assert.equal((await h.swap()).status, 500);
  assert.equal(originChange(h.db).result, null);
  h.db.exec('DROP TRIGGER deny_pending_origin');
  return h;
}

async function archivedOrigin(t) {
  const h = await originHome(t, { claim: false });
  const localFile = h.localFile();
  assert.equal((await h.call('POST', '/api/agents/local-origin/archive', {})).status, 200);
  const directory = path.join(h.fakeHome, '.mousecrew', 'archive');
  const archived = fs.readdirSync(directory).find(name => name.startsWith('local-origin-'));
  const record = JSON.parse(fs.readFileSync(path.join(directory, archived, 'window.json'), 'utf8'));
  assert.equal(record.window.homeIdentity, undefined);
  const opened = await h.call('POST', '/api/workspaces/origin-local/windows', { displayName: '新原身窗',
    runner: 'pi', pi: { provider: 'fake', model: 'fake', command: [process.execPath, '--version'] } });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  const claimed = await h.call('PATCH', `/api/agents/${opened.body.id}/settings`, { homeIdentity: { id: MOUSE, aliases: [] } });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  return { ...h, localArchiveFile: localFile };
}

async function originProcess(t, h) {
  writeConfig(h.dir, { ...h.ctx.config, port: 0 });
  await h.close();
  const backend = await startServer(t, h.fakeHome, h.dir);
  const token = JSON.parse(fs.readFileSync(backend.runtime.tokenFile, 'utf8')).token;
  const call = async (method, route, body, auth = {}) => {
    const credential = Object.hasOwn(auth, 'token') ? auth.token : token;
    const response = await fetch(`http://127.0.0.1:${backend.runtime.port}${route}`, { method,
      headers: { 'Content-Type': 'application/json', ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  return { ...backend, call };
}

async function copyFixture(t, options = {}) {
  const { root } = temporaryRoot(t);
  const homeDir = path.join(root, 'home-workspace'), memberDir = path.join(root, 'member-workspace');
  fs.mkdirSync(homeDir); fs.mkdirSync(memberDir);
  const identity = { id: MOUSE, name: 'Companion', aliases: [] };
  const homeSpaces = [{ id: 'copy-home', displayName: options.clash ? 'Companion' : '本机旧工作区', workDir: homeDir, companion: true }];
  const memberSpaces = [{ id: 'copy-member', displayName: 'Companion', workDir: memberDir, homeIdentity: identity,
    companion: true, conversationRelay: { enabled: false, content: 'messages_and_tools' } }];
  options.configureSpaces?.(homeSpaces, memberSpaces);
  const window = (workspace, id) => ({ id, workspace: workspace.id, displayName: id, transport: 'local', runner: 'exec',
    exec: { command: process.execPath, args: ['--version'] }, workDir: workspace.workDir });
  const raw = [window(homeSpaces[0], 'copy-local-1'), window(homeSpaces[0], 'copy-local-2')];
  const h = await boot(t, raw.map(value => normalizeAgent(value, homeSpaces)),
    { workspaceRoot: options.noRoot ? null : path.join(root, 'workspaces') }, { agents: raw, workspaces: homeSpaces });
  const pairing = await h.call('POST', '/api/device-pair/codes');
  assert.equal(pairing.status, 200);
  const paired = await h.call('POST', '/api/device-pair/pair', { code: pairing.body.code, name: '拷贝成员' }, { token: null });
  assert.equal(paired.status, 200);
  const key = { ...paired.body.device, viewKey: paired.body.viewKey };
  const tokenFile = path.join(root, 'member-home-key.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: key.key }), { mode: 0o600 });
  const memberRaw = [{ ...window(memberSpaces[0], 'copy-member-main'), homeIdentity: { id: 'copy-member-main', aliases: [] } }];
  if (options.memberWindows === 2) memberRaw.push(window(memberSpaces[0], 'copy-member-second'));
  const homeBase = options.bridgeBase ? await options.bridgeBase(h) : h.base;
  const member = await boot(t, memberRaw.map(value => normalizeAgent(value, memberSpaces)), {
    homeBridge: { kind: 'mousecrew', privateUrl: homeBase, publicUrl: homeBase, tokenFile },
    workspaceRoot: options.noMemberRoot ? null : path.join(root, 'member-workspaces'),
  }, { agents: memberRaw, workspaces: memberSpaces }, options.commandHandlers === undefined ? {} : { commandHandlers: options.commandHandlers });
  const device = member.ctx.homeBridge.rosterDevice();
  assert.equal((await h.call('POST', '/api/group/roster', { device, entries: [] }, { token: key.key })).status, 200);
  const files = Object.fromEntries(Object.values(require('../src/lib/workspace-docs').DOC_FILES).map(file => [file, `成员 ${file}\n`]));
  files['.agents/skills/copy-test/SKILL.md'] = '成员自己的 skill\n';
  const put = (directory, file, content) => {
    const target = path.join(directory, ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content);
  };
  for (const [file, content] of Object.entries(files)) { put(memberDir, file, content); put(homeDir, file, `旧版 ${file}\n`); }
  put(homeDir, '.agents/skills/only-home/SKILL.md', '本机独有旧 skill\n');
  put(memberDir, 'project-code.js', '项目代码不能拷');
  put(memberDir, '.agents/skills/mousecrew-factory/SKILL.md', '出厂 skill 不能拷');
  const clock = require('node:test').mock.timers;
  await options.beforeConnect?.({ h, member, device, key });
  member.ctx.homeBridge.start();
  for (let count = 0; !member.ctx.homeBridge.connected && count < 300; count++) {
    clock.tick(10);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(member.ctx.homeBridge.connected, true, 'copy member did not connect');
  const clocks = [];
  const step = async () => {
    for (const backend of clocks) await backend.rpc('tick', 250);
    if (member.ctx.homeBridge.connected) await member.ctx.homeBridge.commands.poll(member.ctx.homeBridge.controller);
    await new Promise(resolve => setImmediate(resolve));
    clock.tick(250);
    await new Promise(resolve => setImmediate(resolve));
  };
  let lastJob = null;
  const wait = async (read, ready, description) => {
    let value;
    for (let count = 0; count < 300; count++) {
      await step(); value = await read();
      if (ready(value)) return value;
    }
    const latest = lastJob ? await h.call('GET', `/api/mouse-copy/${lastJob.id}`) : null;
    const job = latest ? { status: latest.status, state: latest.body.state, step: latest.body.step, error: latest.body.error } : null;
    assert.fail(`${description}: ${JSON.stringify({ value, job })}`);
  };
  const start = async (mode, target = null, caller = h) => {
    const reply = await caller.call('POST', '/api/mouse-copy', { direction: 'to_home', device, mouse: MOUSE, mode, target });
    assert.equal(reply.status, 202, JSON.stringify(reply.body));
    lastJob = reply.body.job;
    return reply.body.job;
  };
  const job = id => h.call('GET', `/api/mouse-copy/${id}`).then(reply => { assert.equal(reply.status, 200); lastJob = reply.body; return reply.body; });
  const done = id => wait(() => job(id), value => value.state !== 'running', '拷贝没有结束');
  const candidates = () => h.call('GET', `/api/mouse-copy/candidates?device=${encodeURIComponent(device)}&direction=to_home`);
  const listed = () => wait(candidates, reply => reply.status !== 202, '候选列表没有返回');
  const assertFiles = async workspaceId => {
    const spaces = (await h.call('GET', '/api/workspaces')).body.workspaces;
    const workspace = spaces.find(space => space.id === workspaceId);
    assert.ok(workspace, JSON.stringify(spaces));
    for (const [file, content] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(workspace.workDir, file), 'utf8'), content);
      assert.equal(fs.readFileSync(path.join(memberDir, file), 'utf8'), content);
    }
    assert.equal(fs.existsSync(path.join(workspace.workDir, 'project-code.js')), false);
    assert.equal(fs.existsSync(path.join(workspace.workDir, '.agents/skills/mousecrew-factory/SKILL.md')), false);
    const heads = await h.call('GET', `/api/mouse-files/${MOUSE}`);
    assert.equal(heads.status, 200);
    assert.deepEqual(heads.body.files.map(file => file.path).sort(), Object.keys(files).sort());
    const contents = await h.call('POST', `/api/mouse-files/${MOUSE}/read`, { paths: Object.keys(files) });
    for (const file of contents.body.files) assert.equal(Buffer.from(file.content, 'base64').toString('utf8'), files[file.path]);
    return workspace;
  };
  const snapshot = async () => ({
    roster: fs.readFileSync(h.agentsFile, 'utf8'),
    registration: fs.existsSync(path.join(h.dir, 'mouse-bodies.json')) ? fs.readFileSync(path.join(h.dir, 'mouse-bodies.json'), 'utf8') : null,
    files: fs.existsSync(path.join(h.dir, 'mouse-files')) ? fileTree(path.join(h.dir, 'mouse-files')) : [],
    target: fileTree(homeDir),
    sessions: await Promise.all(raw.map(window => h.call('GET', `/api/agents/${window.id}/sessions`).then(reply => reply.body))),
  });
  return { root, h, member, homeDir, memberDir, device, key, identity, files, put, clock, clocks, step, wait, start, job, done, candidates, listed, assertFiles, snapshot };
}

async function copyToMemberFixture(t, options = {}) {
  const f = await copyFixture(t, { ...options, clash: true, configureSpaces(home, member) {
    home[0].conversationRelay = { enabled: false, content: 'messages_and_tools' };
    if (options.noClash) {
      member[0].displayName = '成员原有工作区';
      member[0].homeIdentity = { id: 'member-original', name: '成员原有鼠', aliases: [] };
    }
    options.configureSpaces?.(home, member);
  } });
  const files = Object.fromEntries(Object.keys(f.files).map(file => [file, `旧版 ${file}\n`]));
  files['.agents/skills/only-home/SKILL.md'] = '本机独有旧 skill\n';
  f.put(f.homeDir, 'source-project.js', '家项目代码不能拷');
  f.put(f.homeDir, '.agents/skills/mousecrew-factory/SKILL.md', '家出厂 skill 不能拷');
  const start = async (mode, target = null, caller = f.h) => {
    const reply = await caller.call('POST', '/api/mouse-copy', { direction: 'to_member', device: f.device, workspace: 'copy-home', mode, target });
    assert.equal(reply.status, 202, JSON.stringify(reply.body));
    return f.job(reply.body.job.id);
  };
  const candidates = () => f.h.call('GET', `/api/mouse-copy/candidates?device=${encodeURIComponent(f.device)}&direction=to_member`);
  const assertFiles = async (workspaceId, mouse) => {
    const spaces = (await f.member.call('GET', '/api/workspaces')).body.workspaces;
    const workspace = spaces.find(space => space.id === workspaceId);
    assert.ok(workspace, JSON.stringify(spaces));
    for (const [file, content] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(workspace.workDir, file), 'utf8'), content, `成员 ${file}`);
      assert.equal(fs.readFileSync(path.join(f.homeDir, file), 'utf8'), content, `家来源 ${file}`);
    }
    const heads = await f.h.call('GET', `/api/mouse-files/${mouse}`);
    assert.equal(heads.status, 200, JSON.stringify(heads.body));
    assert.deepEqual(heads.body.files.map(file => file.path).sort(), Object.keys(files).sort());
    const contents = await f.h.call('POST', `/api/mouse-files/${mouse}/read`, { paths: Object.keys(files) });
    assert.equal(contents.status, 200);
    for (const file of contents.body.files) assert.equal(Buffer.from(file.content, 'base64').toString('utf8'), files[file.path], file.path);
    assert.equal(fs.existsSync(path.join(workspace.workDir, 'source-project.js')), false);
    return workspace;
  };
  const snapshot = async () => ({ home: await f.snapshot(), memberRoster: fs.readFileSync(f.member.agentsFile, 'utf8'),
    memberFiles: fileTree(f.memberDir), memberRoot: fs.existsSync(f.member.ctx.config.workspaceRoot || '') ? fileTree(f.member.ctx.config.workspaceRoot) : null,
    memberSessions: await Promise.all(f.member.ctx.manager.list().map(window => f.member.call('GET', `/api/agents/${window.id}/sessions`).then(reply => reply.body))) });
  const assertMemberUnchanged = async before => {
    const after = await snapshot();
    for (const key of ['memberRoster', 'memberFiles', 'memberRoot', 'memberSessions']) assert.deepEqual(after[key], before[key], key);
  };
  return { ...f, files, start, candidates, listed: () => f.wait(candidates, reply => reply.status !== 202, '家到成员候选没有返回'),
    assertFiles, snapshot, assertMemberUnchanged };
}

async function interruptCopy(t, f, step) {
  const owner = step === 'create' ? require('../src/lib/workspace-create') : require('../src/lib/mouse-bodies-origin');
  const held = t.mock.method(owner.prototype, step === 'create' ? 'commit' : 'change', () => {
    throw Object.assign(new Error('fixture_copy_write_denied'), { code: 'EACCES' });
  });
  const started = await f.start('new');
  const paused = await f.wait(() => f.job(started.id), job => job.error?.code === 'EACCES', '没有停在指定写盘断点');
  assert.equal(paused.state, 'running');
  assert.equal(paused.step, step);
  return { job: paused, release: () => held.mock.restore() };
}

async function interruptMemberCreation(t, f) {
  const WorkspaceCreate = require('../src/lib/workspace-create');
  const State = require('../src/lib/mouse-copy-receiver-state'), save = State.prototype.prepareCreation;
  t.mock.method(State.prototype, 'prepareCreation', function(workspaceId, mouse, directory) {
    assert.equal(fs.existsSync(directory), false, '预留必须早于建目录');
    const record = save.call(this, workspaceId, mouse, directory);
    assert.deepEqual(this.readCreation(workspaceId), record, '建目录前从权威读口读回预留');
    return record;
  });
  const root = f.member.ctx.config.workspaceRoot, commit = WorkspaceCreate.prototype.commitEmpty;
  const held = t.mock.method(WorkspaceCreate.prototype, 'commitEmpty', function(settings, workspaceRoot) {
    if (workspaceRoot === root) throw Object.assign(new Error('fixture_member_roster_denied'), { code: 'EACCES' });
    return commit.call(this, settings, workspaceRoot);
  });
  const started = await f.start('new');
  const job = await f.wait(() => f.job(started.id), value => value.error?.code === 'member_offline', '没有停在B名册写入前');
  assert.equal(job.state, 'running'); assert.equal(job.step, 'member');
  const state = new State(path.dirname(f.member.ctx.config.dbPath), () => {}), saved = state.readCreation(job.workspaceId);
  assert.equal(saved.mouse, job.mouse);
  return { job, state, directory: saved.directory, release: () => held.mock.restore() };
}

async function copyBeforeDone(t, f, mode) {
  const Ledger = require('../src/lib/mouse-copy-ledger'), update = Ledger.prototype.update;
  const held = t.mock.method(Ledger.prototype, 'update', function(id, patch) {
    if (patch.state === 'done') throw Object.assign(new Error('fixture_copy_done_write_denied'), { code: 'EACCES' });
    return update.call(this, id, patch);
  });
  const started = await f.start(mode);
  const job = await f.wait(() => f.job(started.id), value => value.error?.code === 'EACCES', '没有停在完成记账之前');
  assert.equal(job.state, 'running');
  assert.equal(job.step, 'sync');
  return { job, release: () => held.mock.restore() };
}

async function copyRestart(t, f) {
  writeConfig(f.h.dir, { ...f.h.ctx.config, port: 0 });
  await f.member.close();
  await f.h.close();
  const token = JSON.parse(fs.readFileSync(f.h.ctx.config.tokenFile, 'utf8')).token;
  const state = await commandBackend(t, { dir: f.h.dir, fakeHome: path.join(f.root, 'home'), mode: 'copy',
    authToken: token, workspaceRoot: f.h.ctx.config.workspaceRoot });
  const backend = await state.start();
  f.h.call = (method, route, body, auth = {}) => state.call(method, route, body, auth.token);
  f.clocks.push(backend);
  return backend;
}

async function copyMemberProcess(t, f, homeBase) {
  writeConfig(f.member.dir, { ...f.member.ctx.config, port: 0 });
  fs.writeFileSync(path.join(f.member.dir, 'home-bridge.json'), JSON.stringify({ ...f.member.ctx.config.homeBridge,
    privateUrl: homeBase, publicUrl: homeBase }));
  const token = JSON.parse(fs.readFileSync(f.member.ctx.config.tokenFile, 'utf8')).token;
  const fakeHome = path.join(f.root, 'member-process-home'); fs.mkdirSync(fakeHome, { recursive: true });
  const state = await commandBackend(t, { dir: f.member.dir, fakeHome, mode: 'copy', authToken: token,
    workspaceRoot: f.member.ctx.config.workspaceRoot });
  const backend = await state.start();
  f.member.call = (method, route, body, auth = {}) => state.call(method, route, body, auth.token);
  f.clocks.push(backend);
  return state;
}

async function copyPeer(f, device, entries) {
  const key = await commandKey(f.h);
  const pushed = await f.h.call('POST', '/api/group/roster', { device, entries }, { token: key.key });
  assert.equal(pushed.status, 200);
  assert.deepEqual(pushed.body.accepted, entries.map(entry => entry.id));
  assert.deepEqual(pushed.body.rejected, []);
  return key;
}

module.exports = { MOUSE, BODY, ORIGIN, home, standalone, commandHome, commandMember, commandState, commandProxy, commandProcess, commandKey, copyFixture, copyToMemberFixture, copyPeer, interruptCopy, interruptMemberCreation, copyBeforeDone, copyRestart, copyMemberProcess, commandBackend,
  filesHome, fileChange, fileClient, fileState, fileTree, syncFixture, holdFilesList, originHome, originProcess,
  originSnapshot, pendingOrigin, originRegistration, originChange, archivedOrigin };
