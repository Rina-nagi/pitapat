const { TelegramBotBridge, TelegramConfig, assert, boot, bytesCall, captureAgentEvents, crypto, flushEventLoop, fs, http, normalizeAgent, once, os, path, png, start, telegramResponse, test, validateAgents, windowAvatarPath } = require('./routes-helpers.cjs');
const avatarPngError = require('../kit/avatarPng');


test('archive refuses unknown original ownership before moving a legal legacy window', async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-unknown-originals-'));
  const roster = [
    { id: 'legacy-target', displayName: 'Target', transport: 'local', runner: 'claude', workDir, localMcp: false },
    { id: 'keeper', displayName: 'Keeper', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  assert.deepEqual(validateAgents(roster).errors, []);
  assert.deepEqual(validateAgents([roster[1]]).errors, []);
  const { call, ctx, dir, agentsFile } = await boot(t, roster.map(normalizeAgent), {}, roster);
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const secret = 'unknown-original-proof';
  assert.equal((await call('POST', '/api/dm/legacy-target/post', { content: secret })).status, 200);
  const before = ctx.store.db.prepare("SELECT * FROM messages WHERE channel = 'dm-legacy-target'").all();
  const originalRoster = fs.readFileSync(agentsFile, 'utf8');
  const origins = ctx.store.db.prepare('SELECT * FROM conversation_message_origins').all();

  const refused = await call('POST', '/api/agents/legacy-target/archive');
  assert.equal(refused.status, 500);
  assert.match(refused.body.error, /unknown_workspace/);
  assert.ok(ctx.manager.get('legacy-target'));
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), originalRoster);
  assert.deepEqual(ctx.store.db.prepare("SELECT * FROM messages WHERE channel = 'dm-legacy-target'").all(), before);
  assert.deepEqual(ctx.store.db.prepare('SELECT * FROM conversation_message_origins').all(), origins);
  assert.equal(fs.existsSync(path.join(workDir, '.mousecrew', 'archive')), false);
  const log = fs.readFileSync(path.join(dir, 'server-log.jsonl'), 'utf8');
  assert.match(log, /原话归档未开始：unknown_workspace，未知归属 1 窗 1 行/);
  for (const text of [secret, workDir, dir]) {
    assert.equal(log.includes(text), false);
    assert.equal(JSON.stringify(refused.body).includes(text), false);
  }
});

test('rejected legacy window archive does not block the next originals backfill', async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-rejected-archive-backfill-'));
  const roster = [
    { id: 'legacy-target', displayName: 'Target', transport: 'local', runner: 'claude', workDir, localMcp: false },
    { id: 'keeper', displayName: 'Keeper', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  assert.deepEqual(validateAgents(roster).errors, []);
  const { call, ctx, dir } = await boot(t, roster.map(normalizeAgent), {}, roster);
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'archive'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'archive', 'past.jsonl'), '');
  const { runDailyBackup } = require('../src/lib/db-backup');
  const backup = () => runDailyBackup({ db: ctx.store.db, dbPath: ctx.config.dbPath });
  assert.equal(ctx.conversationArchive.backfill(backup()).ready, true);
  assert.equal((await call('POST', '/api/dm/legacy-target/post', { content: 'legacy original survives refusal' })).status, 200);
  const refused = await call('POST', '/api/agents/legacy-target/archive');
  assert.equal(refused.status, 500);
  assert.match(refused.body.error, /unknown_workspace/);
  assert.ok(ctx.manager.get('legacy-target'));
  const logFile = path.join(dir, 'server-log.jsonl');
  const before = fs.readFileSync(logFile, 'utf8');

  assert.equal(ctx.conversationArchive.backfill(backup()).ready, true);
  const reports = fs.readFileSync(logFile, 'utf8').slice(before.length);
  assert.match(reports, /原话导回 past 本机：archive 0，导回 0/);
  assert.doesNotMatch(reports, /unknown_workspace/);
});

test('profile route reads the desktop files for server and phone keys but not scoped window keys', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-profile-route-window-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const { call, ctx, base, dir } = await boot(t, [
    normalizeAgent({ id: 'portrait', displayName: 'Portrait', transport: 'local', runner: 'claude', workDir }),
  ], {}, [{ id: 'portrait', displayName: 'Portrait', transport: 'local', runner: 'claude', workDir }]);
  const profileFile = path.join(dir, 'profile.json');
  const avatarFile = path.join(dir, 'avatar.png');

  const initial = await call('GET', '/api/profile');
  assert.equal(initial.status, 200);
  assert.deepEqual(Object.keys(initial.body).sort(), ['avatarRevision', 'name', 'version']);
  assert.equal(initial.body.name, 'Pitapat');
  assert.equal(initial.body.avatarRevision, null);
  assert.equal(Object.hasOwn(initial.body, 'avatar'), false);
  assert.match(initial.body.version, /^[0-9a-f]{64}$/);
  const missingAvatar = await bytesCall(base, 'GET', '/api/profile/avatar');
  assert.equal(missingAvatar.status, 404);
  assert.equal((await call('GET', '/api/profile', undefined, { token: null })).status, 401);
  assert.equal((await bytesCall(base, 'GET', '/api/profile/avatar', undefined, null)).status, 401);

  const code = (await call('POST', '/api/phone/codes')).body.code;
  const paired = await call('POST', '/api/phone/pair', { code, name: '资料手机' }, { token: null });
  const phone = await call('GET', '/api/v1/profile', undefined, { token: paired.body.token });
  assert.deepEqual(phone.body, initial.body);
  assert.equal((await bytesCall(base, 'GET', '/api/v1/profile/avatar', undefined, paired.body.token)).status, 404);

  const scoped = ctx.scopedTokens.create('portrait');
  ctx.scopedTokens.activate(scoped);
  assert.equal((await call('GET', '/api/profile', undefined, { token: scoped })).status, 403);
  assert.equal((await call('GET', '/api/profile/avatar', undefined, { token: scoped })).status, 403);

  fs.writeFileSync(profileFile, JSON.stringify({ name: 'Aster' }));
  const renamed = await call('GET', '/api/profile');
  assert.equal(renamed.body.name, 'Aster');
  assert.equal(renamed.body.avatarRevision, null);
  assert.equal(Object.hasOwn(renamed.body, 'avatar'), false);
  assert.notEqual(renamed.body.version, initial.body.version);
  const avatar = png(64, 32);
  fs.writeFileSync(avatarFile, avatar);
  const withAvatar = await call('GET', '/api/profile');
  assert.equal(Object.hasOwn(withAvatar.body, 'avatar'), false);
  assert.match(withAvatar.body.avatarRevision, /^[0-9a-f]{64}$/);
  assert.notEqual(withAvatar.body.version, renamed.body.version);
  const readAvatar = await bytesCall(base, 'GET', '/api/profile/avatar');
  assert.equal(readAvatar.status, 200);
  assert.match(readAvatar.contentType, /^image\/png(?:;|$)/);
  assert.deepEqual(readAvatar.bytes, avatar);
  const phoneAvatar = await bytesCall(base, 'GET', '/api/v1/profile/avatar', undefined, paired.body.token);
  assert.equal(phoneAvatar.status, 200);
  assert.match(phoneAvatar.contentType, /^image\/png(?:;|$)/);
  assert.deepEqual(phoneAvatar.bytes, avatar);
});

