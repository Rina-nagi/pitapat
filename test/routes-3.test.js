const { CAPABILITIES, CREW, EventEmitter, HEALTH_CAPABILITIES, ROOT_VERSION, TOKEN, assert, assertHealth, boot, claudeProjectDirectory, fakeShellProcess, flushEventLoop, fs, http, loadServerManifest, normalizeAgent, once, os, path, perms, png, readDeviceResources, start, test } = require('./routes-helpers.cjs');


test('forced new session records stopped background work in the old history before the separator', async t => {
  const local = normalizeAgent({ id: 'local', transport: 'local', runner: 'claude', workDir: os.tmpdir(), repos: [] });
  const { call, ctx } = await boot(t, [local], {}, [local]);
  const runtime = ctx.manager.runtime('local');
  const oldSession = runtime.ensureLocalSession();
  runtime._handleSignal({ type: 'session', sessionId: 'old-cli' });
  runtime.state = 'idle';
  runtime.proc = fakeShellProcess();
  const token = runtime.beginSessionChange();
  assert.ok(token);
  runtime._handleSignal({ type: 'background:snapshot', tasks: [{ taskId: 'task-a', taskType: 'local_agent' }] });
  runtime._handleSignal({ type: 'background:started', taskId: 'task-a' });
  const events = [];
  runtime.on('background-task', event => events.push(event));
  runtime.newSession(token);
  assert.equal(runtime.backgroundTaskCount(), 0);
  const finished = events.filter(event => event.action === 'finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'stopped');
  assert.equal(finished[0].sessionId, oldSession);
  assert.ok(finished[0].observedTimes.includes('endedAt'));
  const history = (await call('GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(oldSession)}`)).body.messages;
  const ended = history.find(row => {
    const metadata = JSON.parse(row.metadata);
    return metadata.type === 'background-task' && metadata.action === 'finished' && metadata.taskId === 'task-a';
  });
  assert.ok(ended);
  assert.equal(JSON.parse(ended.metadata).sessionId, oldSession);
  const all = (await call('GET', '/api/agent/local/history')).body.messages;
  const endedIndex = all.findIndex(row => row.id === ended.id);
  const separatorIndex = all.findLastIndex(row => row.content === 'session-separator');
  assert.ok(endedIndex >= 0 && separatorIndex > endedIndex);
});

test('background agent output route refuses JSONL symlinks outside the session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-output-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const local = normalizeAgent({ id: 'local', transport: 'local', runner: 'claude', workDir: root, repos: [] });
  const { call, ctx } = await boot(t, [local], {}, [local]);
  const runtime = ctx.manager.runtime('local');
  runtime.cfg.claudeHome = root;
  runtime.ensureLocalSession();
  runtime._handleSignal({ type: 'session', sessionId: 'session-a' });
  runtime._handleSignal({ type: 'background:snapshot', tasks: [{ taskId: 'agent-a', taskType: 'local_agent' }] });
  const slug = require('../kit/import/claudeProjectDirectory')(root);
  const dir = path.join(root, 'projects', slug, runtime.sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const outside = path.join(root, 'outside.jsonl');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, path.join(dir, 'agent-agent-a.jsonl'));
  const response = await call('GET', '/api/agent/local/background-tasks/agent-a/output');
  assert.equal(response.status, 404);
  assert.deepEqual(response.body, { error: '取不到' });
});

test('normal shutdown broadcasts browser release before detaching group SSE clients', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-shutdown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }));
  fs.chmodSync(tokenFile, 0o600);
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'),
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces: [],
  };
  const parentPort = new EventEmitter();
  parentPort.postMessage = () => {};
  const previousSigint = new Set(process.listeners('SIGINT'));
  const previousSigterm = new Set(process.listeners('SIGTERM'));
  const originalExit = process.exit;
  const originalSetTimeout = global.setTimeout;
  const exits = [], shutdownTimeouts = [];
  let observeExit;
  const exited = new Promise(resolve => { observeExit = resolve; });
  let ctx;
  let shutdown;
  const login = { destroyed: false, destroy() { this.destroyed = true; } };

  try {
    process.exit = (code) => { exits.push(code); observeExit(); };
    ctx = start({ loaded: { config, agents: CREW, roster: CREW }, parentPort, login });
    if (!ctx.server.listening) await once(ctx.server, 'listening');
    shutdown = process.listeners('SIGTERM').find((listener) => !previousSigterm.has(listener));
    assert.ok(shutdown, 'start registers its shutdown callback');
    assert.equal(
      process.listeners('SIGINT').find((listener) => !previousSigint.has(listener)),
      shutdown,
    );

    const writes = [];
    ctx.hub.addClient({ write: (chunk) => writes.push(chunk) });
    ctx.browserMcp.setOwner('backend');
    global.setTimeout = (callback, ms, ...args) => {
      if (ms !== 3000) return originalSetTimeout(callback, ms, ...args);
      shutdownTimeouts.push(ms);
      return { unref() {} };
    };

    const closed = once(ctx.server, 'close');
    shutdown();
    await closed;
    await exited;
    assert.equal(login.destroyed, true);
    assert.deepEqual(writes, [
      'data: {"type":"browser_owner","agent":"backend","displayName":"backend"}\n\n',
      'data: {"type":"browser_owner","agent":null}\n\n',
    ]);
    assert.deepEqual(exits, [0]);
    assert.deepEqual(shutdownTimeouts, [3000]);
  } finally {
    global.setTimeout = originalSetTimeout;
    process.exit = originalExit;
    if (shutdown) {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
    }
    if (ctx) {
      if (ctx.server.listening) await new Promise((resolve) => ctx.server.close(resolve));
      if (ctx.browserMcp) ctx.browserMcp.destroy();
      if (ctx.browserClient) ctx.browserClient.destroy();
      ctx.projectDocuments.detach();
      ctx.meetings.detach();
      ctx.hub.detach();
      ctx.dispatcher.detach();
      ctx.lifetick.stop();
      ctx.manager.destroyAll();
      await ctx.store.close();
    }
  }
});
test('health reports the server version and capabilities without authentication', async (t) => {
  const { call } = await boot(t);
  const expected = {
    ok: true,
    agents: CREW.length,
    version: ROOT_VERSION,
    protocol: 1, capabilities: HEALTH_CAPABILITIES,
  };
  const first = assertHealth((await call('GET', '/healthz', undefined, { token: null })).body, expected);
  assert.deepEqual((await call('GET', '/healthz', undefined, { token: null })).status, 200);
  const second = assertHealth(
    (await call('GET', '/healthz', undefined, { token: 'wrong-token-same-length!!' })).body,
    expected,
  );
  assert.equal(second.startedAt, first.startedAt, 'startedAt is the boot moment, not per request');
  assert.ok(Date.parse(second.now) >= Date.parse(first.now), 'now moves with the server clock');
});

