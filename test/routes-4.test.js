const { EventEmitter, REMOTE_GATE_CREW, assert, autoWashSettings, boot, capabilitiesFor, captureAgentEvents, flushEventLoop, fs, normalizeAgent, open, os, path, start, test } = require('./routes-helpers.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');


test('rotation rejects unknown, terminal, remote, and exec agents explicitly', async (t) => {
  const terminal = await boot(t);
  const unknown = await terminal.call('POST', '/api/agents/missing/session/rotate');
  assert.equal(unknown.status, 404);
  const unsupportedTerminal = await terminal.call('POST', '/api/agents/backend/session/rotate');
  assert.equal(unsupportedTerminal.status, 501);
  assert.equal(unsupportedTerminal.body.code, 'session_rotation_unsupported');

  const remote = await boot(t, REMOTE_GATE_CREW);
  const unsupportedRemote = await remote.call('POST', '/api/agents/auditor/session/rotate');
  assert.equal(unsupportedRemote.status, 501);
  assert.equal(unsupportedRemote.body.code, 'session_rotation_unsupported');

  const exec = await boot(t, [{
    id: 'exec', transport: 'local', runner: 'exec', workDir: '/tmp/mousecrew-route-exec',
    exec: { command: ['/bin/true'] },
  }].map(normalizeAgent));
  const unsupportedExec = await exec.call('POST', '/api/agents/exec/session/rotate');
  assert.equal(unsupportedExec.status, 501);
  assert.equal(unsupportedExec.body.code, 'session_rotation_unsupported');
});

test('the rotation route returns only whether wash work queued or started', async (t) => {
  const localCrew = [{
    id: 'backend', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-route-local', repos: ['server'],
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, localCrew);
  let calls = 0;
  ctx.manager.runtime = () => ({ rotate: () => { calls++; return { queued: true }; } });
  const result = await call('POST', '/api/agents/backend/session/rotate');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { queued: true });
  assert.equal(calls, 1);
  assert.ok(!('ok' in result.body), 'the request response must not claim verification success');

  ctx.manager.runtime = () => ({ rotate: () => ({ ok: false, reason: 'wash_locked' }) });
  const locked = await call('POST', '/api/agents/backend/session/rotate');
  assert.equal(locked.status, 409);
  assert.deepEqual(locked.body, {
    error: 'session wash is locked; open the App and click Retry wash', code: 'wash_locked',
  });
});

test('the rotation route accepts force through the SessionRotate emergency exit', async (t) => {
  const localCrew = [{
    id: 'backend', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-route-local', repos: ['server'],
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, localCrew);

  let forced = 0;
  let plain = 0;
  const openings = [];
  ctx.manager.sendBackgroundMessage = (id, message, options) => {
    openings.push({ id, options });
    return Promise.resolve({ text: 'ok' });
  };
  ctx.manager.runtime = () => ({
    rotate(opts) {
      if (opts && opts.force === true) { forced++; return { queued: false, rotating: true }; }
      plain++; return { queued: true };
    },
  });

  const result = await call('POST', '/api/agents/backend/session/rotate', { force: true });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { queued: false, rotating: true });
  assert.equal(forced, 1);
  assert.equal(plain, 0);

  for (const invalid of ['yes', false]) {
    const bad = await call('POST', '/api/agents/backend/session/rotate', { force: invalid });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'force must be true');
    assert.equal(forced, 1);
  }

  const normal = await call('POST', '/api/agents/backend/session/rotate');
  assert.equal(normal.status, 200);
  assert.deepEqual(normal.body, { queued: true });
  assert.equal(plain, 1);

  ctx.manager.runtime = () => ({
    rotate(opts) {
      assert.deepEqual(opts, { force: true });
      return { ok: false, reason: 'agent_busy' };
    },
  });
  const busy = await call('POST', '/api/agents/backend/session/rotate', { force: true });
  assert.equal(busy.status, 409);
  assert.deepEqual(busy.body, {
    error: 'agent is busy; stop the current turn and try again', code: 'agent_busy',
  });
  assert.equal(openings.length, 0, 'rotation never delivers an opening reminder');
});

test('a collected side rejects rotation before a runtime is created', async t => {
  const crew = [{
    id: 'side', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-route-side',
    side: { parent: 'main', branch: 'Branch', parentThread: 'Thread', collected: true },
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, crew);
  let runtimeCalls = 0;
  ctx.manager.runtime = () => { runtimeCalls += 1; return null; };
  const result = await call('POST', '/api/agents/side/session/rotate');
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, {
    error: 'side window is collected; open it and click Retry wash', code: 'side_collected',
  });
  assert.equal(runtimeCalls, 0);
});