test('profile write endpoints persist name and avatar atomically, reject invalid input, and enforce the door', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-profile-write-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const { call, ctx, base, dir } = await boot(t, [
    normalizeAgent({ id: 'writer', displayName: 'Writer', transport: 'local', runner: 'claude', workDir }),
  ], {}, [{ id: 'writer', displayName: 'Writer', transport: 'local', runner: 'claude', workDir }]);

  const initial = await call('GET', '/api/profile');
  const renamed = await call('PUT', '/api/profile/name', { name: '  Aster  ' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(Object.keys(renamed.body).sort(), ['avatarRevision', 'name', 'version']);
  assert.equal(renamed.body.name, 'Aster');
  assert.notEqual(renamed.body.version, initial.body.version);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')).name, 'Aster', '权威的读口读回来是同一个名字');
  assert.equal((await call('GET', '/api/profile')).body.name, 'Aster');

  const avatar = png(48, 24);
  const written = await bytesCall(base, 'PUT', '/api/profile/avatar', avatar);
  assert.equal(written.status, 200);
  assert.deepEqual(Object.keys(written.body).sort(), ['avatarRevision', 'name', 'version']);
  assert.match(written.body.avatarRevision, /^[0-9a-f]{64}$/);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'avatar.png')), avatar, '头像字节原样落盘');
  const reloaded = await bytesCall(base, 'GET', '/api/profile/avatar');
  assert.deepEqual(reloaded.bytes, avatar);

  for (const [method, route, body, expected] of [
    ['PUT', '/api/profile/name', { name: '' }, /non-empty/],
    ['PUT', '/api/profile/name', { name: '   ' }, /non-empty/],
    ['PUT', '/api/profile/name', {}, /non-empty/],
    ['PUT', '/api/profile/name', { name: 42 }, /non-empty/],
  ]) {
    const rejected = await call(method, route, body);
    assert.equal(rejected.status, 400, JSON.stringify(body));
    assert.match(rejected.body.error, expected);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')).name, 'Aster', '拒绝的请求不改盘');

  const badPng = await bytesCall(base, 'PUT', '/api/profile/avatar', Buffer.from('not a png'));
  assert.equal(badPng.status, 400);
  assert.match(badPng.body.error, /must be a PNG/);
  const oversized = await bytesCall(base, 'PUT', '/api/profile/avatar', Buffer.alloc(avatarPngError.MAX_BYTES + 1));
  assert.equal(oversized.status, 400);
  assert.match(oversized.body.error, /must not exceed 1MB/);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'avatar.png')), avatar, '坏头像不改盘');

  const code = (await call('POST', '/api/phone/codes')).body.code;
  const paired = await call('POST', '/api/phone/pair', { code, name: '写入手机' }, { token: null });
  const phoneToken = paired.body.token;
  const phoneRenamed = await call('PUT', '/api/v1/profile/name', { name: 'Phone person' }, { token: phoneToken });
  assert.equal(phoneRenamed.status, 200);
  assert.equal(phoneRenamed.body.name, 'Phone person');
  const phoneAvatar = await bytesCall(base, 'PUT', '/api/v1/profile/avatar', png(8, 9), phoneToken);
  assert.equal(phoneAvatar.status, 200);

  const scoped = ctx.scopedTokens.create('writer');
  ctx.scopedTokens.activate(scoped);
  assert.equal((await call('PUT', '/api/profile/name', { name: 'Scoped' }, { token: scoped })).status, 403);
  assert.equal((await bytesCall(base, 'PUT', '/api/profile/avatar', png(8, 9), scoped)).status, 403);
  assert.equal((await call('PUT', '/api/profile/name', { name: 'Anon' }, { token: null })).status, 401);
  assert.equal((await bytesCall(base, 'PUT', '/api/profile/avatar', png(8, 9), null)).status, 401);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')).name, 'Phone person');
});