test('health advertises thread-asks with and without a home bridge', async (t) => {
  const local = await boot(t);
  assert.equal((await local.call('GET', '/healthz', undefined, { token: null }))
    .body.capabilities.includes('thread-asks'), true);

  const bridged = await boot(t, CREW, {
    homeBridge: {
      privateUrl: 'http://127.0.0.1:1', publicUrl: 'http://127.0.0.1:1', tokenFile: '/dev/null',
    },
  });
  assert.equal((await bridged.call('GET', '/healthz', undefined, { token: null }))
    .body.capabilities.includes('thread-asks'), true);
});

test('healthz now really moves between requests while startedAt stays fixed', async (t) => {
  const { call } = await boot(t);
  const first = (await call('GET', '/healthz', undefined, { token: null })).body;
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = (await call('GET', '/healthz', undefined, { token: null })).body;
  assert.ok(Date.parse(second.now) > Date.parse(first.now), 'now is read at request time, not cached');
  assert.equal(second.startedAt, first.startedAt, 'startedAt is the boot moment');
});

test('device resource route requires a token and lets desktop and phone keys read the exact response', async t => {
  const expected = {
    disk: { freeBytes: 40 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, low: false },
    memory: { availableBytes: 2 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, low: false },
  };
  const deviceResources = () => readDeviceResources({
    directory: '/fixture/data',
    statfs: () => ({ bavail: 40, bfree: 90, blocks: 100, bsize: 1024 ** 3 }),
    availableMemory: () => 2 * 1024 ** 3,
    totalMemory: () => 16 * 1024 ** 3,
  });
  const { call } = await boot(t, CREW, {}, CREW, { deviceResources });

  assert.equal((await call('GET', '/api/device/resources', undefined, { token: null })).status, 401);
  assert.deepEqual(await call('GET', '/api/device/resources'), { status: 200, body: expected });
  const code = (await call('POST', '/api/phone/codes')).body.code;
  const phone = await call('POST', '/api/phone/pair', { code, name: '资源手机' }, { token: null });
  assert.deepEqual(await call('GET', '/api/v1/device/resources', undefined, { token: phone.body.token }), {
    status: 200, body: expected,
  });
});