test('session history lists newest first and switching enforces membership and idle state', async (t) => {
  const crew = [
    { id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-session-route' },
    {
      id: 'exec', transport: 'local', runner: 'exec', workDir: '/tmp/mousecrew-session-exec',
      exec: { command: 'unused', args: [] },
    },
  ].map(normalizeAgent);
  const { call, ctx } = await boot(t, crew);
  const runtime = ctx.manager.runtime('local');
  runtime.adoptSession('older', 'Older session', 'claude');
  runtime.adoptSession('newer', 'Newer session', 'claude');
  runtime._sessionLedger.sessions[0].lastActiveAt = '2026-01-01T00:00:00.000Z';
  runtime._sessionLedger.sessions[1].lastActiveAt = '2026-01-02T00:00:00.000Z';

  const listed = await call('GET', '/api/agents/local/sessions');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.current, null);
  assert.deepEqual(listed.body.sessions.map((entry) => entry.sessionId), ['newer', 'older']);
  assert.deepEqual(listed.body.sessions.map((entry) => entry.runner), ['claude', 'claude']);
  const newerLocal = listed.body.sessions.find((entry) => entry.sessionId === 'newer').localSessionId;

  assert.equal((await call('POST', '/api/agents/local/session/switch', { localSessionId: 'missing' })).status, 404);
  runtime.state = 'starting';
  assert.equal((await call('POST', '/api/agents/local/session/switch', { localSessionId: newerLocal })).status, 409);
  runtime.state = 'stopped';
  const switched = await call('POST', '/api/agents/local/session/switch', { localSessionId: newerLocal });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.sessionId, 'newer');
  assert.equal(switched.body.localSessionId, newerLocal);
  assert.equal((await call('GET', '/api/agents/local/sessions')).body.current, 'newer');

  const unsupported = await call('POST', '/api/agents/exec/session/switch', { localSessionId: 'anything' });
  assert.equal(unsupported.status, 409);
  assert.equal(unsupported.body.error, 'session rotation is not supported for exec agents');
  assert.equal(unsupported.body.code, 'session_rotation_unsupported');
});

test('exec answers the command, shell, and session doors from the table, not from its name', async (t) => {
  const crew = [{
    id: 'exec', transport: 'local', runner: 'exec', workDir: '/tmp/mousecrew-route-exec-table',
    exec: { command: 'unused', args: [] },
  }, {
    id: 'ghost', transport: 'remote', runner: 'ghost', repos: ['server'],
  }].map(normalizeAgent);
  const { call } = await boot(t, crew);

  const commands = await call('GET', '/api/agent/exec/commands');
  assert.equal(commands.status, 409);
  assert.deepEqual(commands.body, { error: 'commands require a local Claude or Pi window' });
  const command = await call('POST', '/api/agent/exec/command', { command: '/usage' });
  assert.equal(command.status, 409);
  assert.deepEqual(command.body, { error: 'commands require a local Claude or Pi window' });

  const shell = await call('POST', '/api/agent/exec/shell', { command: 'printf x' });
  assert.equal(shell.status, 409);
  assert.deepEqual(shell.body, { error: 'shell commands require a local Claude or Pi window' });

  const switched = await call('POST', '/api/agents/exec/session/switch', { localSessionId: 'anything' });
  assert.equal(switched.status, 409);
  assert.deepEqual(switched.body, {
    error: 'session rotation is not supported for exec agents',
    code: 'session_rotation_unsupported',
  });

  const rotated = await call('POST', '/api/agents/exec/session/rotate');
  assert.equal(rotated.status, 501);
  assert.deepEqual(rotated.body, {
    error: 'session rotation is not supported for exec agents',
    code: 'session_rotation_unsupported',
  });

  const adopted = await call('POST', '/api/agents/exec/session/adopt', {
    sessionId: 'imported-session', runner: 'exec',
  });
  assert.equal(adopted.status, 400);
  assert.deepEqual(adopted.body, { error: 'runner must be "pi" or "claude"' });

  // C-008: a remote row may carry a runner name the table does not know — config only
  // checks the runner on local rows. Talking to it without attachments fails later on
  // its own (a remote window has no local runtime), so what has to stay true is that
  // asking for capabilities does not run first and answer "Unknown runner".
  const ghost = await call('POST', '/api/agent/ghost/chat', { message: 'hello' });
  assert.equal(ghost.status, 500);
  assert.match(ghost.body.error, /^direct-message persistence failed: /);
  assert.doesNotMatch(ghost.body.error, /Unknown runner/);
});