test('mouse assignment validates before atomic roster writes and has no removal path', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-seat-mutation-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const roster = [{
    id: 'companion', displayName: 'companion', aliases: [],
    transport: 'local', runner: 'claude', workDir, claudeHome: '', permissions: 'never',
    localMcp: false, kimiCu: false,
  }];
  const crew = roster.map(normalizeAgent);
  const { call, ctx, base, dir, agentsFile } = await boot(t, crew, {}, roster);
  const original = fs.readFileSync(agentsFile, 'utf8');

  const invalid = await call('PUT', '/api/agents/companion/mouse', { runner: 'claude' });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.details.join('\n'), /claudeHome must be a non-empty string/);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), original);

  for (const pi of [
    { provider: 'provider-a', model: 'model-a', command: [] },
    { provider: 'provider-a', model: 'model-a', env: { INVALID: 1 } },
  ]) {
    const rejected = await call('PUT', '/api/agents/companion/mouse', { runner: 'pi', pi });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'invalid_mouse_config');
    assert.equal(fs.readFileSync(agentsFile, 'utf8'), original);
  }

  let assigned;
  const assignedEvents = await captureAgentEvents(base, 'companion', 2, async () => {
    assigned = await call('PUT', '/api/agents/companion/mouse', {
      runner: 'pi', contextLimit: 1_000_000,
      pi: {
        provider: 'provider-a', model: 'model-a',
        command: ['/opt/electron', '/opt/pi/dist/bundle/cli.js'],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
    });
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.state, 'unspawned');
  assert.deepEqual(assignedEvents, [
    { type: 'state', state: 'stopped', ts: assignedEvents[0].ts },
    { type: 'seat', occupied: true, ts: assignedEvents[1].ts },
  ]);
  const storedAssigned = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0];
  assert.equal(storedAssigned.runner, 'pi');
  assert.equal(storedAssigned.permissions, 'never');
  assert.equal(storedAssigned.localMcp, false);
  assert.equal(storedAssigned.kimiCu, false);
  assert.deepEqual(storedAssigned.pi, {
    provider: 'provider-a', model: 'model-a',
    sessionDir: path.join(workDir, '.mousecrew', 'sessions', 'companion'),
    extensions: [], args: [],
    command: ['/opt/electron', '/opt/pi/dist/bundle/cli.js'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.equal(ctx.manager.get('companion').runner, 'pi');

  const claudeCommand = '/opt/claude/bin/claude';
  const claudeAssigned = await call('PUT', '/api/agents/companion/mouse', {
    runner: 'claude', cliCommand: claudeCommand, permissions: 'ask', localMcp: true,
  });
  assert.equal(claudeAssigned.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].cliCommand, claudeCommand);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].permissions, 'ask');
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].localMcp, false, '换脑子收到 localMcp 不报也不写，旧字段原样留着');
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].kimiCu, false);
  assert.equal(ctx.manager.get('companion').cliCommand, claudeCommand);
  assert.equal(ctx.manager.runtime('companion').buildSpawnArgs().command, claudeCommand);
  const claudeSeat = await call('GET', '/api/agents/companion/seat');
  assert.equal(Object.hasOwn(claudeSeat.body, 'cliCommand'), false);

  const emptyClaudeCommand = await call('PUT', '/api/agents/companion/mouse', {
    runner: 'claude', cliCommand: '',
  });
  assert.equal(emptyClaudeCommand.status, 400);
  assert.equal(emptyClaudeCommand.body.code, 'invalid_mouse_config');

  const piAgain = await call('PUT', '/api/agents/companion/mouse', {
    runner: 'pi', pi: { provider: 'provider-a', model: 'model-a' },
  });
  assert.equal(piAgain.status, 200);
  const storedPiAgain = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0];
  assert.equal(storedPiAgain.permissions, 'ask');
  assert.equal(storedPiAgain.localMcp, false);
  assert.equal(storedPiAgain.kimiCu, false);
  assert.equal(Object.hasOwn(storedPiAgain, 'cliCommand'), false);
  assert.equal(Object.hasOwn(storedPiAgain, 'claudeHome'), false);

  const otherClaudeHome = path.join(dir, 'claude-accounts', 'account-other');
  const secondClaudeHome = path.join(dir, 'claude-accounts', 'account-second');
  fs.mkdirSync(otherClaudeHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(secondClaudeHome, { recursive: true, mode: 0o700 });
  fs.chmodSync(otherClaudeHome, 0o700);
  fs.chmodSync(secondClaudeHome, 0o700);
  const otherClaude = await call('PUT', '/api/agents/companion/mouse', {
    runner: 'claude', claudeHome: otherClaudeHome,
  });
  assert.equal(otherClaude.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile)).agents[0].claudeHome, otherClaudeHome);

  const secondClaude = await call('PUT', '/api/agents/companion/mouse', {
    runner: 'claude', claudeHome: secondClaudeHome,
  });
  assert.equal(secondClaude.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile)).agents[0].claudeHome, secondClaudeHome);

  const defaultAfterOther = await call('PUT', '/api/agents/companion/mouse', { runner: 'claude' });
  assert.equal(defaultAfterOther.status, 200);
  const storedDefaultAfterOther = JSON.parse(fs.readFileSync(agentsFile)).agents[0];
  assert.equal(Object.hasOwn(storedDefaultAfterOther, 'claudeHome'), false);
  assert.equal((await call('GET', '/api/agents/companion/seat')).body.claudeHomeExplicit, false);
  assert.equal(ctx.manager.runtime('companion').buildSpawnArgs().command, 'claude');

  const runtime = ctx.manager.runtime('companion');
  runtime.state = 'busy';
  const beforeBusy = fs.readFileSync(agentsFile, 'utf8');
  const busy = await call('PUT', '/api/agents/companion/mouse', { runner: 'claude' });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'agent_busy');
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), beforeBusy);
  runtime.state = 'idle';

  runtime.queue.push({ message: 'waiting' });
  const queued = await call('PUT', '/api/agents/companion/mouse', { runner: 'claude' });
  assert.equal(queued.status, 409);
  assert.equal(queued.body.code, 'agent_busy');
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), beforeBusy);
  runtime.queue.length = 0;

  assert.equal((await call('DELETE', '/api/agents/companion/mouse')).status, 404);
});