test('resident service routes mount the injected owner and keep request paths out of log reads', async t => {
  const calls = [];
  const residentServices = {
    async list() { calls.push(['list']); return { checkedAt: 'now', registry: { ok: true }, services: [] }; },
    logs(id, lines) { calls.push(['logs', id, lines]); return { id, files: [] }; },
    async restart(id) { calls.push(['restart', id]); return { ok: true, confirmed: true }; },
  };
  const { call, ctx } = await boot(t, CREW, {}, CREW, { residentServices });
  assert.equal(ctx.residentServices, residentServices);
  assert.equal((await call('GET', '/api/services', undefined, { token: null })).status, 401);
  assert.deepEqual(await call('GET', '/api/services'), {
    status: 200, body: { checkedAt: 'now', registry: { ok: true }, services: [] },
  });
  assert.deepEqual(await call('GET', '/api/services'), {
    status: 200, body: { checkedAt: 'now', registry: { ok: true }, services: [] },
  });
  assert.deepEqual(await call('GET', '/api/services/probe/logs?lines=9000&path=/etc/passwd'), {
    status: 200, body: { id: 'probe', files: [] },
  });
  assert.deepEqual(await call('GET', '/api/services/probe/logs'), {
    status: 200, body: { id: 'probe', files: [] },
  });
  assert.equal((await call('GET', '/api/services/probe/logs?lines=0')).status, 400);
  assert.equal((await call('GET', '/api/services/probe/logs?lines=2&lines=3')).status, 400);
  assert.deepEqual(await call('POST', '/api/services/probe/restart'), {
    status: 200, body: { ok: true, confirmed: true },
  });
  assert.deepEqual(calls, [
    ['list'], ['list'], ['logs', 'probe', 2000], ['logs', 'probe', 200], ['restart', 'probe'],
  ]);
});