test('seat configuration returns normalized import inputs without Pi launch details', async (t) => {
  const previousHome = process.env.CLAUDE_CONFIG_DIR;
  const inheritedHome = path.join(os.tmpdir(), 'mousecrew-inherited-claude');
  process.env.CLAUDE_CONFIG_DIR = inheritedHome;
  const raw = [
    {
      id: 'claude-seat', displayName: 'Claude seat', transport: 'local', runner: 'claude',
      workDir: path.join(os.tmpdir(), 'mousecrew-seat-claude'), contextLimit: 123_456,
    },
    {
      id: 'explicit-claude-seat', displayName: 'Dedicated seat', transport: 'local', runner: 'claude',
      workDir: path.join(os.tmpdir(), 'mousecrew-seat-explicit-claude'),
      claudeHome: path.join(os.tmpdir(), 'mousecrew-explicit-claude-home'),
    },
    {
      id: 'pi-seat', displayName: 'Pi seat', transport: 'local', runner: 'pi',
      workDir: path.join(os.tmpdir(), 'mousecrew-seat-pi'), contextLimit: 1_000_000,
      pi: {
        provider: 'provider-a', model: 'model-a', sessionDir: path.join(os.tmpdir(), 'pi-sessions'),
        extensions: [], args: [], command: ['custom-pi'], env: { PRIVATE_SETTING: 'hidden' },
      },
    },
  ];
  const crew = raw.map(normalizeAgent);
  if (previousHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousHome;
  const { call } = await boot(t, crew, {}, raw);

  assert.deepEqual((await call('GET', '/api/agents/claude-seat/seat')).body, {
    id: 'claude-seat', displayName: 'Claude seat', runner: 'claude',
    ...autoWashSettings({ runner: 'claude' }),
    permissions: 'ask', localMcp: true, kimiCu: true, compactKind: 'work', lifetick: false, idleShutdown: true,
    autoCompact: false, autoCompactAvailable: false,
    wakeMessage: null, wakeItems: [], workspace: null, model: null, effort: null, extraArgs: [],
    workDir: path.join(os.tmpdir(), 'mousecrew-seat-claude'), workDirOverride: path.join(os.tmpdir(), 'mousecrew-seat-claude'),
    contextLimit: 123_456, contextWindow: 123_456, claudeHome: inheritedHome, claudeHomeExplicit: false,
    capabilities: capabilitiesFor('claude'), modelProvider: 'claude',
  });
  assert.deepEqual((await call('GET', '/api/agents/explicit-claude-seat/seat')).body, {
    id: 'explicit-claude-seat', displayName: 'Dedicated seat', runner: 'claude',
    ...autoWashSettings({ runner: 'claude' }),
    permissions: 'ask', localMcp: true, kimiCu: true, compactKind: 'work', lifetick: false, idleShutdown: true,
    autoCompact: false, autoCompactAvailable: false,
    wakeMessage: null, wakeItems: [], workspace: null, model: null, effort: null, extraArgs: [],
    workDir: path.join(os.tmpdir(), 'mousecrew-seat-explicit-claude'), workDirOverride: path.join(os.tmpdir(), 'mousecrew-seat-explicit-claude'),
    contextLimit: 200_000,
    contextWindow: 200_000,
    claudeHome: path.join(os.tmpdir(), 'mousecrew-explicit-claude-home'),
    claudeHomeExplicit: true,
    capabilities: capabilitiesFor('claude'), modelProvider: 'claude',
  });
  const pi = await call('GET', '/api/agents/pi-seat/seat');
  assert.deepEqual(pi.body, {
    id: 'pi-seat', displayName: 'Pi seat', runner: 'pi',
    ...autoWashSettings({ runner: 'pi', pi: { provider: 'provider-a' } }),
    permissions: 'ask', localMcp: true, kimiCu: true, compactKind: 'work', lifetick: false, idleShutdown: true,
    autoCompact: false, autoCompactAvailable: false,
    wakeMessage: null, wakeItems: [], workspace: null, model: null, effort: null, extraArgs: [],
    workDir: path.join(os.tmpdir(), 'mousecrew-seat-pi'), workDirOverride: path.join(os.tmpdir(), 'mousecrew-seat-pi'), contextLimit: 1_000_000,
    contextWindow: null,
    pi: {
      sessionDir: path.join(os.tmpdir(), 'pi-sessions'),
      provider: 'provider-a', model: 'model-a',
    },
    capabilities: capabilitiesFor('pi'), modelProvider: 'provider-a',
  });
  assert.equal(Object.hasOwn(pi.body.pi, 'command'), false);
  assert.equal(Object.hasOwn(pi.body.pi, 'env'), false);
  assert.equal(typeof (await call('GET', '/api/integrations/kimi-cu')).body.installed, 'boolean');
  assert.equal((await call('GET', '/api/agents/missing/seat')).status, 404);
});

test('window settings validate, persist, and broadcast process changes', async (t) => {
  const roster = [{
    id: 'settings', displayName: 'Settings', transport: 'local', runner: 'claude',
    workDir: '/tmp/mousecrew-settings', permissions: 'ask',
  }];
  const { call, ctx, base, agentsFile } = await boot(t, roster.map(normalizeAgent), {}, roster);
  const events = await captureAgentEvents(base, 'settings', 1, async () => {
    const changed = await call('PATCH', '/api/agents/settings/settings', {
      permissions: 'never', localMcp: false, kimiCu: false,
    });
    assert.deepEqual(changed, {
      status: 200,
      body: { permissions: 'never', localMcp: false, kimiCu: false, restart: { queued: false } },
    });
  });
  assert.deepEqual(events, [{
    type: 'settings', permissions: 'never', localMcp: false, kimiCu: false, ts: events[0].ts,
  }]);
  assert.equal(ctx.manager.get('settings').permissions, 'never');
  assert.equal(ctx.manager.get('settings').localMcp, false);
  assert.equal(ctx.manager.get('settings').kimiCu, false);
  assert.equal(ctx.manager.status().settings.state, 'unspawned');
  const persisted = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0];
  assert.deepEqual({
    permissions: persisted.permissions, localMcp: persisted.localMcp, kimiCu: persisted.kimiCu,
  }, { permissions: 'never', localMcp: false, kimiCu: false });
  const seat = (await call('GET', '/api/agents/settings/seat')).body;
  assert.deepEqual({
    permissions: seat.permissions, localMcp: seat.localMcp, kimiCu: seat.kimiCu,
  }, { permissions: 'never', localMcp: false, kimiCu: false });

  for (const body of [
    { permissions: 'sometimes' },
    { localMcp: 'yes' },
    { kimiCu: null },
    { compactKind: 'other' },
    { lifetick: 'yes' },
    { wakeMessage: 42 },
    { wakeMessage: 'x'.repeat(2001) },
    { unknown: true },
    {},
  ]) {
    const rejected = await call('PATCH', '/api/agents/settings/settings', body);
    assert.equal(rejected.status, 400);
  }
  assert.equal((await call('PATCH', '/api/agents/missing/settings', { permissions: 'ask' })).status, 404);
});