test('mouse assignment is limited to local seats', async (t) => {
  const crew = [{ id: 'remote-one', displayName: 'remote-one', transport: 'remote' }]
    .map(normalizeAgent);
  const { call } = await boot(t, crew);
  const result = await call('PUT', '/api/agents/remote-one/mouse', { runner: 'claude' });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'seat_not_local');
});

test('mouse replacement preserves only sessions owned by the same runner', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-session-owner-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const crew = [{
    id: 'companion', displayName: 'companion', aliases: [],
    transport: 'local', runner: 'pi', workDir,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: path.join(workDir, 'pi'),
      extensions: [], args: [],
    },
  }].map(normalizeAgent);
  const { call, dir, agentsFile, ctx } = await boot(t, crew);
  ctx.manager.deps.startFailureLimit = 0;
  ctx.manager.deps.spawn = () => { throw new Error('fake pi cannot start'); };
  fs.writeFileSync(path.join(dir, 'session_companion.json'), JSON.stringify({
    sessionId: 'pi-current',
    contextTokens: 12,
    contextWindow: 777,
    sessionBytes: 34,
    sessionMessages: 5,
    updatedAt: '2026-01-02T03:04:05.000Z',
  }));

  const sameRunner = await call('PUT', '/api/agents/companion/mouse', {
    runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' },
  });
  assert.equal(sameRunner.status, 200);
  const afterProviderChange = await call('GET', '/api/agents/companion/sessions');
  assert.equal(afterProviderChange.body.current, 'pi-current');
  assert.equal(afterProviderChange.body.sessions[0].runner, 'pi');

  const crossRunner = await call('PUT', '/api/agents/companion/mouse', {
    runner: 'claude', model: 'model-c', contextLimit: 123_456,
  });
  assert.equal(crossRunner.status, 200);
  assert.equal(crossRunner.body.brainSwitch.carried, 'mechanical');
  const afterRunnerChange = await call('GET', '/api/agents/companion/sessions');
  const newClaude = afterRunnerChange.body.sessions.find(entry => entry.runner === 'claude');
  assert.ok(newClaude.sessionId);
  assert.equal(afterRunnerChange.body.current, newClaude.sessionId);
  assert.equal(afterRunnerChange.body.sessions.length, 2);
  assert.deepEqual(afterRunnerChange.body.sessions.filter(entry => entry.runner === 'pi')
    .map(({ sessionId, runner }) => ({ sessionId, runner })), [
    { sessionId: 'pi-current', runner: 'pi' },
  ]);
  const mismatch = await call('POST', '/api/agents/companion/session/switch', {
    localSessionId: afterProviderChange.body.sessions[0].localSessionId,
  });
  assert.equal(mismatch.status, 404);
  assert.equal(mismatch.body.error, 'session not found');

  const status = await call('GET', '/api/agents/companion/status');
  assert.equal(status.body.context.tokens, null);
  assert.equal(status.body.context.limit, 123_456);
  assert.equal(status.body.context.window, null);

  const persisted = JSON.parse(fs.readFileSync(path.join(path.dirname(agentsFile), 'session_companion.json'), 'utf8'));
  assert.equal(persisted.sessionId, newClaude.sessionId);
  assert.equal(persisted.contextWindow, null);
  assert.equal(persisted.sessions[0].runner, 'pi');
});

test('generic and self-use archive both detach surviving sides from the removed main', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-main-with-sides-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'ws', displayName: 'W', workDir: root }];
  const raw = [
    { id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: root },
    { id: 'side', displayName: 'Main · 线', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: root,
      side: { parent: 'main', branch: '支', parentThread: '线', collected: true } },
  ];
  const generic = await boot(t, raw.map((row) => normalizeAgent(row, workspaces)),
    { workspaces }, { workspaces, agents: raw });
  const archived = await generic.call('POST', '/api/agents/main/archive', {});
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(generic.ctx.manager.get('main'), null);
  assert.equal(Object.hasOwn(generic.ctx.manager.get('side').side, 'parent'), false);
  const stored = JSON.parse(fs.readFileSync(generic.agentsFile, 'utf8'));
  assert.equal(Object.hasOwn(stored.agents[0].side, 'parent'), false);
  assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);

  const HomeBridge = require('../src/lib/HomeBridge');
  t.mock.method(HomeBridge.prototype, 'requestData', async () => ({}));
  const selfWorkspaces = [{ ...workspaces[0], homeIdentity: { id: 'mouse', aliases: ['W'] } }];
  const selfRaw = raw.map((row) => ({ ...row,
    homeIdentity: { id: row.id === 'main' ? 'old-main-address' : 'mouse-side', aliases: [] } }));
  const selfUse = await boot(t, selfRaw.map((row) => normalizeAgent(row, selfWorkspaces)),
    { workspaces: selfWorkspaces, homeBridge: { privateUrl: 'http://127.0.0.1:1' } },
    { workspaces: selfWorkspaces, agents: selfRaw });
  const selfArchived = await selfUse.call('POST', '/api/agents/main/archive', {});
  assert.equal(selfArchived.status, 200, JSON.stringify(selfArchived.body));
  assert.equal(selfUse.ctx.manager.get('main'), null);
  assert.equal(Object.hasOwn(selfUse.ctx.manager.get('side').side, 'parent'), false);
  assert.equal(selfUse.ctx.manager.get('side').workspaceIdentity.id, 'mouse');
  assert.equal(selfUse.ctx.manager.get('side').homeIdentity.id, 'mouse-side');
});