test('shell routes enforce input, ownership, cancellation, and scoped-token boundaries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [
    { id: 'local', transport: 'local', runner: 'claude', workDir: path.join(root, 'local') },
    { id: 'terminal', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  let nextPid = 998800;
  const processes = [];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw, {
    shellSpawn: () => {
      const proc = fakeShellProcess(nextPid++);
      processes.push(proc);
      return proc;
    },
  });
  assert.equal((await call('POST', '/api/agent/local/shell', { command: '' })).status, 400);
  assert.equal((await call('POST', '/api/agent/local/shell', { command: '   ' })).status, 400);
  assert.equal((await call('POST', '/api/agent/terminal/shell', { command: 'printf x' })).status, 409);
  assert.equal((await call('POST', '/api/agent/local/shell/abort')).status, 409);

  const scoped = ctx.scopedTokens.create('local');
  assert.equal((await call('POST', '/api/agent/local/shell', { command: 'printf blocked' }, { token: scoped })).status, 403);
  assert.equal((await call('POST', '/api/agent/local/shell/abort', undefined, { token: scoped })).status, 403);
  assert.equal(processes.length, 0, 'scoped token must not start a shell');

  const started = await call('POST', '/api/agent/local/shell', { command: 'printf hello' });
  assert.equal(started.status, 202);
  assert.equal((await call('POST', '/api/agent/local/shell', { command: 'printf second' })).status, 409);
  processes[0].stdout.write('hello\n');
  processes[0].stdout.end();
  processes[0].stderr.end();
  processes[0].emit('close', 0);
  await flushEventLoop();
  assert.equal((await call('POST', '/api/agent/local/shell/abort')).status, 409);

  const second = await call('POST', '/api/agent/local/shell', { command: 'sleep 30' });
  assert.equal(second.status, 202);
  assert.equal((await call('POST', '/api/agent/local/shell/abort')).status, 202);
  processes[1].stdout.end();
  processes[1].stderr.end();
  processes[1].emit('close', null, 'SIGTERM');
});

test('shell completion stores raw output and broadcasts the existing command-output event', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root }];
  let proc;
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw, {
    shellSpawn: () => { proc = fakeShellProcess(998900); return proc; },
  });
  const events = await fetch(`${base}/api/agents/events`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const reader = events.body.getReader();
  const first = await reader.read();
  assert.match(Buffer.from(first.value).toString('utf8'), /"type":"hello"/);
  assert.equal((await call('POST', '/api/agent/local/shell', { command: 'printf raw' })).status, 202);
  proc.stdout.write('raw output\n');
  proc.stdout.end();
  proc.stderr.end();
  proc.emit('close', 0);
  let transcript = '';
  for (let count = 0; count < 10 && !transcript.includes('command-output'); count += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    transcript += Buffer.from(chunk.value).toString('utf8');
  }
  assert.match(transcript, /command-output/);
  assert.match(transcript, /raw output/);
  const rows = ctx.store.db.prepare(
    'SELECT role, content, metadata FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 1',
  ).all('dm-local');
  assert.equal(rows[0].role, 'system');
  assert.equal(rows[0].content, 'raw output\n');
  const metadata = JSON.parse(rows[0].metadata);
  assert.equal(metadata.type, 'command-output');
  assert.equal(metadata.text, 'raw output\n');
  assert.doesNotMatch(rows[0].content, /Ran `|```/);
  await reader.cancel();
});

test('isolated fake Claude and Pi windows expose shell lifecycle, pwd, history, and next-prompt stdin', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-isolated-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [
    { id: 'claude', transport: 'local', runner: 'claude', workDir: path.join(root, 'claude') },
    { id: 'pi', transport: 'local', runner: 'pi', workDir: path.join(root, 'pi') },
  ];
  const processes = [];
  const events = [];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw, {
    shellSpawn: () => {
      const proc = fakeShellProcess(999000 + processes.length);
      processes.push(proc);
      return proc;
    },
  });
  for (const [index, id] of ['claude', 'pi'].entries()) {
    const seen = [];
    for (const event of ['shell:start', 'shell:output', 'shell:done']) {
      ctx.manager.on(event, payload => {
        if (payload.agent === id) seen.push({ event, payload });
      });
    }
    assert.equal((await call('POST', `/api/agent/${id}/shell`, { command: 'printf marker; pwd' })).status, 202);
    const proc = processes[index];
    proc.stdout.write('marker\n');
    proc.stdout.write(Buffer.from(ctx.manager.get(id).workDir));
    proc.stdout.end();
    proc.stderr.end();
    proc.emit('close', 0);
    await flushEventLoop();
    assert.deepEqual(seen.map(item => item.event), ['shell:start', 'shell:output', 'shell:done']);
    const done = seen.find(item => item.event === 'shell:done').payload;
    assert.match(done.output, /marker/);
    assert.match(done.output, new RegExp(ctx.manager.get(id).workDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const row = ctx.store.db.prepare(
      'SELECT content, metadata FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 1',
    ).get(`dm-${id}`);
    assert.equal(row.content, done.output);
    assert.equal(JSON.parse(row.metadata).text, done.output);

    const rt = ctx.manager.runtime(id);
    const writes = [];
    rt.runner = { persistent: true, write: (_proc, text) => writes.push(text) };
    rt.proc = {};
    rt.state = 'idle';
    const work = rt.send('model prompt', { caller: 'dm', source: 'dm' });
    const job = rt.currentJob;
    assert.match(writes[0], /Ran `printf marker; pwd`/);
    assert.match(writes[0], /model prompt/);
    job.resolve({ text: '' });
    rt.currentJob = null;
    rt._finishTurnState();
    await work;
  }
});