test('switching a window to never while its asking process is leaving still saves, reads back, and queues the restart', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-settings-leaving-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const roster = [{
    id: 'leaving', displayName: 'Leaving', transport: 'local', runner: 'claude', workDir, permissions: 'ask',
  }];
  const { call, ctx, agentsFile } = await boot(t, roster.map(normalizeAgent), {}, roster);
  let proc;
  ctx.manager.deps.spawn = () => (proc = createFakeProcess());
  const rt = ctx.manager.runtime('leaving');
  rt.send('use tools').catch(() => {});
  await flushEventLoop();
  for (const requestId of ['leaving-1', 'leaving-2']) {
    proc.say({
      type: 'control_request', request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run shell command', input: { command: 'touch proof' } },
    });
  }
  assert.equal(rt.pendingApprovals.size, 2);
  // Node destroys a child's stdin on exit before 'close' arrives, so the process is still current.
  proc.stdin.writable = false;

  const changed = await call('PATCH', '/api/agents/leaving/settings', { permissions: 'never' });
  assert.deepEqual(changed, { status: 200, body: { permissions: 'never', restart: { queued: true } } });
  assert.equal(ctx.manager.get('leaving').permissions, 'never');
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].permissions, 'never');
  assert.equal((await call('GET', '/api/agents/leaving/seat')).body.permissions, 'never');
  assert.equal(rt._pendingConfigRestart, true);
  assert.equal(rt.pendingApprovals.size, 2, 'cards the leaving process was never answered wait for its exit');

  proc.emit('close', 1);
  await flushEventLoop();
  assert.equal(rt.pendingApprovals.size, 0);
});

test('new Claude and Pi windows persist wake settings and reject unsupported or invalid manifests', async (t) => {
  const wakeItems = [
    { name: 'identity', mode: 'file', path: '/tmp/identity.md', maxBytes: 9000 },
  ];
  const workspaces = ['claude-desk', 'pi-desk', 'exec-desk', 'bad-desk'].map(id => ({
    id, displayName: id, workDir: `/tmp/${id}`,
  }));
  const { call, ctx, dir, agentsFile } = await boot(t, [], {}, { workspaces, agents: [] });
  const claudeHome = path.join(dir, 'claude-accounts', 'live');
  fs.mkdirSync(claudeHome, { recursive: true });

  const claude = await call('POST', '/api/workspaces/claude-desk/windows', {
    displayName: 'Claude wake', runner: 'claude', claudeHome, wakeItems,
  });
  assert.equal(claude.status, 201, JSON.stringify(claude.body));
  assert.deepEqual(ctx.manager.get(claude.body.id).wakeItems, wakeItems);

  const pi = await call('POST', '/api/workspaces/pi-desk/windows', {
    displayName: 'Pi wake', runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a' }, wakeItems,
  });
  assert.equal(pi.status, 201, JSON.stringify(pi.body));
  assert.deepEqual(ctx.manager.get(pi.body.id).wakeItems, wakeItems);

  const stored = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents;
  assert.deepEqual(stored.find(agent => agent.id === claude.body.id).wakeItems, wakeItems);
  assert.deepEqual(stored.find(agent => agent.id === pi.body.id).wakeItems, wakeItems);

  const unsupported = await call('POST', '/api/workspaces/exec-desk/windows', {
    displayName: 'Exec wake', runner: 'exec', exec: { command: 'cat' }, wakeItems,
  });
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.body.error, /only supported by Claude and Pi windows/);

  const invalid = await call('POST', '/api/workspaces/bad-desk/windows', {
    displayName: 'Bad wake', runner: 'claude', claudeHome,
    wakeItems: [{ name: 'broken', mode: 'command', command: 'echo nope', timeoutMs: 10, maxBytes: 10 }],
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /wakeItems\[0\]\.command/);
});

