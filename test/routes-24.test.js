const { CREW, assert, boot, captureAgentEvents, execFileSync, fs, git, http, normalizeAgent, os, path, test, validateAgents } = require('./routes-helpers.cjs');


test('with a home bridge the asks endpoints forward to home-data, never the local table', async (t) => {
  const roster = [
    { id: 'win-a', displayName: '甲', workspace: 'ws1', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w1', homeIdentity: { id: 'mouse-a', aliases: [] } },
  ].map(normalizeAgent);
  const workspaces = [{ id: 'ws1', displayName: 'W1', workDir: '/tmp/w1' }];
  const { ctx, call } = await boot(t, roster,
    { workspaces, homeBridge: { privateUrl: 'http://127.0.0.1:1' } },
    { workspaces, agents: roster });
  const scoped = ctx.scopedTokens.create('win-a');
  // The local asks router is not mounted at all; the request reaches home-data,
  // which has no asks route of its own and forwards upstream → 404 shape, and
  // crucially the local table sees nothing.
  const r = await call('POST', '/api/threads/' + encodeURIComponent('线甲') + '/asks',
    { who: 'win-a', text: 'x' }, { token: scoped });
  assert.notEqual(r.status, 201, 'must not create a local ask');
  const table = ctx.store.db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='thread_asks'",
  ).get();
  assert.equal(table, undefined, 'the local asks table must not even exist when bridged');
});

test('folder-scan route answers validation errors and scans a chosen folder', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'one', 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  const { call } = await boot(t);

  for (const [route, status, code] of [
    ['/api/projects/folder-scan', 400, 'invalid_root'],
    [`/api/projects/folder-scan?root=${encodeURIComponent('relative')}`, 400, 'invalid_root'],
    [`/api/projects/folder-scan?root=${encodeURIComponent(path.join(root, 'missing'))}`, 404, 'root_not_found'],
  ]) {
    const response = await call('GET', route);
    assert.equal(response.status, status, route);
    assert.equal(response.body.error, code, route);
    assert.equal(response.body.detail, undefined, 'error must not carry system detail');
    assert.equal(JSON.stringify(response.body).includes(root), false, 'error must not leak the path');
  }

  const file = path.join(root, 'plain.txt');
  fs.writeFileSync(file, 'x');
  const notDir = await call('GET', `/api/projects/folder-scan?root=${encodeURIComponent(file)}`);
  assert.equal(notDir.status, 400);
  assert.equal(notDir.body.error, 'root_not_directory');

  const response = await call('GET', `/api/projects/folder-scan?root=${encodeURIComponent(root)}`);
  assert.equal(response.status, 200);
  assert.equal(response.body.root, root);
  assert.equal(response.body.rootIsRepo, false);
  assert.deepEqual(response.body.candidates.map(candidate => candidate.repo), [fs.realpathSync(repo)]);
  assert.equal(response.body.attachedCount, 0);
  assert.equal(response.body.unreadableCount, 0);
  assert.equal(response.body.truncated, false);
});

test('folder-scan route refuses window tokens and never reaches the handler', async (t) => {
  let hits = 0;
  const { call, ctx } = await boot(t, CREW, {}, CREW, {
    projectCandidates: {
      async discover() { return { consent: 'no', candidates: [], skipped: [] }; },
      async scan() { hits += 1; return {}; },
    },
  });
  const windowToken = ctx.scopedTokens.create(CREW[0].id);
  const response = await call('GET', '/api/projects/folder-scan?root=/tmp', undefined, { token: windowToken });
  assert.equal(response.status, 403);
  assert.equal(hits, 0, 'window token must not reach folder-scan');
});

test('the agent event stream forwards the window speed event with its contract shape', async (t) => {
  const { ctx, base } = await boot(t);
  const events = await captureAgentEvents(base, 'backend', 1, () => {
    ctx.manager.emit('speed', { agent: 'backend', tokensPerSecond: 37.4, steps: 20 });
  });
  assert.deepEqual(events, [{ type: 'speed', tokensPerSecond: 37.4, steps: 20, ts: events[0].ts }]);
});
test('non-local windows answer their seats and status without asking the runner table', async (t) => {
  const rows = [
    { id: 'remote-ghost', transport: 'remote', runner: 'ghost' },
    { id: 'terminal-ghost', transport: 'terminal', runner: 'ghost', terminal: { adapter: 'none' } },
    { id: 'remote-claude', transport: 'remote', runner: 'claude' },
    { id: 'remote-pi', transport: 'remote', runner: 'pi', pi: { provider: 'kimi', model: 'k1' } },
    { id: 'remote-pi-bare', transport: 'remote', runner: 'pi' },
    {
      id: 'ghost-side', transport: 'remote', runner: 'ghost',
      side: { parent: 'remote-claude', branch: 'b1', parentThread: 'line one', collected: false },
    },
  ];
  const workspaces = [{ id: 'w1', workDir: '/tmp/mousecrew-nonlocal-seat' }];
  for (const row of rows) row.workspace = 'w1';
  const { call } = await boot(t, rows.map(row => normalizeAgent(row, workspaces)), {}, { agents: rows, workspaces });

  for (const id of ['remote-ghost', 'terminal-ghost']) {
    const seat = await call('GET', `/api/agents/${id}/seat`);
    assert.equal(seat.status, 200);
    assert.equal(seat.body.capabilities, undefined);
    assert.equal(seat.body.modelProvider, undefined);
    assert.equal(seat.body.autoCompactAvailable, false);
    const status = await call('GET', `/api/agents/${id}/status`);
    assert.equal(status.status, 200);
  }

  const claudeSeat = await call('GET', '/api/agents/remote-claude/seat');
  assert.equal(claudeSeat.status, 200);
  assert.equal(claudeSeat.body.claudeHome, undefined);
  assert.equal(claudeSeat.body.capabilities, undefined);
  assert.equal(claudeSeat.body.modelProvider, undefined);

  const piSeat = await call('GET', '/api/agents/remote-pi/seat');
  assert.equal(piSeat.status, 200);
  assert.equal(piSeat.body.pi, undefined);
  assert.equal(piSeat.body.capabilities, undefined);

  // Before this order such a row threw inside the route and took the whole backend with
  // it; it now answers like every other non-local window and the server stays up.
  const bareSeat = await call('GET', '/api/agents/remote-pi-bare/seat');
  assert.equal(bareSeat.status, 200);
  assert.equal(bareSeat.body.autoCompactAvailable, false);
  assert.equal((await call('GET', '/api/agents/remote-claude/status')).status, 200);

  const sides = await call('GET', '/api/side-windows');
  assert.equal(sides.status, 200);
  assert.deepEqual(
    sides.body.sides.filter(item => item.id === 'ghost-side').map(item => item.brain),
    [{ runner: 'ghost', provider: null, model: null }],
  );

  const localGhost = validateAgents(
    [...rows, { id: 'local-ghost', transport: 'local', runner: 'ghost', workspace: 'w1' }], workspaces,
  );
  assert.match(localGhost.errors.join('\n'), /must be one of/);
});