test('shell spawn failure is persisted as a visible command result', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-spawn-error-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw, {
    shellSpawn: () => { throw new Error('synthetic spawn failure'); },
  });
  assert.equal((await call('POST', '/api/agent/local/shell', { command: 'printf never-runs' })).status, 202);
  const row = ctx.store.db.prepare(
    'SELECT content, metadata FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 1',
  ).get('dm-local');
  assert.match(row.content, /Command failed to start: synthetic spawn failure/);
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.error, 'synthetic spawn failure');
  assert.match(metadata.text, /Command failed to start/);
});

test('the server manifest owns unique capabilities and refuses an unreadable version', (t) => {
  const names = CAPABILITIES.map(({ name }) => name);
  assert.deepEqual(names, [...names].sort());
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes('files'));
  assert.ok(names.includes('login'));
  assert.ok(names.includes('standalone-tools'));
  assert.ok(names.includes('thread-asks'));
  assert.ok(names.includes('agent-status-detail'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-server-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const packageFile = path.join(dir, 'package.json');
  assert.throws(() => loadServerManifest(packageFile), /cannot read server version.*ENOENT/);
  fs.writeFileSync(packageFile, JSON.stringify({ version: null }));
  assert.throws(() => loadServerManifest(packageFile), /version.*must be a non-empty string/);
  fs.writeFileSync(packageFile, JSON.stringify({ version: '' }));
  assert.throws(() => loadServerManifest(packageFile), /version.*must be a non-empty string/);
});

test('file routes require a token and read workspaces created after server startup', async (t) => {
  const { call, dir } = await boot(t, [], {}, { workspaces: [], agents: [] });
  assert.deepEqual(await call('GET', '/api/files/locations', undefined, { token: null }), {
    status: 401, body: { error: 'unauthorized' },
  });
  assert.deepEqual((await call('GET', '/api/files/locations')).body.locations, [
    { id: 'projects', kind: 'projects', name: 'Projects' },
  ]);

  // 工位建在后台数据根（dir）外面：数据目录整个受保护，工位不能落在它里面
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-runtime-ws-'));
  t.after(() => fs.rmSync(workRoot, { recursive: true, force: true }));
  const workDir = path.join(workRoot, 'runtime-workspace');
  fs.mkdirSync(workDir);
  fs.writeFileSync(path.join(workDir, 'runtime-only.txt'), 'created after startup');
  const created = await call('POST', '/api/workspaces', { displayName: 'Runtime', workDir });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const location = `workspace:${created.body.workspace.id}`;
  const locations = (await call('GET', '/api/files/locations')).body.locations;
  assert.ok(locations.some(item => item.id === location && item.name === 'Runtime'));

  const query = `location=${encodeURIComponent(location)}`;
  const listed = await call('GET', `/api/files/directory?${query}`);
  assert.equal(listed.status, 200);
  const listedEntries = listed.body.entries.map(({ name }) => name).filter(name => name !== '.mousecrew');
  assert.deepEqual(listedEntries, ['runtime-only.txt']);
  const read = await call('GET', `/api/files/file?${query}&path=runtime-only.txt`);
  assert.equal(read.status, 200);
  assert.equal(read.body.content, 'created after startup');
});

test('file image route serves original bytes with nosniff headers and mirrors file-route refusals', async (t) => {
  const { call, base, dir } = await boot(t, [], {}, { workspaces: [], agents: [] });
  // 工位和「工位外的文件」都建在后台数据根（dir）外面：数据目录整个受保护，它们不能落在它里面；dir 只留作「绝对路径不该出现在报错里」的样本
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-img-ws-'));
  t.after(() => fs.rmSync(workRoot, { recursive: true, force: true }));
  const workDir = path.join(workRoot, 'img-workspace');
  fs.mkdirSync(workDir);
  const pngBytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(300 * 1024, 0x5a)]);
  fs.writeFileSync(path.join(workDir, 'big.png'), pngBytes);
  fs.writeFileSync(path.join(workDir, 'text.png'), 'definitely not an image');
  fs.writeFileSync(path.join(workDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const outside = path.join(workRoot, 'outside.png');
  fs.writeFileSync(outside, pngBytes);
  fs.symlinkSync(outside, path.join(workDir, 'leak.png'));
  const limit = 20 * 1024 * 1024;
  fs.writeFileSync(path.join(workDir, 'over.png'), Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(limit + 1 - 8, 0x22)]));
  const created = await call('POST', '/api/workspaces', { displayName: 'Img', workDir });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const location = `workspace:${created.body.workspace.id}`;
  const query = `location=${encodeURIComponent(location)}`;
  const raw = async (route, token = TOKEN) => {
    const res = await fetch(base + route, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    let json = null;
    try { json = JSON.parse(bytes.toString('utf8')); } catch { /* binary */ }
    return { status: res.status, headers: res.headers, bytes, body: json };
  };

  assert.equal((await raw(`/api/files/image?${query}&path=big.png`, null)).status, 401);

  const ok = await raw(`/api/files/image?${query}&path=big.png`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(ok.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.ok(ok.bytes.equals(pngBytes), 'served bytes must equal the file byte for byte');

  for (const name of ['text.png', 'icon.svg']) {
    const refused = await raw(`/api/files/image?${query}&path=${name}`);
    assert.equal(refused.status, 415, name);
    assert.equal(refused.body.code, 'not_image', name);
  }

  const tooLarge = await raw(`/api/files/image?${query}&path=over.png`);
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.code, 'too_large');
  assert.ok(tooLarge.body.error.includes(String(limit + 1)) && tooLarge.body.error.includes(String(limit)));

  // identical refusals on both routes for the same out-of-bounds inputs
  for (const bad of ['../outside.png', '.mousecrew/secret.png', 'leak.png']) {
    const viaImage = await raw(`/api/files/image?${query}&path=${encodeURIComponent(bad)}`);
    const viaFile = await raw(`/api/files/file?${query}&path=${encodeURIComponent(bad)}`);
    assert.equal(viaImage.status, viaFile.status, `${bad}: status parity`);
    assert.equal(viaImage.body.code, viaFile.body.code, `${bad}: code parity`);
    assert.ok(!JSON.stringify(viaImage.body).includes(dir), `${bad}: no absolute paths in errors`);
  }

  // raw fs failures on the image route come back sanitized (the legacy file
  // route keeps its existing behavior per contract)
  const missing = await raw(`/api/files/image?${query}&path=missing.png`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'path_not_found');
  const lockedName = 'locked.png';
  fs.writeFileSync(path.join(workDir, lockedName), pngBytes);
  const locked = await perms.restrictingAsync(
    path.join(workDir, lockedName), 0o000, 0o600,
    () => raw(`/api/files/image?${query}&path=${lockedName}`),
  );
  assert.equal(locked.status, 403);
  assert.equal(locked.body.code, 'permission_denied');
  const realDir = fs.realpathSync(dir);
  for (const response of [missing, locked]) {
    assert.ok(!JSON.stringify(response.body).includes(dir), 'no tmpdir path leaked');
    assert.ok(!JSON.stringify(response.body).includes(realDir), 'no realpath tmpdir leaked');
  }
});