test('Pi and Claude wake settings persist, clear, reject invalid or unsupported manifests, and survive mouse replacement', async (t) => {
  const wakeItems = [
    { name: 'identity', mode: 'file', path: '/tmp/identity.md', maxBytes: 1000 },
    {
      name: 'memory', mode: 'command', command: ['/tmp/wake-memory'],
      timeoutMs: 3000, maxBytes: 60000,
    },
  ];
  const roster = [
    {
      id: 'pi-wake', transport: 'local', runner: 'pi', workDir: '/tmp/pi-wake',
      pi: { provider: 'provider-a', model: 'model-a', extensions: [], args: [] },
    },
    { id: 'claude-wake', transport: 'local', runner: 'claude', workDir: '/tmp/claude-wake' },
    {
      id: 'exec-wake', transport: 'local', runner: 'exec', workDir: '/tmp/exec-wake',
      exec: { command: 'cat' },
    },
  ];
  const { call, ctx, agentsFile } = await boot(t, roster.map(normalizeAgent), {}, roster);

  const changed = await call('PATCH', '/api/agents/pi-wake/settings', { wakeItems });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual(ctx.manager.get('pi-wake').wakeItems, wakeItems);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(agent => agent.id === 'pi-wake').wakeItems,
    wakeItems,
  );
  assert.deepEqual((await call('GET', '/api/agents/pi-wake/seat')).body.wakeItems, wakeItems);

  const invalid = await call('PATCH', '/api/agents/pi-wake/settings', {
    wakeItems: [{ name: 'broken', mode: 'command', command: 'echo nope', timeoutMs: 10, maxBytes: 10 }],
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /wakeItems\[0\]\.command/);
  assert.deepEqual(ctx.manager.get('pi-wake').wakeItems, wakeItems);

  const claude = await call('PATCH', '/api/agents/claude-wake/settings', { wakeItems });
  assert.equal(claude.status, 200, JSON.stringify(claude.body));
  assert.deepEqual(ctx.manager.get('claude-wake').wakeItems, wakeItems);
  assert.deepEqual((await call('GET', '/api/agents/claude-wake/seat')).body.wakeItems, wakeItems);

  const unsupported = await call('PATCH', '/api/agents/exec-wake/settings', { wakeItems });
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.body.error, /only supported by Claude and Pi windows/);

  const replaced = await call('PUT', '/api/agents/pi-wake/mouse', {
    runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' },
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.deepEqual(ctx.manager.get('pi-wake').wakeItems, wakeItems);

  const cleared = await call('PATCH', '/api/agents/pi-wake/settings', { wakeItems: [] });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(ctx.manager.get('pi-wake').wakeItems, []);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(agent => agent.id === 'pi-wake').wakeItems,
    [],
  );
  assert.equal((await call('PATCH', '/api/agents/claude-wake/settings', { wakeItems: [] })).status, 200);
  assert.deepEqual(ctx.manager.get('claude-wake').wakeItems, []);
});