test('archive refuses a busy window before writing anything', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-gate-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const roster = [{
    id: 'gated', displayName: 'Gated', transport: 'local', runner: 'claude', workDir,
  }];
  const crew = roster.map(normalizeAgent);
  const busy = await boot(t, crew, {}, roster);
  const original = fs.readFileSync(busy.agentsFile, 'utf8');
  busy.ctx.store.msg.insert.run('dm-gated', 'user', 'keep', '2026-01-01T00:00:00.000Z', '{}');
  busy.ctx.manager.runtime('gated').state = 'busy';
  const busyResult = await busy.call('POST', '/api/agents/gated/archive');
  assert.equal(busyResult.status, 409);
  assert.equal(fs.readFileSync(busy.agentsFile, 'utf8'), original);
  assert.equal(busy.ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-gated'").get().n, 1);
  assert.equal(fs.existsSync(path.join(workDir, '.mousecrew', 'archive')), false);
});

test('archive moves internal Pi sessions and removes only the target window while retaining searchable DM rows', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-pi-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const targetSessionDir = path.join(workDir, '.mousecrew', 'sessions', 'target');
  const otherSessionDir = path.join(workDir, '.mousecrew', 'sessions', 'other');
  const roster = [
    {
      id: 'target', displayName: 'Target', workspace: 'desk', transport: 'local', runner: 'pi',
      pi: { provider: 'provider-a', model: 'model-a', sessionDir: targetSessionDir, extensions: [], args: [] },
    },
    {
      id: 'other', displayName: 'Other', workspace: 'desk', transport: 'local', runner: 'pi',
      pi: { provider: 'provider-a', model: 'model-a', sessionDir: otherSessionDir, extensions: [], args: [] },
    },
  ];
  const crew = roster.map((agent) => normalizeAgent(agent, workspaces));
  const { call, ctx, dir, agentsFile } = await boot(t, crew, {}, { workspaces, agents: roster });
  fs.mkdirSync(targetSessionDir, { recursive: true });
  fs.mkdirSync(otherSessionDir, { recursive: true });
  fs.writeFileSync(path.join(targetSessionDir, 'pi.jsonl'), 'target session\n');
  fs.writeFileSync(path.join(otherSessionDir, 'pi.jsonl'), 'other session\n');
  const sessionRecord = {
    sessionId: 'pi-session', localSessionId: 'local-pi',
    sessions: [{
      localSessionId: 'local-pi', sessionId: 'pi-session', title: 'Pi',
      startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:01.000Z', runner: 'pi',
    }],
    updatedAt: '2026-01-01T00:00:01.000Z',
  };
  fs.writeFileSync(path.join(dir, 'session_target.json'), JSON.stringify(sessionRecord));
  fs.writeFileSync(path.join(dir, 'session_other.json'), JSON.stringify({ ...sessionRecord, sessionId: 'other-session' }));
  fs.mkdirSync(path.dirname(windowAvatarPath(workDir, 'target')), { recursive: true });
  fs.writeFileSync(windowAvatarPath(workDir, 'target'), png(16, 16));
  const metadata = '{"localSessionId":"local-pi","z":1}';
  ctx.store.msg.insert.run('dm-target', 'user', 'first', '2026-01-01T00:00:02.000Z', metadata);
  ctx.store.msg.insert.run('dm-other', 'user', 'other', '2026-01-01T00:00:03.000Z', '{}');
  ctx.store.msg.insert.run('group', 'user', 'group', '2026-01-01T00:00:04.000Z', '{}');
  const meeting = ctx.meetings.create({
    topic: 'archive membership', initiator: 'human', members: ['target', 'other'],
  });
  ctx.meetings.hub(meeting.id).postRecord({
    role: 'assistant', content: 'target said this', sender: 'target', archive: false,
  });

  const archived = await call('POST', '/api/agents/target/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  const archiveDir = archived.body.path;
  assert.equal(ctx.manager.get('target'), null);
  assert.ok(ctx.manager.get('other'));
  assert.deepEqual(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.map(({ id }) => id), ['other']);
  assert.equal(fs.existsSync(targetSessionDir), false);
  assert.equal(fs.existsSync(otherSessionDir), true);
  assert.equal(fs.existsSync(path.join(dir, 'session_target.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'session_other.json')), true);
  assert.equal(fs.existsSync(windowAvatarPath(workDir, 'target')), false);
  assert.equal(fs.readFileSync(path.join(archiveDir, 'sessions', 'pi', 'pi.jsonl'), 'utf8'), 'target session\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(archiveDir, 'window.json'), 'utf8')).runtime, sessionRecord);
  assert.equal(fs.existsSync(path.join(archiveDir, 'messages.jsonl')), false);
  const messageRows = ctx.store.db.prepare("SELECT * FROM messages WHERE channel = 'dm-target'").all();
  assert.equal(messageRows[0].metadata, metadata);
  assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-target'").get().n, 1);
  assert.equal(ctx.conversationArchive.backfill({ created: 'isolated-fixture' }).ready, true);
  const recalled = await call('GET', '/api/windows/self/recall?term=first', undefined,
    { token: ctx.scopedTokens.create('other') });
  assert.equal(recalled.status, 200);
  assert.match(recalled.body.output, /「first」这一页 1 条命中/);
  assert.match(recalled.body.output, /first/);
  assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-other'").get().n, 1);
  assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'group'").get().n, 1);
  assert.deepEqual(ctx.meetings.get(meeting.id).members, ['other']);
  assert.deepEqual(ctx.meetings.history(meeting.id).map((message) => message.content), ['target said this']);

  const manifest = JSON.parse(fs.readFileSync(path.join(archiveDir, 'manifest.json'), 'utf8'));
  assert.ok(manifest.files.some((file) => file.path === 'sessions/pi/pi.jsonl'));
  for (const file of manifest.files) {
    const bytes = fs.readFileSync(path.join(archiveDir, file.path));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), file.sha256);
  }
});

test('archive rolls meeting membership back with the window when the shared transaction fails', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-meeting-rollback-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{
    id: 'meeting-window', displayName: 'Meeting Window', workspace: 'desk', transport: 'local', runner: 'exec',
    exec: [process.execPath, '-e', ''], workDir,
  }, {
    id: 'keeper', displayName: 'Keeper', transport: 'terminal', terminal: { adapter: 'none' },
  }];
  const { call, ctx, agentsFile } = await boot(t,
    roster.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: roster });
  const meeting = ctx.meetings.create({
    topic: 'rollback membership', initiator: 'human', members: ['meeting-window'],
  });
  ctx.store.msg.insert.run('dm-meeting-window', 'user', 'keep', '2026-01-01T00:00:00.000Z', '{}');
  const rosterBefore = fs.readFileSync(agentsFile, 'utf8');
  const remove = ctx.meetings.removeMemberFromAll.bind(ctx.meetings);
  t.mock.method(ctx.meetings, 'removeMemberFromAll', (id) => {
    remove(id);
    throw new Error('forced meeting removal failure');
  });

  const failed = await call('POST', '/api/agents/meeting-window/archive');
  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /forced meeting removal failure/);
  assert.ok(ctx.manager.get('meeting-window'));
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), rosterBefore);
  assert.deepEqual(ctx.meetings.get(meeting.id).members, ['meeting-window']);
  assert.equal(
    ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-meeting-window'").get().n,
    1,
  );
});

