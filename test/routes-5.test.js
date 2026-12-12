const { CREW, DmAttachments, EventEmitter, HEALTH_CAPABILITIES, LEGACY_SIDE_BASELINE, McpConfig, ROOT_VERSION, TelegramBotBridge, TelegramConfig, assert, assertHealth, boot, buildIdentity, bytesCall, captureAgentEvents, flushEventLoop, fs, http, normalizeAgent, once, os, path, png, telegramResponse, test, validateAgents, windowAvatarPath, workspaceAvatarPath } = require('./routes-helpers.cjs');


test('a silent turn that drew nothing, a background turn whose reply stays here, a group turn and a follow-up each close or stay quiet', async (t) => {
  const crew = [{ id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/silent-turn-quiet' }]
    .map(normalizeAgent);
  const { call, ctx, base } = await boot(t, crew, {}, crew);
  const runtime = ctx.manager.runtime('local');
  const session = runtime.ensureLocalSession();
  const turn = (id) => ({
    version: 1,
    id,
    startedAt: '2026-11-10T04:00:37.000Z',
    durationMs: 43_000,
    incomplete: false,
    items: [{ type: 'tool', id: `${id}-tool`, name: 'read', status: 'done', startedAt: '2026-11-10T04:00:40.000Z' }],
  });
  const emptyTurn = {
    version: 1, id: 'turn-empty', startedAt: '2026-11-10T04:00:37.000Z', durationMs: 1_000, incomplete: false, items: [],
  };

  const first = await captureAgentEvents(base, 'local', 2, async () => {
    ctx.manager.emit('done', {
      agent: 'local', text: '', localSessionId: session, background: true, showReply: true,
      caller: 'lifetick', turn: emptyTurn,
    });
    ctx.manager.emit('done', {
      agent: 'local', text: '', localSessionId: session, background: true, showReply: false,
      caller: 'lifetick', turn: turn('turn-hidden'),
    });
    ctx.manager.emit('done', {
      agent: 'local', text: 'visible reply', localSessionId: session, background: true, showReply: true,
      caller: 'lifetick', turn: turn('turn-spoke'),
    });
  });
  assert.deepEqual(first.map(({ type, text, turn }) => ({ type, text, turn: turn?.id })), [
    { type: 'reply', text: '', turn: 'turn-hidden' },
    { type: 'reply', text: 'visible reply', turn: 'turn-spoke' },
  ]);

  const group = await captureAgentEvents(base, 'local', 4, async () => {
    ctx.manager.emit('done', {
      agent: 'local', text: '', localSessionId: session, group: true,
      caller: 'group', turn: turn('turn-group-quiet'),
    });
    ctx.manager.emit('done', {
      agent: 'local', text: '不回群', localSessionId: session, group: true,
      caller: 'group:app-followup', turn: turn('turn-group-silent'),
    });
    ctx.manager.emit('done', {
      agent: 'local', text: 'group words', localSessionId: session, group: true,
      caller: 'group', turn: turn('turn-group-spoke'),
    });
  });
  assert.deepEqual(group.map(({ type, text }) => ({ type, text })), [
    { type: 'reply', text: '' },
    { type: 'reply', text: '' },
    { type: 'reply', text: 'group words' },
    { type: 'flow', text: '这句回在群里了' },
  ]);

  const followup = await captureAgentEvents(base, 'local', 1, async () => {
    ctx.manager.emit('done', {
      agent: 'local', text: '', localSessionId: session, interjectionFollowup: true,
      caller: 'interjection', turn: turn('turn-followup'),
    });
  });
  assert.deepEqual(followup.map(({ type, text }) => ({ type, text })), [{ type: 'reply', text: '' }]);

  const history = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(session)}`,
  )).body.messages;
  // 没字的几轮一行都不留；那条 system 行是「这句话真回了群」的标记，只有说了话的群轮有一条。
  assert.deepEqual(history.filter(({ role }) => role !== 'system').map(({ role, content }) => ({ role, content })), [
    { role: 'assistant', content: 'visible reply' },
    { role: 'assistant', content: 'group words' },
  ]);
  assert.deepEqual(history.filter(({ role }) => role === 'system').map(({ content }) => content), [
    '这句回在群里了',
  ]);
});

test('Telegram pairing routes reuse the direct-message queue and expose no token', async (t) => {
  const localCrew = [{
    id: 'telegram', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-telegram-route',
  }].map(normalizeAgent);
  const telegram = new EventEmitter();
  telegram.available = true;
  telegram.current = { available: true, state: 'disconnected' };
  telegram.status = () => telegram.current;
  telegram.connect = async (id, token) => {
    assert.equal(id, 'telegram');
    assert.equal(token, 'route-secret-token');
    telegram.current = {
      available: true, state: 'connected', username: 'route_bot',
      url: 'https://t.me/route_bot', bound: false,
    };
    return telegram.current;
  };
  telegram.disconnect = () => {
    telegram.current = { available: true, state: 'disconnected' };
    return telegram.current;
  };
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  const { call, ctx, base } = await boot(t, localCrew, {}, localCrew, { telegram });
  const runtime = ctx.manager.runtime('telegram');
  runtime.send = (message, options) => {
    assert.equal(options.source, 'dm');
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    ctx.manager.emit('done', { agent: 'telegram', text: `answer:${message}`, localSessionId });
    return Promise.resolve({ text: `answer:${message}`, localSessionId });
  };

  assert.deepEqual((await call('GET', '/api/agents/telegram/telegram')).body,
    { available: true, state: 'disconnected' });
  const paired = await call('POST', '/api/agents/telegram/telegram', { token: 'route-secret-token' });
  assert.equal(paired.status, 200);
  assert.equal(JSON.stringify(paired.body).includes('route-secret-token'), false);

  const [replyEvent] = await captureAgentEvents(base, 'telegram', 1, async () => {
    telegram.emit('message', { agent: 'telegram', text: 'from phone', updateId: 17 });
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.deepEqual(replyEvent, { type: 'reply', text: 'answer:from phone', ts: replyEvent.ts });
  const history = (await call('GET', '/api/agent/telegram/history')).body.messages;
  assert.deepEqual(history.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: 'from phone' },
    { role: 'assistant', content: 'answer:from phone' },
  ]);
  assert.deepEqual(JSON.parse(history[0].metadata), {
    dm: true, source: 'telegram', telegramUpdateId: 17, inputAccepted: false,
    localSessionId: JSON.parse(history[1].metadata).localSessionId,
  });
  assert.deepEqual(sent, [{ id: 'telegram', text: 'answer:from phone' }]);
  ctx.manager.emit('done', { agent: 'telegram', text: 'group answer' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);

  assert.deepEqual((await call('DELETE', '/api/agents/telegram/telegram')).body,
    { available: true, state: 'disconnected' });
});

test('Telegram attachment events reuse DM storage, image delivery, file paths, and atomic limits', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-telegram-attachments-route-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const localCrew = [{
    id: 'telegram', transport: 'local', runner: 'claude', workDir,
  }].map(normalizeAgent);
  const telegram = new EventEmitter();
  telegram.available = true;
  telegram.status = () => ({ available: true, state: 'connected' });
  const sent = [];
  telegram.send = async (id, text, attachments) => {
    sent.push({ id, text, attachments });
    return true;
  };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const { call, ctx } = await boot(t, localCrew, {}, localCrew, { telegram });
  const runtime = ctx.manager.runtime('telegram');
  const turns = [];
  runtime.send = async (message, options) => {
    turns.push({ message, options });
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    return { text: '', localSessionId };
  };
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  telegram.emit('message', {
    agent: 'telegram', text: 'caption', updateId: 1,
    attachments: [{ name: 'phone.jpg', type: 'image/jpeg', data: png.toString('base64') }],
  });
  telegram.emit('message', {
    agent: 'telegram', text: '', updateId: 2,
    attachments: [{
      name: '../../report.pdf', type: 'application/pdf',
      data: Buffer.from('%PDF-1.7\nproof').toString('base64'),
    }],
  });
  await flushEventLoop();
  await flushEventLoop();

  assert.equal(turns.length, 2);
  assert.equal(turns[0].message, 'caption');
  assert.equal(turns[0].options.attachments.length, 1);
  assert.equal(turns[0].options.attachments[0].mimeType, 'image/png');
  assert.match(turns[1].message, /The user attached a file:/);
  assert.equal(Object.hasOwn(turns[1].options, 'attachments'), false);
  const history = (await call('GET', '/api/agent/telegram/history')).body.messages;
  assert.equal(history.length, 2);
  const metadata = history.map(row => JSON.parse(row.metadata));
  assert.equal(metadata[0].attachments[0].type, 'image/png');
  assert.equal(metadata[1].attachments[0].type, 'application/pdf');
  assert.equal(path.basename(metadata[1].attachments[0].path).includes('..'), false);
  assert.equal(fs.readFileSync(metadata[1].attachments[0].path, 'utf8'), '%PDF-1.7\nproof');

  telegram.emit('message', {
    agent: 'telegram', text: '', updateId: 3,
    attachments: Array.from({ length: DmAttachments.LIMITS.count + 1 }, (_, index) => ({
      name: `${index}.txt`, type: 'text/plain', data: Buffer.from('x').toString('base64'),
    })),
  });
  await flushEventLoop();
  assert.equal(turns.length, 2);
  assert.equal((await call('GET', '/api/agent/telegram/history')).body.messages.length, 2);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /没有收下/);
});

test('a first Telegram attachment save failure replies after binding without partial history', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-telegram-first-save-failure-'));
  const redirected = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-telegram-redirected-store-'));
  t.after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(redirected, { recursive: true, force: true });
  });
  fs.symlinkSync(redirected, path.join(workDir, '.mousecrew'), 'dir');
  const config = new TelegramConfig(path.join(workDir, 'telegram.json'));
  config.set('telegram', {
    token: 'first-save-failure-token', username: 'failure_bot', chatId: null, offset: null,
  });
  const polls = [];
  const sent = [];
  const telegram = new TelegramBotBridge({
    config,
    isWindow: () => true,
    retryMs: 1,
    fetchImpl: async (url, options) => {
      if (url.includes('/file/bot')) {
        return { ok: true, arrayBuffer: async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) };
      }
      const method = url.split('/').at(-1);
      if (method === 'getFile') return telegramResponse({ file_path: 'files/photo' });
      if (method === 'sendMessage') {
        sent.push(JSON.parse(options.body));
        return telegramResponse({ message_id: sent.length });
      }
      if (method === 'getUpdates') {
        return new Promise((resolve) => {
          polls.push(resolve);
          options.signal.addEventListener('abort', () => resolve(telegramResponse([])), { once: true });
        });
      }
      throw new Error(`unexpected Telegram method ${method}`);
    },
  });
  t.after(() => telegram.destroy());
  const localCrew = [{
    id: 'telegram', transport: 'local', runner: 'claude', workDir,
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, localCrew, {}, localCrew, { telegram });
  const received = [];
  const runtime = ctx.manager.runtime('telegram');
  runtime.send = async (message, options) => {
    received.push(message);
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    return { text: '', localSessionId };
  };
  telegram.start();
  while (!polls.length) await flushEventLoop();
  polls.shift()(telegramResponse([
    {
      update_id: 1,
      message: {
        message_id: 11, chat: { id: 42, type: 'private' },
        photo: [{ file_id: 'photo', file_size: 8 }],
      },
    },
    { update_id: 2, message: { message_id: 12, chat: { id: 42, type: 'private' }, text: 'after' } },
  ]));
  await flushEventLoop();
  await flushEventLoop();
  await flushEventLoop();

  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /附件保存失败/);
  assert.deepEqual(received, ['after']);
  assert.deepEqual(config.get('telegram'), {
    token: 'first-save-failure-token', username: 'failure_bot', chatId: 42, offset: 3,
  });
  const history = (await call('GET', '/api/agent/telegram/history')).body.messages;
  assert.deepEqual(history.map(({ content }) => content), ['after']);
});

test('standalone and non-local windows cannot enable Telegram pairing', async (t) => {
  const local = normalizeAgent({
    id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-telegram-disabled',
  });
  const { call } = await boot(t, [local, ...CREW]);
  const disabled = await call('GET', '/api/agents/local/telegram');
  assert.equal(disabled.status, 404);
  assert.equal(disabled.body.code, 'telegram_unavailable');
  const terminal = await call('GET', '/api/agents/backend/telegram');
  assert.equal(terminal.status, 409);
  assert.equal(terminal.body.code, 'window_not_local');
});

test('session adoption switches an existing session directly', async (t) => {
  const crew = [
    {
      id: 'claude-seat', transport: 'local', runner: 'claude',
      workDir: path.join(os.tmpdir(), 'mousecrew-adopt-claude'),
    },
  ].map(normalizeAgent);
  const { call, ctx } = await boot(t, crew);

  const direct = await call('POST', '/api/agents/claude-seat/session/adopt', {
    sessionId: 'web-import', title: 'Web import', runner: 'claude',
  });
  assert.deepEqual(direct, { status: 200, body: { ok: true } });
  const directSessions = (await call('GET', '/api/agents/claude-seat/sessions')).body;
  assert.equal(directSessions.current, 'web-import');
  assert.deepEqual(
    directSessions.sessions.map(({ sessionId, title, runner }) => ({ sessionId, title, runner })),
    [{ sessionId: 'web-import', title: 'Web import', runner: 'claude' }],
  );

  const mismatch = await call('POST', '/api/agents/claude-seat/session/adopt', {
    sessionId: 'wrong-runner', title: 'Wrong', runner: 'pi',
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, 'session_runner_mismatch');

  const claude = ctx.manager.runtime('claude-seat');
  claude.state = 'busy';
  const busy = await call('POST', '/api/agents/claude-seat/session/adopt', {
    sessionId: 'busy-import', title: 'Busy', runner: 'claude',
  });
  assert.equal(busy.status, 409);
  assert.equal(claude.sessions.some((entry) => entry.sessionId === 'busy-import'), false);
  claude.state = 'stopped';
});

test('workspace APIs allow companion mains while other workspaces keep one main', async (t) => {
  const workspaces = [
    { id: 'companion', displayName: 'Companion', workDir: '/tmp/mousecrew-companion-workspace', companion: true },
    { id: 'empty', displayName: 'Empty', workDir: '/tmp/mousecrew-empty-workspace' },
  ];
  const { call, ctx, agentsFile } = await boot(t, [], {}, { workspaces, agents: [] });
  const initial = await call('GET', '/api/workspaces');
  assert.deepEqual(initial.body.workspaces.map(({ id, windows }) => ({ id, windows })), [
    { id: 'companion', windows: [] }, { id: 'empty', windows: [] },
  ]);
  assertHealth((await call('GET', '/healthz')).body, {
    ok: true, agents: 0, version: ROOT_VERSION, protocol: 1, capabilities: HEALTH_CAPABILITIES,
  });
  const emptyMention = await call('POST', '/api/group/chat', { message: '@Empty hello' });
  assert.deepEqual(emptyMention.body.mentions, []);
  const emptyHistory = await call('GET', '/api/group/history');
  assert.equal(emptyHistory.body.messages.at(-1).content, 'The Empty workspace does not have any windows yet.');
  const invalidPermissions = await call('POST', '/api/workspaces/companion/windows', {
    displayName: 'Invalid permissions', runner: 'claude', permissions: 'sometimes',
  });
  assert.equal(invalidPermissions.status, 400);
  assert.equal(invalidPermissions.body.code, 'invalid_mouse_config');
  const invalidMode = await call('POST', '/api/workspaces/companion/windows', {
    displayName: 'Invalid mode', runner: 'claude', compactKind: null,
  });
  assert.equal(invalidMode.status, 400);
  assert.match(invalidMode.body.details.join(' '), /compactKind/);

  const first = await call('POST', '/api/workspaces/companion/windows', {
    displayName: 'Same', runner: 'claude', model: 'claude-a', permissions: 'never',
    localMcp: false, kimiCu: false,
  });
  assert.equal(first.status, 201);
  const second = await call('POST', '/api/workspaces/companion/windows', {
    displayName: 'Same', runner: 'pi', pi: { provider: 'provider-a', model: 'pi-a' },
  });
  assert.equal(second.status, 201);
  assert.equal(ctx.workspace.get(first.body.id).id, first.body.id);
  assertHealth((await call('GET', '/healthz')).body, {
    ok: true, agents: 2, version: ROOT_VERSION, protocol: 1, capabilities: HEALTH_CAPABILITIES,
  });

  const pi = await call('POST', '/api/workspaces/empty/windows', {
    displayName: 'Pi', runner: 'pi', pi: { provider: 'provider-a', model: 'pi-a' }, compactKind: 'work-companion',
  });
  assert.equal(pi.status, 201);
  const secondOther = await call('POST', '/api/workspaces/empty/windows', { displayName: 'Denied', runner: 'claude' });
  assert.equal(secondOther.status, 409);
  assert.equal(secondOther.body.code, 'main_window_exists');
  assertHealth((await call('GET', '/healthz')).body, {
    ok: true, agents: 3, version: ROOT_VERSION, protocol: 1, capabilities: HEALTH_CAPABILITIES,
  });
  const persisted = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.equal(persisted.agents.length, 3);
  assert.deepEqual(persisted.agents.map(({ workspace }) => workspace), ['companion', 'companion', 'empty']);
  assert.deepEqual(persisted.agents.map(({ compactKind }) => compactKind), ['work-companion', 'work-companion', 'work-companion']);
  assert.equal((await call('GET', `/api/agents/${pi.body.id}/seat`)).body.compactKind, 'work-companion');
  assert.equal(persisted.agents[0].permissions, 'never');
  assert.equal(Object.hasOwn(persisted.agents[0], 'localMcp'), false, '开窗口收到 localMcp 不报也不写');
  assert.equal(persisted.agents[0].kimiCu, false);
  assert.equal(
    persisted.agents[2].pi.sessionDir,
    path.join(workspaces[1].workDir, '.mousecrew', 'sessions', pi.body.id),
  );
});

test('LoginService only sets handoff mode when creating an unlocked main window', async t => {
  const LoginService = require('../src/lib/LoginService');
  const lockedMouse = { runner: 'claude', displayName: 'Locked mouse' };
  const workspaces = ['desk', 'locked'].map(id => ({ id, displayName: id,
    workDir: path.resolve(os.tmpdir(), `mou865-login-${id}`), ...(id === 'locked' ? { mouse: lockedMouse } : {}) }));
  const { call, agentsFile } = await boot(t, [], {}, { workspaces, agents: [] });
  const service = new LoginService({
    pi: { login: async () => ({ runner: 'pi', pi: { provider: 'example', model: 'fixture' } }) },
    claude: {}, acp: { kiro: {} }, connection: () => ({ baseUrl: 'http://fixture.local', token: 'fixture' }),
    fetchImpl: async (url, opts) => {
      const result = await call(opts.method || 'GET', new URL(url).pathname, opts.body && JSON.parse(opts.body));
      return new Response(JSON.stringify(result.body), { status: result.status });
    },
  });
  t.after(() => service.destroy());
  const args = { workspaceId: 'desk', displayName: 'Desk', provider: 'example', authType: 'api_key', compactKind: 'work-companion' };
  for (const bad of [{ ...args, windowId: 'existing' }, { ...args, topic: 'side' },
    { ...args, keyOnly: true }, { ...args, workspaceId: 'locked' }]) {
    await assert.rejects(service.startLogin(bad), /new unlocked main window/);
  }
  await assert.rejects(service.startLogin({ ...args, compactKind: [] }), { name: 'TypeError', code: 'invalid_compact_kind' });
  let complete;
  const done = new Promise(resolve => { complete = resolve; });
  service.onEvent(event => { if (['login_completed', 'login_error', 'login_cancelled'].includes(event.type)) complete(event); });
  await service.startLogin(args);
  const outcome = await done;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  const persisted = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(a => a.id === outcome.windowId);
  assert.equal(persisted.compactKind, 'work-companion');
});

test('a legacy same-name two-window roster keeps group, DM, and recency routing', async (t) => {
  const ordinary = LEGACY_SIDE_BASELINE.ordinaryWindows;
  const [firstId, secondId] = ordinary.ids;
  const workspaces = [{
    id: ordinary.workspace, displayName: 'Companion', workDir: '/tmp/mousecrew-legacy-two-window',
  }];
  const raw = [
    { id: firstId, displayName: 'Same', workspace: ordinary.workspace, transport: 'local', runner: 'claude',
      model: 'claude-a', permissions: 'never', localMcp: false, kimiCu: false,
      workDir: workspaces[0].workDir },
    { id: secondId, displayName: 'Same', workspace: ordinary.workspace, transport: 'local', runner: 'pi',
      workDir: workspaces[0].workDir,
      pi: { provider: 'provider-a', model: 'pi-a', sessionDir: '/tmp/mousecrew-legacy-two-window/pi',
        extensions: [], args: [] } },
  ];
  const { call, ctx } = await boot(t, raw.map((row) => normalizeAgent(row, workspaces)),
    { workspaces }, { workspaces, agents: raw });
  assertHealth((await call('GET', '/healthz')).body, {
    ok: true, agents: 2, version: ROOT_VERSION, protocol: 1, capabilities: HEALTH_CAPABILITIES,
  });
  const sent = [];
  const runtimeFor = ctx.manager.runtime.bind(ctx.manager);
  ctx.manager.runtime = (id) => {
    const runtime = runtimeFor(id);
    runtime.send = async () => { sent.push(id); return { text: '', skipped: 'stale' }; };
    return runtime;
  };
  assert.deepEqual(
    (await call('POST', '/api/group/chat', { message: '@Same fallback' })).body.mentions,
    [ordinary.fallback],
  );
  ctx.store.msg.insert.run(`dm-${secondId}`, 'user', 'recent direct', '2026-01-02T00:00:00.000Z', '{}');
  assert.deepEqual(
    (await call('POST', '/api/group/chat', { message: '@Same direct' })).body.mentions,
    [ordinary.directRecent],
  );
  const updated = await call('PUT', `/api/agents/${firstId}/mouse`, {
    runner: 'claude', model: 'claude-b',
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  await call('POST', '/api/group/post', { sender: firstId, content: 'recent group speaker' });
  const speakerMessage = (await call('GET', '/api/group/history')).body.messages.at(-1);
  assert.equal(JSON.parse(speakerMessage.metadata).model, 'claude-b');
  const afterTarget = Date.now() + 60_000;
  for (let index = 0; index < 201; index += 1) {
    ctx.store.msg.insert.run('group', 'user', `unrelated ${index}`,
      new Date(afterTarget + index).toISOString(), JSON.stringify({ sender: 'human' }));
  }
  assert.deepEqual(
    (await call('POST', '/api/group/chat', { message: '@Same group' })).body.mentions,
    [ordinary.groupRecent],
  );
  assert.deepEqual(sent.slice(0, 3), [ordinary.fallback, ordinary.directRecent, ordinary.groupRecent]);
});

test('a locked workspace owns one mouse, ignores create overrides, and survives archive and recreate', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-locked-workspace-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{
    id: 'frontend', displayName: 'Frontend', workDir,
    mouse: {
      displayName: '潮', runner: 'pi', permissions: 'never', localMcp: false,
      kimiCu: false, wakeItems: [], autoWash: { enabled: true, by: 'compactions', limit: 3 },
      pi: { provider: 'openai-codex', model: 'gpt-6-astra', extensions: [], args: [] },
    },
  }];
  const { call, ctx, agentsFile } = await boot(t, [], {}, { workspaces, agents: [] });

  const initial = (await call('GET', '/api/workspaces')).body.workspaces[0];
  assert.equal(initial.lockedMouse, '潮');
  assert.equal('mouse' in initial, false);
  const created = await call('POST', '/api/workspaces/frontend/windows', {
    displayName: 'Not 潮', runner: 'claude', model: 'ignored-model', permissions: 'ask',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const seat = (await call('GET', `/api/agents/${id}/seat`)).body;
  assert.equal(seat.displayName, '潮');
  assert.equal(seat.runner, 'pi');
  assert.equal(seat.permissions, 'never');
  assert.equal(seat.pi.model, 'gpt-6-astra');
  assert.equal(seat.pi.sessionDir, path.join(workDir, '.mousecrew', 'sessions', id));
  assert.deepEqual(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0], {
    id, aliases: [], workspace: 'frontend',
  });

  const occupied = await call('POST', '/api/workspaces/frontend/windows', {});
  assert.equal(occupied.status, 409);
  assert.equal(occupied.body.error, '这个工作区已经有潮了');
  assert.equal((await call('PATCH', `/api/agents/${id}`, { displayName: '潮鼠' })).status, 200);
  const autoWash = { enabled: true, by: 'compactions', limit: 37 };
  assert.equal((await call('PATCH', `/api/agents/${id}/settings`, { autoWash, idleShutdown: false })).status, 200);
  const saved = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.equal(saved.workspaces[0].mouse.displayName, '潮鼠');
  assert.deepEqual(saved.workspaces[0].mouse.autoWash, autoWash);
  assert.equal(saved.workspaces[0].mouse.idleShutdown, false);
  assert.deepEqual(saved.agents[0], { id, aliases: [], workspace: 'frontend' });
  assert.equal(ctx.manager.get(id).displayName, '潮鼠');
  assert.equal((await call('GET', '/api/workspaces')).body.workspaces[0].lockedMouse, '潮鼠');

  assert.equal((await call('POST', `/api/agents/${id}/archive`, {})).status, 200);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces[0].windows, []);
  const recreated = await call('POST', '/api/workspaces/frontend/windows', {
    runner: 'claude', model: 'still-ignored',
  });
  assert.equal(recreated.status, 201, JSON.stringify(recreated.body));
  const restored = (await call('GET', `/api/agents/${recreated.body.id}/seat`)).body;
  assert.equal(restored.runner, 'pi');
  assert.equal(restored.displayName, '潮鼠');
  assert.deepEqual(restored.autoWash, autoWash);
  assert.equal(restored.idleShutdown, false);
  assert.equal(restored.pi.sessionDir, path.join(workDir, '.mousecrew', 'sessions', recreated.body.id));
});

test('a locked workspace keeps wake memory across Pi and Claude and rejects unsupported runners', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-locked-brain-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const wakeItems = [{ name: 'identity', mode: 'file', path: '/tmp/identity.md', maxBytes: 1000 }];
  const workspaces = [{
    id: 'frontend', displayName: 'Frontend', workDir,
    mouse: {
      displayName: '潮', runner: 'pi', permissions: 'never', localMcp: false,
      kimiCu: false, compactKind: 'work', autoCompact: false, wakeItems,
      autoWash: { enabled: true, by: 'compactions', limit: 3 },
      pi: { provider: 'openai-codex', model: 'gpt-6-astra', extensions: [], args: [] },
    },
  }];
  const { call, ctx, agentsFile } = await boot(t, [], {}, { workspaces, agents: [] });
  const created = await call('POST', '/api/workspaces/frontend/windows', {});
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;

  const kimi = await call('PUT', `/api/agents/${id}/mouse`, {
    runner: 'pi', permissions: 'ask', workDir: '/tmp/ignored-persona-folder',
    model: 'k3', effort: 'high', extraArgs: ['--example'],
    pi: { provider: 'kimi-coding', model: 'k3' },
  });
  assert.equal(kimi.status, 200, JSON.stringify(kimi.body));
  let saved = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.deepEqual(saved.agents[0], { id, aliases: [], workspace: 'frontend' });
  assert.equal(saved.workspaces[0].mouse.displayName, '潮');
  assert.equal(saved.workspaces[0].mouse.permissions, 'never');
  assert.equal(Object.hasOwn(saved.workspaces[0].mouse, 'workDir'), false);
  assert.deepEqual(saved.workspaces[0].mouse.wakeItems, wakeItems);
  assert.deepEqual(saved.workspaces[0].mouse.autoWash, { enabled: true, by: 'compactions', limit: 3 });
  assert.equal(saved.workspaces[0].mouse.pi.provider, 'kimi-coding');
  assert.equal(saved.workspaces[0].mouse.pi.model, 'k3');
  assert.equal(Object.hasOwn(saved.workspaces[0].mouse.pi, 'sessionDir'), false);
  let seat = (await call('GET', `/api/agents/${id}/seat`)).body;
  assert.equal(seat.displayName, '潮');
  assert.equal(seat.permissions, 'never');
  assert.equal(seat.workDir, workDir);
  assert.equal(seat.pi.provider, 'kimi-coding');
  assert.equal(seat.pi.model, 'k3');
  assert.deepEqual(seat.wakeItems, wakeItems);

  const tokenRule = { enabled: true, by: 'tokens', limit: 321_000 };
  assert.equal((await call('PATCH', `/api/agents/${id}/settings`, { autoWash: tokenRule })).status, 200);
  assert.equal((await call('PUT', `/api/agents/${id}/mouse`, {
    runner: 'pi', pi: { provider: 'openai-codex', model: 'gpt-next' },
  })).status, 200);
  seat = (await call('GET', `/api/agents/${id}/seat`)).body;
  assert.deepEqual(seat.autoWash, tokenRule);
  assert.equal(seat.autoWashActive, false);

  const claude = await call('PUT', `/api/agents/${id}/mouse`, { runner: 'claude', permissions: 'ask' });
  assert.equal(claude.status, 200, JSON.stringify(claude.body));
  seat = (await call('GET', `/api/agents/${id}/seat`)).body;
  assert.equal(seat.runner, 'claude');
  assert.deepEqual(seat.wakeItems, wakeItems);

  const beforeRejected = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  const rejected = await call('PUT', `/api/agents/${id}/mouse`, {
    runner: 'exec', exec: { command: 'cat' },
  });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /runner must be one of/);
  assert.deepEqual(JSON.parse(fs.readFileSync(agentsFile, 'utf8')), beforeRejected);

  assert.equal((await call('PATCH', `/api/agents/${id}/settings`, { wakeItems: [] })).status, 200);
  seat = (await call('GET', `/api/agents/${id}/seat`)).body;
  assert.equal(seat.runner, 'claude');
  assert.equal(seat.displayName, '潮');
  assert.equal(seat.permissions, 'never');
  assert.deepEqual(seat.autoWash, { ...tokenRule, limit: 150000 });
  assert.equal(seat.autoWashActive, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0], {
    id, aliases: [], workspace: 'frontend',
  });
  assert.equal(ctx.manager.get(id).runner, 'claude');

  assert.equal((await call('POST', `/api/agents/${id}/archive`, {})).status, 200);
  const recreated = await call('POST', '/api/workspaces/frontend/windows', {});
  assert.equal(recreated.status, 201, JSON.stringify(recreated.body));
  const restored = (await call('GET', `/api/agents/${recreated.body.id}/seat`)).body;
  assert.equal(restored.runner, 'claude');
  assert.equal(restored.displayName, '潮');
  assert.deepEqual(restored.autoWash, { ...tokenRule, limit: 150000 });
});

test('App MCP context survives every live window configuration path for both runners', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-browser-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, 'browser-auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'runtime-browser-token' }), { mode: 0o600 });
  const browserMcp = { url: 'http://127.0.0.1:4567/mcp/browser', tokenFile };
  const imageMcp = { url: 'http://127.0.0.1:4567/mcp/image', tokenFile };
  const replyAttachmentMcp = { url: 'http://127.0.0.1:4567/mcp/reply-attachment', tokenFile };
  const crewMcp = { url: 'http://127.0.0.1:4567/mcp/crew', tokenFile };
  const todoMcp = { url: 'http://127.0.0.1:4567/mcp/todo', tokenFile };
  const workspaces = [
    { id: 'desk', displayName: 'Desk', workDir: path.join(root, 'desk') },
    { id: 'desk-claude', displayName: 'Desk Claude', workDir: path.join(root, 'desk-claude') },
    { id: 'desk-pi', displayName: 'Desk Pi', workDir: path.join(root, 'desk-pi') },
  ];
  const roster = [{
    id: 'mouse', displayName: 'Mouse', workspace: 'desk', transport: 'local', runner: 'claude',
  }];
  const crew = roster.map((agent) => normalizeAgent(
    agent, workspaces, { browserMcp, imageMcp, replyAttachmentMcp, crewMcp, todoMcp },
  ));
  const { call, ctx } = await boot(
    t, crew, { browserMcp, imageMcp, replyAttachmentMcp, crewMcp, todoMcp }, { workspaces, agents: roster },
  );
  const kimiCu = { status: () => ({ installed: false }), inAccountHome: () => true };

  function assertInjected(id, runner) {
    const cfg = ctx.manager.get(id);
    assert.deepEqual(cfg.browserMcp, browserMcp);
    assert.deepEqual(cfg.imageMcp, imageMcp);
    assert.deepEqual(cfg.replyAttachmentMcp, replyAttachmentMcp);
    assert.deepEqual(cfg.crewMcp, crewMcp);
    assert.deepEqual(cfg.todoMcp, todoMcp);
    const materializer = new McpConfig(cfg, {
      kimiCu,
      processAccess: {
        token: 'route-scoped-token',
        configDirectory: path.join(root, 'mcp', `${id}-${runner}`),
      },
    });
    if (runner === 'claude') {
      const args = materializer.claude().args;
      const file = args[args.indexOf('--mcp-config') + 1];
      const generated = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(generated.mcpServers.mousecrew_browser.type, 'http');
      assert.equal(generated.mcpServers.mousecrew_image.type, 'http');
      assert.equal(generated.mcpServers.mousecrew_reply_attachment.type, 'http');
      assert.equal(generated.mcpServers.mousecrew_crew.type, 'http');
      assert.equal(generated.mcpServers.mousecrew_todo.type, 'http');
    } else {
      const generated = JSON.parse(fs.readFileSync(materializer.pi().path, 'utf8'));
      assert.equal(generated.mcpServers.mousecrew_browser.type, 'http');
      assert.equal(generated.mcpServers.mousecrew_image.type, 'http');
      assert.equal(generated.mcpServers.mousecrew_reply_attachment.type, 'http');
      assert.equal(generated.mcpServers.mousecrew_crew.type, 'http');
      assert.equal(generated.mcpServers.mousecrew_todo.type, 'http');
    }
  }

  assert.equal((await call('PATCH', '/api/agents/mouse', { displayName: 'Claude Mouse' })).status, 200);
  assert.equal((await call('PATCH', '/api/agents/mouse/settings', { permissions: 'never' })).status, 200);
  assertInjected('mouse', 'claude');

  assert.equal((await call('PUT', '/api/agents/mouse/mouse', {
    runner: 'pi', pi: { provider: 'provider-a', model: 'model-a' },
  })).status, 200);
  assert.equal((await call('PATCH', '/api/agents/mouse', { displayName: 'Pi Mouse' })).status, 200);
  assert.equal((await call('PATCH', '/api/agents/mouse/settings', { kimiCu: false })).status, 200);
  assertInjected('mouse', 'pi');

  assert.equal((await call('PUT', '/api/agents/mouse/mouse', { runner: 'claude' })).status, 200);
  assertInjected('mouse', 'claude');

  const claude = await call('POST', '/api/workspaces/desk-claude/windows', {
    displayName: 'New Claude', runner: 'claude',
  });
  const pi = await call('POST', '/api/workspaces/desk-pi/windows', {
    displayName: 'New Pi', runner: 'pi', pi: { provider: 'provider-a', model: 'model-a' },
  });
  assert.equal(claude.status, 201);
  assert.equal(pi.status, 201);
  assertInjected(claude.body.id, 'claude');
  assertInjected(pi.body.id, 'pi');
});

test('workspace APIs treat object prototype names as data before publishing the roster', async (t) => {
  const workspaces = [
    { id: 'desk-constructor', displayName: 'Desk Constructor', workDir: '/tmp/mousecrew-prototype-constructor' },
    { id: 'desk-proto', displayName: 'Desk Proto', workDir: '/tmp/mousecrew-prototype-proto' },
  ];
  const { call, ctx, agentsFile } = await boot(t, [], {}, { workspaces, agents: [] });
  const created = new Map();

  for (const [workspaceId, displayName] of [
    ['desk-constructor', 'constructor'], ['desk-proto', '__proto__'],
  ]) {
    const response = await call('POST', `/api/workspaces/${workspaceId}/windows`, {
      displayName, runner: 'claude',
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    created.set(displayName, response.body.id);
    assert.equal(ctx.manager.get(response.body.id).displayName, displayName);
    assert.equal(ctx.workspace.get(response.body.id).displayName, displayName);
    const assigned = await call('POST', '/api/orders', {
      title: `${displayName} work`, assignee: response.body.id, repo: 'app', actor: 'human',
    });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  }

  ctx.manager.runtime = () => ({
    send: async () => ({ text: '', skipped: 'stale' }),
  });
  for (const [displayName, id] of created) {
    const mentioned = await call('POST', '/api/group/chat', { message: `@${displayName} hello` });
    assert.deepEqual(mentioned.body.mentions, [id]);
  }

  const stored = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
  const reloaded = buildIdentity(stored.agents.map((agent) => (
    normalizeAgent(agent, stored.workspaces)
  )));
  for (const [displayName, id] of created) {
    assert.deepEqual(reloaded.computeMentionTargets(`@${displayName} hello`, 'human'), [id]);
  }
});

test('window rename refreshes mentions without replacing its runtime and rejects cross-workspace names', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-window-rename-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [
    { id: 'left', displayName: 'Left', workDir: path.join(root, 'left') },
    { id: 'right', displayName: 'Right', workDir: path.join(root, 'right') },
  ];
  const roster = [
    {
      id: 'one', displayName: 'Old Name', aliases: ['Old Name', 'One Alias'],
      workspace: 'left', transport: 'local', runner: 'claude',
    },
    { id: 'two', displayName: 'Taken', workspace: 'right', transport: 'local', runner: 'claude' },
  ];
  const crew = roster.map((agent) => normalizeAgent(agent, workspaces));
  const { call, ctx, agentsFile } = await boot(t, crew, {}, { workspaces, agents: roster });
  const runtime = ctx.manager.runtime('one');

  const renamed = await call('PATCH', '/api/agents/one', { displayName: 'New Name' });
  assert.deepEqual(renamed, { status: 200, body: { id: 'one', displayName: 'New Name' } });
  assert.equal(ctx.manager.runtime('one'), runtime);
  assert.equal(ctx.manager.get('one').workDir, path.join(root, 'left'));
  assert.deepEqual(ctx.identity.computeMentionTargets('@New Name hello', 'human'), ['one']);
  assert.deepEqual(ctx.identity.computeMentionTargets('@Old Name hello', 'human'), []);
  assert.deepEqual(ctx.identity.computeMentionTargets('@One Alias hello', 'human'), ['one']);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].displayName, 'New Name');

  const rejected = await call('PATCH', '/api/agents/one', { displayName: 'Taken' });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.details.join('\n'), /claimed by both/);
  assert.equal(ctx.manager.get('one').displayName, 'New Name');
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].displayName, 'New Name');
});

test('window avatars enforce PNG limits, require auth, and replace atomically', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-window-avatar-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const roster = [{
    id: 'portrait', displayName: 'Portrait', transport: 'local', runner: 'claude', workDir,
  }];
  const { call, base } = await boot(t, roster.map(normalizeAgent), {}, roster);
  const target = windowAvatarPath(workDir, 'portrait');
  const first = png(512, 512);
  const second = png(128, 256);
  const initialStatus = (await call('GET', '/api/agents/status')).body.portrait;
  assert.equal(initialStatus.avatarRevision, null);

  assert.equal((await bytesCall(base, 'PUT', '/api/agents/portrait/avatar', Buffer.from('no'))).status, 400);
  assert.equal((await bytesCall(base, 'PUT', '/api/agents/portrait/avatar', png(1025, 1))).status, 400);
  assert.equal((await bytesCall(
    base, 'PUT', '/api/agents/portrait/avatar', png(1, 1, 1024 * 1024),
  )).status, 400);

  assert.equal((await bytesCall(base, 'PUT', '/api/agents/portrait/avatar', first)).status, 200);
  assert.deepEqual(fs.readFileSync(target), first);
  const firstRevision = (await call('GET', '/api/agents/status')).body.portrait.avatarRevision;
  assert.match(firstRevision, /^[0-9a-f]{64}$/);
  assert.equal((await call('GET', '/api/agents/portrait/status')).body.avatarRevision, firstRevision);
  assert.equal((await call('GET', '/api/agents/status')).body.portrait.avatarRevision, firstRevision);
  assert.equal((await bytesCall(base, 'GET', '/api/agents/portrait/avatar', undefined, null)).status, 401);
  const read = await bytesCall(base, 'GET', '/api/agents/portrait/avatar');
  assert.equal(read.status, 200);
  assert.deepEqual(read.bytes, first);

  assert.equal((await bytesCall(base, 'PUT', '/api/agents/portrait/avatar', second)).status, 200);
  assert.deepEqual(fs.readFileSync(target), second);
  const secondRevision = (await call('GET', '/api/agents/status')).body.portrait.avatarRevision;
  assert.notEqual(secondRevision, firstRevision);
  assert.equal((await call('DELETE', '/api/agents/portrait/avatar')).status, 204);
  assert.equal(fs.existsSync(target), false);
  assert.equal((await call('GET', '/api/agents/status')).body.portrait.avatarRevision, null);
  assert.equal((await call('GET', '/api/agents/portrait/avatar')).status, 404);
});

test('window avatar routes reject non-local windows', async (t) => {
  const roster = [{
    id: 'terminal', displayName: 'Terminal', transport: 'terminal', terminal: { adapter: 'none' },
  }];
  const { call, base } = await boot(t, roster.map(normalizeAgent), {}, roster);

  const read = await bytesCall(base, 'GET', '/api/agents/terminal/avatar');
  assert.equal(read.status, 409);
  assert.equal(read.body.code, 'window_not_local');
  const write = await bytesCall(base, 'PUT', '/api/agents/terminal/avatar', png(1, 1));
  assert.equal(write.status, 409);
  assert.equal(write.body.code, 'window_not_local');
  const remove = await call('DELETE', '/api/agents/terminal/avatar');
  assert.equal(remove.status, 409);
  assert.equal(remove.body.code, 'window_not_local');
});

test('a refused avatar write leaves one line in the server logbook', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-avatar-log-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-avatar-log-elsewhere-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const roster = [{
    id: 'portrait', displayName: 'Portrait', transport: 'local', runner: 'claude', workDir,
  }];
  const { base, dir } = await boot(t, roster.map(normalizeAgent), {}, roster);
  fs.symlinkSync(elsewhere, path.join(workDir, '.mousecrew'), 'dir');

  const refused = await bytesCall(base, 'PUT', '/api/agents/portrait/avatar', png(1, 1));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'mousecrew_not_plain_directory');
  assert.equal(fs.readdirSync(elsewhere).length, 0);
  const lines = fs.readFileSync(path.join(dir, 'server-log.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line))
    .filter(line => line.kind === 'window-avatar');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'warn');
  assert.equal(lines[0].agent, 'portrait');
  assert.match(lines[0].text, /window avatar not saved/);
  assert.match(lines[0].text, /symbolic link/);
});

test('workspace settings share one avatar and rename only main windows still named after the mouse', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const legacyWorkspaceName = 'x'.repeat(65);
  const workspaces = [
    { id: 'one', displayName: 'One Space', workDir: path.join(root, 'one'),
      homeIdentity: { id: 'mouse-one', name: '旧鼠', aliases: ['旧'] } },
    { id: 'two', displayName: 'Two Space', workDir: path.join(root, 'two'),
      homeIdentity: { id: 'mouse-two', name: '别鼠', aliases: [] } },
    { id: 'locked', displayName: 'Locked Space', workDir: path.join(root, 'locked'),
      mouse: { displayName: '锁定鼠', runner: 'claude' } },
    { id: 'legacy', displayName: legacyWorkspaceName, workDir: path.join(root, 'legacy') },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const raw = [
    { id: 'one-main', displayName: '旧鼠', workspace: 'one' },
    { id: 'one-custom', displayName: '自定义主窗', workspace: 'one' },
    { id: 'one-side', displayName: '旧鼠 · 线', workspace: 'one', workDir: path.join(root, 'override'),
      side: { parent: 'one-main', branch: '支', parentThread: '线', collected: false } },
    { id: 'two-main', displayName: '别鼠', workspace: 'two' },
    { id: 'legacy-main', displayName: '自定义旧主窗', workspace: 'legacy' },
  ].map(row => ({ ...row, transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }));
  const { call, base, ctx, agentsFile } = await boot(t,
    raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  const first = png(48, 48);
  const second = png(64, 64);
  const stableStatus = row => ({ ...row, quota: { ...row.quota, now: null } });
  const otherWorkspaceStatus = stableStatus((await call('GET', '/api/agents/status')).body['two-main']);
  assert.equal((await bytesCall(base, 'PUT', '/api/agents/one-side/avatar', first)).status, 200);
  assert.deepEqual((await bytesCall(base, 'GET', '/api/agents/one-main/avatar')).bytes, first);
  assert.deepEqual((await bytesCall(base, 'GET', '/api/agents/one-custom/avatar')).bytes, first);
  assert.deepEqual(fs.readFileSync(workspaceAvatarPath(workspaces[0].workDir)), first);
  assert.equal(fs.existsSync(workspaceAvatarPath(path.join(root, 'override'))), false);
  assert.equal(fs.existsSync(windowAvatarPath(workspaces[0].workDir, 'one-side')), false);
  let status = (await call('GET', '/api/agents/status')).body;
  assert.equal(status['one-main'].avatarRevision, status['one-side'].avatarRevision);
  assert.equal(status['one-custom'].avatarRevision, status['one-side'].avatarRevision);
  assert.match(status['one-main'].avatarRevision, /^[0-9a-f]{64}$/);
  assert.deepEqual(stableStatus(status['two-main']), otherWorkspaceStatus);
  assert.equal((await bytesCall(base, 'PUT', '/api/agents/one-main/avatar', second)).status, 200);
  assert.deepEqual((await bytesCall(base, 'GET', '/api/agents/one-side/avatar')).bytes, second);
  assert.equal((await call('DELETE', '/api/agents/one-custom/avatar')).status, 204);
  status = (await call('GET', '/api/agents/status')).body;
  assert.equal(status['one-main'].avatarRevision, null);
  assert.equal(status['one-side'].avatarRevision, null);
  assert.deepEqual(stableStatus(status['two-main']), otherWorkspaceStatus);

  const renamed = await call('PATCH', '/api/workspaces/one', {
    displayName: '新工作区', mouseName: '新鼠',
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.workspace.displayName, '新工作区');
  assert.equal(renamed.body.workspace.mouseName, '新鼠');
  const stored = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  const one = stored.workspaces.find(item => item.id === 'one');
  const two = stored.workspaces.find(item => item.id === 'two');
  assert.equal(one.mouseName, '新鼠');
  assert.equal(one.homeIdentity.name, '新鼠');
  assert.equal(two.displayName, 'Two Space');
  assert.equal(two.homeIdentity.name, '别鼠');
  assert.equal(stored.agents.find(item => item.id === 'one-main').displayName, '新鼠');
  assert.equal(stored.agents.find(item => item.id === 'one-custom').displayName, '自定义主窗');
  assert.equal(stored.agents.find(item => item.id === 'one-side').displayName, '旧鼠 · 线');
  for (const id of ['one-main', 'one-custom', 'one-side']) assert.equal(ctx.manager.get(id).mouseName, '新鼠');
  assert.equal(ctx.manager.get('one-main').displayName, '新鼠');
  assert.equal(ctx.manager.get('one-custom').displayName, '自定义主窗');
  assert.equal(ctx.manager.get('one-side').displayName, '旧鼠 · 线');
  assert.deepEqual(ctx.identity.computeMentionTargets('@新鼠 你好', 'human'), ['one-main']);
  const settingsFirst = await call('PATCH', '/api/agents/one-main/settings', {
    homeIdentity: { id: 'mouse-one', name: '设置先', aliases: ['旧'] },
  });
  assert.equal(settingsFirst.status, 200, JSON.stringify(settingsFirst.body));
  let storedOne = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces.find(item => item.id === 'one');
  assert.equal(storedOne.mouseName, '设置先');
  assert.equal(storedOne.homeIdentity.name, '设置先');
  assert.equal((await call('PATCH', '/api/workspaces/one', { mouseName: '工作区后' })).status, 200);
  storedOne = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces.find(item => item.id === 'one');
  assert.equal(storedOne.mouseName, '工作区后');
  assert.equal(storedOne.homeIdentity.name, '工作区后');
  assert.equal((await call('PATCH', '/api/workspaces/one', { mouseName: '工作区先' })).status, 200);
  const settingsLast = await call('PATCH', '/api/agents/one-main/settings', {
    homeIdentity: { id: 'mouse-one', name: '设置后', aliases: ['旧'] },
  });
  assert.equal(settingsLast.status, 200, JSON.stringify(settingsLast.body));
  storedOne = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces.find(item => item.id === 'one');
  assert.equal(storedOne.mouseName, '设置后');
  assert.equal(storedOne.homeIdentity.name, '设置后');
  const renamedLegacy = await call('PATCH', '/api/workspaces/legacy', { displayName: 'Short' });
  assert.equal(renamedLegacy.status, 200, JSON.stringify(renamedLegacy.body));
  assert.equal(renamedLegacy.body.workspace.displayName, 'Short');
  assert.equal(renamedLegacy.body.workspace.mouseName, 'Short');
  const storedLegacy = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.equal(Object.hasOwn(storedLegacy.workspaces.find(item => item.id === 'legacy'), 'mouseName'), false);
  assert.equal(storedLegacy.agents.find(item => item.id === 'legacy-main').displayName, '自定义旧主窗');
  const locked = await call('PATCH', '/api/workspaces/locked', { mouseName: '锁定鼠新' });
  assert.equal(locked.status, 200, JSON.stringify(locked.body));
  assert.equal(locked.body.workspace.mouseName, '锁定鼠新');
  const storedLocked = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces.find(item => item.id === 'locked');
  assert.equal(storedLocked.mouse.displayName, '锁定鼠新');
  assert.equal(Object.hasOwn(storedLocked, 'mouseName'), false);
  for (const body of [
    { displayName: '' }, { displayName: 'x'.repeat(121) },
    { mouseName: '' }, { mouseName: 'x'.repeat(65) },
  ]) assert.equal((await call('PATCH', '/api/workspaces/one', body)).status, 400);
});

test('one status read hashes each avatar file once, however many windows share it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'status-avatar-once-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [
    { id: 'one', displayName: 'One Space', workDir: path.join(root, 'one') },
    { id: 'two', displayName: 'Two Space', workDir: path.join(root, 'two') },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const raw = [['one-main', '甲鼠'], ['one-side', '甲鼠 · 线'], ['one-third', '甲鼠 · 另一条'], ['two-main', '乙鼠']]
    .map(([id, displayName]) => ({ id, displayName, workspace: id.split('-')[0], transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }));
  const { call, base } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  assert.equal((await bytesCall(base, 'PUT', '/api/agents/one-side/avatar', png(48, 48))).status, 200);
  assert.equal((await bytesCall(base, 'PUT', '/api/agents/two-main/avatar', png(64, 64))).status, 200);
  const files = workspaces.map(workspace => workspaceAvatarPath(workspace.workDir));
  const reads = [];
  const readFileSync = fs.readFileSync;
  fs.readFileSync = function counted(file, ...rest) {
    if (files.includes(file)) reads.push(file);
    return readFileSync.call(this, file, ...rest);
  };
  let status;
  try { status = (await call('GET', '/api/agents/status')).body; } finally { fs.readFileSync = readFileSync; }
  assert.deepEqual(reads.sort(), [...files].sort());
  assert.match(status['one-main'].avatarRevision, /^[0-9a-f]{64}$/);
  assert.equal(status['one-side'].avatarRevision, status['one-main'].avatarRevision);
  assert.equal(status['one-third'].avatarRevision, status['one-main'].avatarRevision);
  assert.notEqual(status['two-main'].avatarRevision, status['one-main'].avatarRevision);
});