test('the auto-compact switch is per window, defaults off, and follows the window model', async (t) => {
  const window = (id, provider, model, extra = {}) => ({
    id, displayName: id, transport: 'local', runner: 'pi', workspace: 'desk',
    pi: { provider, model, extensions: [], args: [] }, ...extra,
  });
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir: '/tmp/mousecrew-auto-compact' }];
  const rawRoster = {
    workspaces,
    agents: [
      window('kimi-one', 'kimi-coding', 'kimi-for-coding'),
      window('kimi-two', 'kimi-coding', 'k3'),
      window('kimi-existing', 'kimi-coding', 'k3', { autoCompact: true }),
      window('deepseek', 'deepseek', 'deepseek-flash'),
      window('unknown', 'deepseek', 'missing'),
      window('kimi-256k', 'kimi-coding', 'k3-256k'),
      window('kimi-fast', 'kimi-coding', 'kimi-for-coding-highspeed'),
      window('codex', 'openai-codex', 'gpt-5.5'),
      { id: 'claude', displayName: 'claude', transport: 'local', runner: 'claude', workspace: 'desk' },
    ],
  };
  const crew = rawRoster.agents.map(agent => normalizeAgent(agent, workspaces));
  const lookups = [];
  const pi = { modelContextWindow: async (provider, model) => {
    lookups.push([provider, model]);
    return {
      'deepseek/deepseek-flash': 1_000_000,
      'kimi-coding/kimi-for-coding': 1_048_576, 'kimi-coding/k3': 1_048_576,
      'kimi-coding/k3-256k': 262_144, 'kimi-coding/kimi-for-coding-highspeed': 262_144,
      'openai-codex/gpt-5.5': 272_000,
    }[`${provider}/${model}`] ?? null;
  } };
  const { call, ctx, base, agentsFile } = await boot(t, crew, {}, rawRoster, { pi });
  const original = fs.readFileSync(agentsFile, 'utf8');
  const seat = async id => {
    const { body } = await call('GET', `/api/agents/${id}/seat`);
    return [body.autoCompact, body.autoCompactAvailable];
  };
  const stored = id => JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(agent => agent.id === id);

  assert.deepEqual(await seat('kimi-one'), [false, true]);
  assert.deepEqual(await seat('kimi-two'), [false, true]);
  assert.deepEqual(await seat('kimi-existing'), [true, true]);
  assert.deepEqual(await seat('deepseek'), [false, true]);
  for (const id of ['kimi-256k', 'kimi-fast', 'codex', 'claude', 'unknown']) assert.deepEqual(await seat(id), [false, false]);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), original, 'reading native capacity never migrates stored settings');
  assert.ok(lookups.some(([provider, model]) => provider === 'deepseek' && model === 'deepseek-flash'));
  assert.equal((await call('PATCH', '/api/agents/deepseek/settings', { autoCompact: true })).status, 200);
  assert.deepEqual(await seat('deepseek'), [true, true]);
  assert.equal(stored('deepseek').autoCompact, true);
  const autoWash = { enabled: true, by: 'tokens', limit: 200000 };
  assert.equal((await call('PATCH', '/api/agents/deepseek/settings', { autoWash })).status, 200);
  const deepseekSeat = (await call('GET', '/api/agents/deepseek/seat')).body;
  assert.deepEqual(deepseekSeat.washRule.modes, ['tokens', 'compactions']);
  assert.equal(deepseekSeat.autoWashActive, true);
  assert.deepEqual(deepseekSeat.autoWash, autoWash);
  assert.deepEqual(stored('deepseek').autoWash, autoWash);

  const runtime = ctx.manager.runtime('kimi-one');
  const restarts = [];
  runtime.updateConfig = (cfg) => { restarts.push(cfg.autoCompact); return { queued: true }; };
  const events = await captureAgentEvents(base, 'kimi-one', 1, async () => {
    assert.deepEqual(await call('PATCH', '/api/agents/kimi-one/settings', { autoCompact: true }), {
      status: 200, body: { autoCompact: true, restart: { queued: true } },
    });
  });
  assert.deepEqual(events, [{ type: 'settings', autoCompact: true, ts: events[0].ts }]);
  assert.deepEqual(restarts, [true]);
  assert.equal(stored('kimi-one').autoCompact, true);
  assert.deepEqual(await seat('kimi-one'), [true, true]);
  assert.equal(stored('kimi-two').autoCompact, undefined);
  assert.equal(ctx.manager.get('kimi-two').autoCompact, false);
  assert.deepEqual(await seat('kimi-two'), [false, true]);

  const before = fs.readFileSync(agentsFile, 'utf8');
  for (const id of ['kimi-256k', 'kimi-fast', 'codex', 'claude', 'unknown']) {
    for (const autoCompact of [true, false]) {
      assert.deepEqual(await call('PATCH', `/api/agents/${id}/settings`, { autoCompact, permissions: 'never' }), {
        status: 400,
        body: { error: '只有真实上下文窗口达到 1M 的 Pi 型号可以设置自动压缩。', code: 'auto_compact_unavailable' },
      });
    }
    assert.equal(ctx.manager.get(id).permissions, 'ask');
  }
  for (const autoCompact of ['yes', 1, null]) {
    assert.equal((await call('PATCH', '/api/agents/kimi-two/settings', { autoCompact })).status, 400);
  }
  assert.equal((await call('PATCH', '/api/agents/kimi-two/settings', { autoCompact: true, model: 'k3-256k' })).status, 400);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), before);

  // Moving to a model the switch does not apply to keeps the stored value without an error.
  assert.equal((await call('PATCH', '/api/agents/kimi-one/settings', { model: 'k3-256k' })).status, 200);
  assert.deepEqual(await seat('kimi-one'), [true, false]);
  assert.equal(stored('kimi-one').autoCompact, true);
  assert.equal((await call('PATCH', '/api/agents/kimi-one/settings', { autoCompact: false })).status, 400);
  assert.equal((await call('PATCH', '/api/agents/kimi-one/settings', { model: 'k3' })).status, 200);
  assert.deepEqual(await seat('kimi-one'), [true, true]);
  assert.deepEqual(await call('PATCH', '/api/agents/kimi-256k/settings', { model: 'k3', autoCompact: true }), {
    status: 200, body: { model: 'k3', autoCompact: true,
      autoWash: { enabled: false, by: 'tokens', limit: 200000 }, autoWashActive: false,
      washRule: { modes: ['tokens', 'compactions'], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false },
      restart: { queued: false } },
  });
  assert.deepEqual(await seat('kimi-256k'), [true, true]);
  assert.equal((await call('PATCH', '/api/agents/kimi-one/settings', { autoCompact: false })).status, 200);
  assert.deepEqual(await seat('kimi-one'), [false, true]);
  assert.deepEqual(restarts, [true, true, true, false]);
});