test('archive disconnects the window bot and releases its token for another window', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-telegram-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const roster = ['target', 'other'].map(id => ({
    id, displayName: id, transport: 'local', runner: 'exec',
    exec: { command: process.execPath, args: ['-e', ''] }, workDir: path.join(workDir, id),
  }));
  const config = new TelegramConfig(path.join(workDir, 'telegram.json'));
  const polls = [];
  const telegram = new TelegramBotBridge({
    config,
    fetchImpl: async (url, options) => {
      if (url.endsWith('/getMe')) return telegramResponse({ username: 'route_bot' });
      return new Promise(resolve => {
        polls.push({ signal: options.signal, resolve });
        options.signal.addEventListener('abort', () => resolve(telegramResponse([])), { once: true });
      });
    },
  });
  t.after(() => telegram.destroy());
  const { call, ctx } = await boot(t, roster.map(normalizeAgent), {}, roster, { telegram });

  assert.equal((await call('POST', '/api/agents/target/telegram', { token: 'shared-token' })).status, 200);
  const archived = await call('POST', '/api/agents/target/archive');

  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(ctx.manager.get('target'), null);
  assert.equal(config.get('target'), null);
  assert.equal(polls[0].signal.aborted, true);
  assert.equal((await call('POST', '/api/agents/other/telegram', { token: 'shared-token' })).status, 200);
});

test('archive failure leaves the window bot configured and polling', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-telegram-failure-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{
    id: 'target', displayName: 'target', workspace: 'desk', transport: 'local', runner: 'exec',
    exec: { command: process.execPath, args: ['-e', ''] }, workDir,
  }, {
    id: 'keeper', displayName: 'keeper', transport: 'terminal', terminal: { adapter: 'none' },
  }];
  const config = new TelegramConfig(path.join(workDir, 'telegram.json'));
  let pollSignal;
  const telegram = new TelegramBotBridge({
    config,
    fetchImpl: async (url, options) => {
      if (url.endsWith('/getMe')) return telegramResponse({ username: 'route_bot' });
      pollSignal = options.signal;
      return new Promise(resolve => options.signal.addEventListener(
        'abort', () => resolve(telegramResponse([])), { once: true },
      ));
    },
  });
  t.after(() => telegram.destroy());
  const { call, ctx, agentsFile } = await boot(t,
    roster.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: roster }, { telegram });
  await call('POST', '/api/agents/target/telegram', { token: 'kept-token' });
  ctx.store.msg.insert.run('dm-target', 'user', 'keep', '2026-01-01T00:00:00.000Z', '{}');
  const rosterBefore = fs.readFileSync(agentsFile, 'utf8');
  t.mock.method(config, 'delete', () => { throw new Error('forced Telegram config failure'); });

  const failed = await call('POST', '/api/agents/target/archive');

  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /forced Telegram config failure/);
  assert.ok(ctx.manager.get('target'));
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), rosterBefore);
  assert.equal(config.get('target').token, 'kept-token');
  assert.equal(pollSignal.aborted, false);
  assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-target'").get().n, 1);
});