test('an auto-compact edit waits for model metadata and refuses a window changed during that read', async (t) => {
  const raw = { id: 'probe', transport: 'local', runner: 'pi', workDir: '/tmp/mousecrew-auto-compact',
    pi: { provider: 'deepseek', model: 'deepseek-flash', extensions: [], args: [] } };
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const pi = { modelContextWindow: () => {
    entered();
    return new Promise(resolve => { release = resolve; });
  } };
  const { call, ctx, agentsFile } = await boot(t, [normalizeAgent(raw)], {}, [raw], { pi });
  let finished = false;
  const patch = call('PATCH', '/api/agents/probe/settings', { autoCompact: true })
    .then(result => { finished = true; return result; });
  assert.equal(await Promise.race([waiting.then(() => 'lookup'), patch.then(() => 'response')]), 'lookup');
  assert.equal(finished, false);
  assert.equal(ctx.manager.get('probe').autoCompact, false);
  assert.equal((await call('PATCH', '/api/agents/probe/settings', { model: 'smaller-model' })).status, 200);
  release(1_000_000);
  assert.equal((await patch).status, 409);
  assert.equal(ctx.manager.get('probe').autoCompact, false);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].pi.model, 'smaller-model');
});

test('window lifestyle settings persist in the roster without restarting the mouse', async (t) => {
  const workspaces = [
    { id: 'companion', displayName: 'Companion', workDir: '/tmp/mousecrew-companion-settings' },
    { id: 'backend', displayName: 'Backend', workDir: '/tmp/mousecrew-work-settings' },
  ];
  const rawRoster = {
    workspaces,
    agents: [
      { id: 'companion-window', displayName: 'Companion', workspace: 'companion', compactKind: 'companion',
        transport: 'local', runner: 'claude' },
      { id: 'work-window', displayName: 'Work', workspace: 'backend', transport: 'local', runner: 'claude' },
    ],
  };
  const crew = rawRoster.agents.map(agent => normalizeAgent(agent, workspaces));
  const { call, ctx, base, agentsFile } = await boot(t, crew, {}, rawRoster);
  const companionBefore = (await call('GET', '/api/agents/companion-window/seat')).body;
  const workBefore = (await call('GET', '/api/agents/work-window/seat')).body;
  assert.deepEqual(
    [companionBefore.compactKind, companionBefore.lifetick, companionBefore.wakeMessage, companionBefore.idleShutdown],
    ['companion', false, null, true],
  );
  assert.deepEqual(
    [workBefore.compactKind, workBefore.lifetick, workBefore.wakeMessage, workBefore.idleShutdown],
    ['work', false, null, true],
  );

  const runtime = ctx.manager.runtime('companion-window');
  let restarts = 0;
  let idleTimerRefreshes = 0;
  runtime.updateConfig = () => { restarts += 1; return { queued: true }; };
  runtime.keepAlive = () => { idleTimerRefreshes += 1; };
  const events = await captureAgentEvents(base, 'companion-window', 1, async () => {
    const response = await call('PATCH', '/api/agents/companion-window/settings', {
      compactKind: 'work-companion', lifetick: true, wakeMessage: 'rise and shine', idleShutdown: false,
    });
    assert.deepEqual(response, {
      status: 200,
      body: {
        compactKind: 'work-companion', lifetick: true, wakeMessage: 'rise and shine', idleShutdown: false,
        restart: { queued: false },
      },
    });
  });
  assert.deepEqual(events, [{
    type: 'settings', compactKind: 'work-companion', lifetick: true, wakeMessage: 'rise and shine', idleShutdown: false,
    ts: events[0].ts,
  }]);
  assert.equal(restarts, 0);
  assert.equal(idleTimerRefreshes, 1);
  const persisted = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents
    .find(agent => agent.id === 'companion-window');
  assert.deepEqual(
    [persisted.compactKind, persisted.lifetick, persisted.wakeMessage, persisted.idleShutdown],
    ['work-companion', true, 'rise and shine', false],
  );
  const seat = (await call('GET', '/api/agents/companion-window/seat')).body;
  assert.deepEqual(
    [seat.compactKind, seat.lifetick, seat.wakeMessage, seat.idleShutdown],
    ['work-companion', true, 'rise and shine', false],
  );
  for (const idleShutdown of ['yes', 1, null]) {
    const invalid = await call('PATCH', '/api/agents/companion-window/settings', { idleShutdown });
    assert.equal(invalid.status, 400);
    assert.match(invalid.body.error, /idleShutdown/);
  }
});