test('archive invalidates a Telegram connection still waiting for getMe', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-telegram-connect-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const roster = [{
    id: 'target', displayName: 'target', transport: 'local', runner: 'exec',
    exec: { command: process.execPath, args: ['-e', ''] }, workDir,
  }, {
    id: 'keeper', displayName: 'keeper', transport: 'terminal', terminal: { adapter: 'none' },
  }];
  const config = new TelegramConfig(path.join(workDir, 'telegram.json'));
  let releaseGetMe;
  const telegram = new TelegramBotBridge({
    config,
    fetchImpl: async url => {
      if (url.endsWith('/getMe')) return new Promise(resolve => { releaseGetMe = resolve; });
      throw new Error('polling must not start for an archived window');
    },
  });
  t.after(() => telegram.destroy());
  const { call, ctx } = await boot(t, roster.map(normalizeAgent), {}, roster, { telegram });

  const pairing = call('POST', '/api/agents/target/telegram', { token: 'pending-token' });
  while (!releaseGetMe) await flushEventLoop();
  const archived = await call('POST', '/api/agents/target/archive');
  releaseGetMe(telegramResponse({ username: 'route_bot' }));
  const paired = await pairing;

  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(paired.status, 400);
  assert.equal(paired.body.code, 'telegram_connection_replaced');
  assert.equal(ctx.manager.get('target'), null);
  assert.equal(config.get('target'), null);
  assert.equal(telegram.pollers.has('target'), false);
});

test('archive rejects Pi session directories shared with or containing another window', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-overlap-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const sharedDir = path.join(workDir, '.mousecrew', 'sessions', 'shared');
  const parentDir = path.join(workDir, '.mousecrew', 'sessions', 'parent');
  const childDir = path.join(parentDir, 'child');
  const symlinkSourceDir = path.join(workDir, '.mousecrew', 'sessions', 'symlink-source');
  const symlinkAliasDir = path.join(workDir, '.mousecrew', 'sessions', 'symlink-alias');
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [
    {
      id: 'shared-target', displayName: 'Shared Target', workspace: 'desk', transport: 'local', runner: 'pi',
      pi: { provider: 'provider-a', model: 'model-a', sessionDir: sharedDir, extensions: [], args: [] },
    },
    {
      id: 'shared-other', displayName: 'Shared Other', workspace: 'desk', transport: 'local', runner: 'pi',
      pi: { provider: 'provider-a', model: 'model-a', sessionDir: sharedDir, extensions: [], args: [] },
    },
    {
      id: 'parent-target', displayName: 'Parent Target', workspace: 'desk', transport: 'local', runner: 'pi',
      pi: { provider: 'provider-a', model: 'model-a', sessionDir: parentDir, extensions: [], args: [] },
    },
    {
      id: 'child-other', displayName: 'Child Other', workspace: 'desk', transport: 'local', runner: 'pi',
      pi: { provider: 'provider-a', model: 'model-a', sessionDir: childDir, extensions: [], args: [] },
    },
    {
      id: 'symlink-target', displayName: 'Symlink Target', workspace: 'desk', transport: 'local', runner: 'pi',
      pi: {
        provider: 'provider-a', model: 'model-a', sessionDir: symlinkSourceDir, extensions: [], args: [],
      },
    },
    {
      id: 'symlink-other', displayName: 'Symlink Other', workspace: 'desk', transport: 'local', runner: 'pi',
      pi: {
        provider: 'provider-a', model: 'model-a', sessionDir: symlinkAliasDir, extensions: [], args: [],
      },
    },
  ];
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(childDir, { recursive: true });
  fs.mkdirSync(symlinkSourceDir, { recursive: true });
  fs.symlinkSync(symlinkSourceDir, symlinkAliasDir, 'dir');
  fs.writeFileSync(path.join(sharedDir, 'shared.jsonl'), 'shared\n');
  fs.writeFileSync(path.join(childDir, 'child.jsonl'), 'child\n');
  fs.writeFileSync(path.join(symlinkSourceDir, 'symlink.jsonl'), 'symlink\n');
  assert.equal(fs.realpathSync(symlinkSourceDir), fs.realpathSync(symlinkAliasDir));
  const { call, ctx } = await boot(
    t, roster.map((agent) => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: roster },
  );

  const shared = await call('POST', '/api/agents/shared-target/archive');
  assert.equal(shared.status, 409);
  assert.equal(shared.body.code, 'pi_session_directory_shared');
  const nested = await call('POST', '/api/agents/parent-target/archive');
  assert.equal(nested.status, 409);
  assert.equal(nested.body.code, 'pi_session_directory_shared');
  const aliased = await call('POST', '/api/agents/symlink-target/archive');
  assert.equal(aliased.status, 409);
  assert.equal(aliased.body.code, 'pi_session_directory_shared');
  assert.ok(ctx.manager.get('shared-target'));
  assert.ok(ctx.manager.get('parent-target'));
  assert.ok(ctx.manager.get('symlink-target'));
  assert.ok(ctx.manager.get('symlink-other'));
  assert.equal(fs.readFileSync(path.join(sharedDir, 'shared.jsonl'), 'utf8'), 'shared\n');
  assert.equal(fs.readFileSync(path.join(childDir, 'child.jsonl'), 'utf8'), 'child\n');
  assert.equal(fs.readFileSync(path.join(symlinkAliasDir, 'symlink.jsonl'), 'utf8'), 'symlink\n');
  assert.equal(fs.existsSync(path.join(workDir, '.mousecrew', 'archive')), false);
});