test('background messages hide their prompts, show every turn, and publish only a shown reply', async (t) => {
  const crew = [
    { id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/background-local' },
    { id: 'remote', transport: 'remote' },
  ].map(normalizeAgent);
  const telegram = new EventEmitter();
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  const { call, ctx, base } = await boot(t, crew, {}, crew, { telegram });
  const runtime = ctx.manager.runtime('local');
  const session = runtime.ensureLocalSession();
  const successfulSend = async (message, options) => {
    const text = options.showReply ? 'visible reply' : 'hidden reply';
    ctx.manager.emit('delta', {
      agent: 'local', text: `${text} chunk`, background: true, showReply: options.showReply,
    });
    ctx.manager.emit('tool', {
      agent: 'local', phase: 'start', id: 'tool-1', name: 'read', input: '{}',
      background: true, showReply: options.showReply,
    });
    ctx.manager.emit('done', {
      agent: 'local', text, localSessionId: session,
      background: true, showReply: options.showReply,
    });
    return { text, localSessionId: session };
  };
  runtime.send = successfulSend;

  assert.throws(
    () => ctx.manager.sendBackgroundMessage('missing', 'private prompt', { showReply: false }),
    /unknown agent/,
  );
  assert.throws(
    () => ctx.manager.sendBackgroundMessage('remote', 'private prompt', { showReply: false }),
    /not a local window/,
  );
  assert.throws(
    () => ctx.manager.sendBackgroundMessage('local', 'private prompt', {}),
    /showReply must be a boolean/,
  );
  runtime.send = async () => { throw new Error('mouse failed'); };
  await assert.rejects(
    ctx.manager.sendBackgroundMessage('local', 'private prompt', { showReply: false }),
    /mouse failed/,
  );
  runtime.send = successfulSend;

  let hidden;
  let visible;
  const events = await captureAgentEvents(base, 'local', 6, async () => {
    hidden = await ctx.manager.sendBackgroundMessage(
      'local', 'hidden private prompt', { showReply: false },
    );
    visible = await ctx.manager.sendBackgroundMessage(
      'local', 'visible private prompt', { showReply: true },
    );
  });
  assert.equal(hidden.text, 'hidden reply');
  assert.equal(visible.text, 'visible reply');
  assert.deepEqual(events, [
    { type: 'chunk', text: 'hidden reply chunk', ts: events[0].ts },
    { type: 'tool', phase: 'start', id: 'tool-1', name: 'read', input: '{}', ts: events[1].ts },
    { type: 'reply', text: 'hidden reply', ts: events[2].ts },
    { type: 'chunk', text: 'visible reply chunk', ts: events[3].ts },
    { type: 'tool', phase: 'start', id: 'tool-1', name: 'read', input: '{}', ts: events[4].ts },
    { type: 'reply', text: 'visible reply', ts: events[5].ts },
  ]);
  const history = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(session)}`,
  )).body.messages;
  assert.deepEqual(history.map(({ role, content }) => ({ role, content })), [
    { role: 'assistant', content: 'hidden reply' },
    { role: 'assistant', content: 'visible reply' },
  ]);
  assert.deepEqual(sent, [{ id: 'local', text: 'visible reply' }]);
});

test('a silent turn that left the conversation drawing closes it, and a partial one still reads incomplete', async (t) => {
  const crew = [{ id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/silent-turn-local' }]
    .map(normalizeAgent);
  const telegram = new EventEmitter();
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  const { call, ctx, base } = await boot(t, crew, {}, crew, { telegram });
  const runtime = ctx.manager.runtime('local');
  const session = runtime.ensureLocalSession();
  const turn = (id) => ({
    version: 1,
    id,
    startedAt: '2026-11-10T03:36:15.000Z',
    durationMs: 39_000,
    incomplete: false,
    items: [{ type: 'tool', id: `${id}-tool`, name: 'read', status: 'done', startedAt: '2026-11-10T03:36:20.000Z' }],
  });
  const events = await captureAgentEvents(base, 'local', 3, async () => {
    ctx.manager.emit('done', {
      agent: 'local', text: '', localSessionId: session, background: true, showReply: true,
      caller: 'lifetick', turn: turn('turn-quiet'),
    });
    ctx.manager.emit('done', {
      agent: 'local', text: '', localSessionId: session, background: true, showReply: true,
      caller: 'lifetick', partial: true, turn: turn('turn-partial'),
    });
    ctx.manager.emit('done', {
      agent: 'local', text: 'visible reply', localSessionId: session, background: true, showReply: true,
      caller: 'lifetick', turn: turn('turn-spoke'),
    });
  });
  assert.deepEqual(events.map(({ type, text, incomplete }) => ({ type, text, incomplete })), [
    { type: 'reply', text: '', incomplete: undefined },
    { type: 'reply', text: '', incomplete: true },
    { type: 'reply', text: 'visible reply', incomplete: undefined },
  ]);
  assert.equal(events[0].turn.id, 'turn-quiet');
  assert.equal(events[0].turn.items[0].name, 'read');
  const history = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(session)}`,
  )).body.messages;
  assert.deepEqual(history.map(({ role, content }) => ({ role, content })), [
    { role: 'assistant', content: 'visible reply' },
  ]);
  assert.deepEqual(sent, [{ id: 'local', text: 'visible reply' }]);
});