test('archive materializes an exclusive symlinked Pi directory and manifests its bytes', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-symlink-copy-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const sourceDir = path.join(workDir, '.mousecrew', 'sessions', 'source');
  const aliasDir = path.join(workDir, '.mousecrew', 'sessions', 'alias');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.symlinkSync(sourceDir, aliasDir, 'dir');
  fs.writeFileSync(path.join(sourceDir, 'target-session.jsonl'), 'target session\n');
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{
    id: 'symlinked', displayName: 'Symlinked', workspace: 'desk', transport: 'local', runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: aliasDir, extensions: [], args: [] },
  }];
  const { call, ctx } = await boot(
    t, roster.map((agent) => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: roster },
  );

  const archived = await call('POST', '/api/agents/symlinked/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(ctx.manager.get('symlinked'), null);
  const archivedSession = path.join(archived.body.path, 'sessions', 'pi', 'target-session.jsonl');
  assert.equal(fs.lstatSync(path.join(archived.body.path, 'sessions', 'pi')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(archivedSession, 'utf8'), 'target session\n');
  const manifest = JSON.parse(fs.readFileSync(path.join(archived.body.path, 'manifest.json'), 'utf8'));
  const entry = manifest.files.find((file) => file.path === 'sessions/pi/target-session.jsonl');
  assert.ok(entry);
  assert.equal(entry.sha256, crypto.createHash('sha256').update('target session\n').digest('hex'));

  assert.equal(fs.existsSync(sourceDir), false);
  fs.mkdirSync(sourceDir);
  fs.writeFileSync(path.join(sourceDir, 'target-session.jsonl'), 'changed after archive\n');
  assert.equal(fs.readFileSync(path.join(aliasDir, 'target-session.jsonl'), 'utf8'), 'changed after archive\n');
  assert.equal(fs.readFileSync(archivedSession, 'utf8'), 'target session\n');
});

test('archive resolves a relative Pi session directory from the window working directory', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-relative-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const relativeSessionDir = path.join('.mousecrew', 'sessions', 'relative');
  const sessionDir = path.join(workDir, relativeSessionDir);
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{
    id: 'relative', displayName: 'Relative', workspace: 'desk', transport: 'local', runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: relativeSessionDir, extensions: [], args: [],
    },
  }];
  const crew = roster.map((agent) => normalizeAgent(agent, workspaces));
  const { call, ctx } = await boot(t, crew, {}, { workspaces, agents: roster });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'relative.jsonl'), 'relative\n');

  assert.equal(ctx.manager.get('relative').pi.sessionDir, sessionDir);
  const spawnArgs = ctx.manager.runtime('relative').buildSpawnArgs().args;
  assert.equal(spawnArgs[spawnArgs.indexOf('--session-dir') + 1], sessionDir);
  const archived = await call('POST', '/api/agents/relative/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(fs.existsSync(sessionDir), false);
  assert.equal(
    fs.readFileSync(path.join(archived.body.path, 'sessions', 'pi', 'relative.jsonl'), 'utf8'),
    'relative\n',
  );
});

test('whole-workspace HTTP archive and restore retain the same database originals without duplication', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'originals-workspace-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = ['desk', 'spare'].map(id => ({ id, displayName: id, workDir: path.join(root, id) }));
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir);
  const roster = ['main', 'side'].map(id => ({ id, displayName: id, workspace: 'desk',
    transport: 'local', runner: 'claude', localMcp: false }));
  const crew = roster.map(agent => normalizeAgent(agent, workspaces));
  const { call, ctx, dir } = await boot(t, crew, {}, { workspaces, agents: roster });
  for (const id of ['main', 'side']) {
    assert.equal((await call('POST', `/api/dm/${id}/post`, { content: `RESTORE-ORIGINAL-${id}` })).status, 200);
  }
  const { runDailyBackup } = require('../src/lib/db-backup');
  const backup = runDailyBackup({ db: ctx.store.db, dbPath: path.join(dir, 'test.db') });
  assert.equal(ctx.conversationArchive.backfill(backup).ready, true);
  const cfg = ctx.manager.get('main');
  const rows = ctx.store.db.prepare("SELECT * FROM messages WHERE channel IN ('dm-main','dm-side') ORDER BY id").all();
  const originals = ctx.conversationArchive.sourceFor(cfg);
  assert.equal(originals.length, 2);
  const archived = await call('POST', '/api/workspaces/desk/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(ctx.manager.get('main'), null);
  assert.equal(ctx.manager.get('side'), null);
  assert.deepEqual(ctx.conversationArchive.sourceFor(cfg), originals);
  assert.deepEqual(ctx.store.db.prepare("SELECT * FROM messages WHERE channel IN ('dm-main','dm-side') ORDER BY id").all(), rows);
  const restored = await call('POST', `/api/workspace-archives/${archived.body.archive.id}/restore`);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const token = ctx.scopedTokens.create('main');
  ctx.scopedTokens.activate(token);
  const recalled = await call('GET', '/api/windows/self/recall?term=RESTORE-ORIGINAL', undefined, { token });
  assert.equal(recalled.status, 200);
  assert.match(recalled.body.output, /「RESTORE-ORIGINAL」这一页 2 条命中/);
  assert.match(recalled.body.output, /RESTORE-ORIGINAL-main/);
  assert.match(recalled.body.output, /RESTORE-ORIGINAL-side/);
  assert.deepEqual(ctx.conversationArchive.sourceFor(ctx.manager.get('main')), originals);
  assert.deepEqual(ctx.store.db.prepare("SELECT * FROM messages WHERE channel IN ('dm-main','dm-side') ORDER BY id").all(), rows);
  assert.equal(fs.existsSync(path.join(dir, 'archive')), false);
});

test('archive copies external Pi sessions without deleting their source', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-external-work-'));
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-external-session-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(sessionDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(sessionDir, 'outside.jsonl'), 'outside\n');
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{
    id: 'external', displayName: 'External', workspace: 'desk', transport: 'local', runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir, extensions: [], args: [] },
  }];
  const crew = roster.map((agent) => normalizeAgent(agent, workspaces));
  const { call } = await boot(t, crew, {}, { workspaces, agents: roster });
  const archived = await call('POST', '/api/agents/external/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(fs.readFileSync(path.join(sessionDir, 'outside.jsonl'), 'utf8'), 'outside\n');
  assert.equal(
    fs.readFileSync(path.join(archived.body.path, 'sessions', 'pi', 'outside.jsonl'), 'utf8'),
    'outside\n',
  );
});