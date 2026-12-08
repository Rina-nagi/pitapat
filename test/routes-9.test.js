const { DmAttachments, EventEmitter, PassThrough, TOKEN, assert, boot, captureAgentEvents, flushEventLoop, fs, normalizeAgent, os, path, png, start, test } = require('./routes-helpers.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');


test('slash command routes list known state, reject shell-owned and Pi extension commands', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-command-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [
    { id: 'claude', transport: 'local', runner: 'claude', workDir: root },
    {
      id: 'pi', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] },
    },
    { id: 'terminal', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const claude = ctx.manager.runtime('claude');
  assert.deepEqual((await call('GET', '/api/agent/claude/commands')).body, {
    known: false, commands: [],
  });
  claude.commands = [
    { name: 'usage', execution: 'local' },
    { name: 'skill-a', description: 'Run skill A', execution: 'model' },
  ];
  assert.deepEqual((await call('GET', '/api/agent/claude/commands')).body, {
    known: true,
    commands: [
      { name: 'usage', execution: 'local' },
      { name: 'skill-a', description: 'Run skill A', execution: 'model' },
    ],
  });
  assert.equal((await call('POST', '/api/agent/claude/command', { command: ' /usage' })).status, 400);
  for (const name of ['clear', 'compact', 'model']) {
    const denied = await call('POST', '/api/agent/claude/command', { command: `/${name}` });
    assert.equal(denied.status, 409);
    assert.match(denied.body.error, /existing window control/);
  }
  assert.equal((await call('GET', '/api/agent/terminal/commands')).status, 409);

  const pi = ctx.manager.runtime('pi');
  const [discovered] = pi.runner.translate({
    id: 'commands-overlap', type: 'response', command: 'get_commands', success: true,
    data: { commands: [
      { name: 'extension-a', source: 'extension', sourceInfo: {} },
      { name: 'overlap', source: 'prompt', sourceInfo: {} },
      { name: 'prompt-a', source: 'prompt', sourceInfo: {} },
      { name: 'overlap', source: 'extension', sourceInfo: {} },
    ] },
  });
  let piReads = 0;
  pi.readCommands = async () => {
    piReads++;
    return { known: discovered.known, commands: discovered.commands };
  };
  pi.send = async () => { throw new Error('denied commands must not be sent'); };
  const denied = await call('POST', '/api/agent/pi/command', { command: '/extension-a' });
  assert.equal(denied.status, 409);
  assert.match(denied.body.error, /unavailable in this shell/);
  assert.equal(piReads, 1);
  const overlapDenied = await call('POST', '/api/agent/pi/command', { command: '/overlap' });
  assert.equal(overlapDenied.status, 409);
  assert.match(overlapDenied.body.error, /unavailable in this shell/);
  assert.equal(piReads, 2);
  let piDelivery;
  pi.send = async (message, options) => {
    piDelivery = { message, options };
    options.onStart(pi.ensureLocalSession());
    return { text: '', localSessionId: pi.localSessionId };
  };
  const allowed = await call('POST', '/api/agent/pi/command', { command: '/prompt-a ARG' });
  assert.equal(allowed.status, 200);
  assert.equal(piDelivery.message, '/prompt-a ARG');
  assert.equal(piDelivery.options.verbatim, true);
  assert.equal(piReads, 3);
});

test('a command carries an optional clientMessageId into the job, the persisted row, and past onStart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-command-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const runtime = ctx.manager.runtime('local');
  const localSessionId = runtime.ensureLocalSession();
  const deliveries = [];
  runtime.send = async (message, options) => {
    deliveries.push({ message, options });
    options.onStart(localSessionId);
    return { commandOutput: { command: options.command, text: `${options.command} output` }, localSessionId };
  };

  const id = '00000000-0000-4000-8000-000000000042';
  const sent = await call('POST', '/api/agent/local/command', { command: '/usage', clientMessageId: id });
  assert.equal(sent.status, 200);
  assert.equal(deliveries[0].options.clientMessageId, id, 'the queue job wears the identity');
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  const commandRow = history.find(row => row.role === 'user');
  assert.equal(JSON.parse(commandRow.metadata).clientMessageId, id,
    'the persisted row keeps the identity past the onStart rewrite');

  const plain = await call('POST', '/api/agent/local/command', { command: '/usage' });
  assert.equal(plain.status, 200);
  assert.equal(Object.hasOwn(deliveries[1].options, 'clientMessageId'), false,
    'no identity, no queue tag — same as before');
  const plainRow = (await call('GET', '/api/agent/local/history')).body.messages
    .filter(row => row.role === 'user').at(-1);
  assert.equal(Object.hasOwn(JSON.parse(plainRow.metadata), 'clientMessageId'), false);

  const bad = await call('POST', '/api/agent/local/command', { command: '/usage', clientMessageId: 'not-a-uuid' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /UUID/);
  assert.equal(deliveries.length, 2, 'a rejected identity never reaches the runtime');
});

test('a busy Pi command with a clientMessageId shows interjection state, an anonymous one stays unnamed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-command-queue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: {
      provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'),
      extensions: [], args: [],
    },
  }].map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  const proc = createFakeProcess({ input: 'json', onKill() {} });
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  runtime.readCommands = async () => ({
    known: true, commands: [{ name: 'skill:fixture', execution: 'model' }],
  });

  const controller = new AbortController();
  const response = await fetch(`${base}/api/agents/events`, {
    headers: { Authorization: `Bearer ${TOKEN}` }, signal: controller.signal,
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffered = '';
  const loop = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffered += decoder.decode(chunk.value, { stream: true });
      let newline;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.startsWith('data: ')) continue;
        events.push(JSON.parse(line.slice(6)));
      }
    }
  })().catch(error => { if (error.name !== 'AbortError') throw error; });
  const waitFor = async predicate => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error(`queue event timeout: ${JSON.stringify(events)}`);
  };
  const ids = {
    message: '00000000-0000-4000-8000-000000000011',
    command: '00000000-0000-4000-8000-000000000012',
  };

  try {
    const first = await call('POST', '/api/agent/local/chat', { message: 'first', clientMessageId: ids.message });
    assert.equal(first.status, 200);
    await waitFor(() => events.some(event => event.type === 'activity' && event.phase === 'waking_up'));
    proc.say({
      type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'command-queue-session', isStreaming: false },
    });
    await waitFor(() => events.some(event => event.type === 'activity' && event.phase === 'waiting_model'));
    proc.say({
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
    });

    const named = await call('POST', '/api/agent/local/command', {
      command: '/skill:fixture', clientMessageId: ids.command,
    });
    assert.equal(named.status, 200);
    const namedRequest = proc.written.at(-1);
    assert.equal(typeof namedRequest.id, 'string');
    await waitFor(() => events.some(event => event.type === 'queue:update'
      && event.messages?.some(message => message.id === ids.command && message.interjection === true)));

    const seen = events.length;
    const anonymous = await call('POST', '/api/agent/local/command', { command: '/skill:fixture' });
    assert.equal(anonymous.status, 200);
    const anonymousRequest = proc.written.at(-1);
    assert.equal(typeof anonymousRequest.id, 'string');
    assert.notEqual(anonymousRequest.id, namedRequest.id);
    await waitFor(() => events.slice(seen).some(event => event.type === 'queue:update'));
    const update = events.slice(seen).find(event => event.type === 'queue:update');
    assert.deepEqual(update.messages, [{ id: ids.command, interjection: true }],
      'the anonymous interjection is pending but never named');

    const beforeSettle = events.length;
    proc.say({
      type: 'response', command: 'prompt', id: namedRequest.id, success: true,
    });
    proc.say({
      type: 'response', command: 'prompt', id: anonymousRequest.id, success: true,
    });
    proc.say({ type: 'agent_settled' });
    await waitFor(() => events.slice(beforeSettle).some(event => event.type === 'queue:update'));
    const cleared = events.slice(beforeSettle).find(event => event.type === 'queue:update');
    assert.deepEqual(cleared.messages, [], 'delivery clears the pending interjection identity');
  } finally {
    controller.abort();
    await loop;
    for (let turn = 0; turn < 3; turn++) proc.say({ type: 'agent_settled' });
    await flushEventLoop();
  }
});

test('busy Pi chat and commands return interjected and persist pending through delivered on the same row', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-interjection-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{
    id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: {
      provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'),
      extensions: [], args: [],
    },
  }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const proc = createFakeProcess({ input: 'json', onKill() {} });
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  runtime.readCommands = async () => ({
    known: true, commands: [{ name: 'skill:fixture', execution: 'model' }],
  });

  const first = await call('POST', '/api/agent/local/chat', { message: 'first' });
  assert.deepEqual(first.body, { ok: true, inbox: 'local' });
  proc.say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-route-session', isStreaming: false },
  });
  await flushEventLoop();
  proc.say({
    type: 'message_start',
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });

  const messageId = '00000000-0000-4000-8000-000000000051';
  const second = await call('POST', '/api/agent/local/chat', {
    message: 'interject me', clientMessageId: messageId,
  });
  assert.deepEqual(second.body, { ok: true, inbox: 'local', interjected: true });
  assert.equal(runtime.queue.length, 0);
  const written = { ...proc.written.at(-1) };
  assert.equal(typeof written.id, 'string', 'the ordinary interjection carries its own request id');
  delete written.id;
  assert.deepEqual(written, {
    type: 'prompt', message: 'interject me', streamingBehavior: 'steer',
  });
  let history = (await call('GET', '/api/agent/local/history')).body.messages;
  let row = history.find(message => JSON.parse(message.metadata).clientMessageId === messageId);
  assert.equal(JSON.parse(row.metadata).interjection, 'pending');
  assert.equal(JSON.parse(row.metadata).localSessionId, runtime.localSessionId);

  proc.say({
    type: 'message_start',
    message: { role: 'user', content: [{ type: 'text', text: 'interject me' }] },
  });
  await flushEventLoop();
  history = (await call('GET', '/api/agent/local/history')).body.messages;
  row = history.find(message => JSON.parse(message.metadata).clientMessageId === messageId);
  assert.equal(JSON.parse(row.metadata).interjection, 'delivered');
  assert.deepEqual(history.filter(message => message.role === 'assistant'), [],
    'delivery itself does not create a second reply');

  const commandId = '00000000-0000-4000-8000-000000000052';
  const command = await call('POST', '/api/agent/local/command', {
    command: '/skill:fixture', clientMessageId: commandId,
  });
  assert.deepEqual(command.body, { ok: true, interjected: true });
  const commandRequest = proc.written.at(-1);
  assert.deepEqual(commandRequest, {
    id: commandRequest.id, type: 'prompt', message: '/skill:fixture', streamingBehavior: 'steer',
  });
  assert.equal(typeof commandRequest.id, 'string');
  proc.say({
    type: 'response', command: 'prompt', id: commandRequest.id, success: true,
  });
  await flushEventLoop();
  history = (await call('GET', '/api/agent/local/history')).body.messages;
  row = history.find(message => JSON.parse(message.metadata).clientMessageId === commandId);
  assert.equal(JSON.parse(row.metadata).interjection, 'delivered');

  const rejectedId = '00000000-0000-4000-8000-000000000053';
  const rejected = await call('POST', '/api/agent/local/command', {
    command: '/skill:fixture', clientMessageId: rejectedId,
  });
  assert.deepEqual(rejected.body, { ok: true, interjected: true });
  const rejectedRequest = proc.written.at(-1);
  proc.say({
    type: 'response', command: 'prompt', id: rejectedRequest.id, success: false,
    error: 'prompt rejected by fixture',
  });
  await flushEventLoop();
  history = (await call('GET', '/api/agent/local/history')).body.messages;
  row = history.find(message => JSON.parse(message.metadata).clientMessageId === rejectedId);
  assert.equal(JSON.parse(row.metadata).interjection, 'undelivered');

  proc.say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  proc.say({ type: 'agent_settled' });
  await flushEventLoop();
});

test('a Claude interjection follow-up is persisted and broadcast as its DM reply', async (t) => {
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: os.tmpdir() }];
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const localSessionId = ctx.manager.runtime('local').ensureLocalSession();
  const events = await captureAgentEvents(base, 'local', 1, async () => {
    ctx.manager.emit('done', {
      agent: 'local', text: 'follow-up reply', attachments: [],
      background: false, showReply: true, group: false,
      localSessionId, caller: 'dm', interjectionFollowup: true,
    });
  });

  assert.equal(events[0].type, 'reply');
  assert.equal(events[0].text, 'follow-up reply');
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  const reply = history.find(message => message.role === 'assistant');
  assert.equal(reply.content, 'follow-up reply');
  assert.equal(JSON.parse(reply.metadata).caller, 'dm');
});

test('her line interjected into a busy Claude turn is stored under the turn that took it: the running one when absorbed, its follow-up when held', async (t) => {
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: os.tmpdir() }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const proc = createFakeProcess();
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  const echo = text => proc.say({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text }] } });
  const turnOf = async content => {
    await flushEventLoop();
    const row = (await call('GET', '/api/agent/local/history')).body.messages.find(message => message.content === content);
    return JSON.parse(row.metadata);
  };

  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
  proc.say({ type: 'system', subtype: 'init', session_id: 'dm-turn-session' });
  echo('first');
  await flushEventLoop();
  const running = runtime.currentJob._turn.id;

  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'absorbed' })).body.interjected, true);
  echo('absorbed');
  const absorbed = await turnOf('absorbed');
  assert.equal(absorbed.interjection, 'delivered');
  assert.equal(absorbed.executionTurnId, running);

  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'held' })).body.interjected, true);
  assert.equal((await turnOf('held')).executionTurnId, running);
  proc.say({ type: 'result', result: 'first reply', session_id: 'dm-turn-session' });
  await flushEventLoop();
  proc.say({ type: 'system', subtype: 'init', session_id: 'dm-turn-session' });
  await flushEventLoop();
  const followup = runtime._backgroundTurn._turn.id;
  assert.notEqual(followup, running);
  echo('held');
  const held = await turnOf('held');
  assert.equal(held.interjection, 'delivered');
  assert.equal(held.executionTurnId, followup);
});

test('a local Claude chat whose opener never reached Claude Code is marked undelivered and told to the window', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-opener-undelivered-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root }];
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const runtime = ctx.manager.runtime('local');
  const messageId = '00000000-0000-4000-8000-000000000061';
  const statuses = [];
  let sends = 0;
  runtime.send = async (_message, options) => {
    sends++;
    const session = runtime.ensureLocalSession();
    options.onStart(session);
    options.onInterjectionStatus = (...args) => statuses.push(args);
    return { text: '', localSessionId: session, openerUndelivered: true };
  };

  const events = await captureAgentEvents(base, 'local', 1, async () => {
    const sent = await call('POST', '/api/agent/local/chat', { message: '她那句', clientMessageId: messageId });
    assert.deepEqual(sent.body, { ok: true, inbox: 'local' });
  });
  assert.deepEqual(events.map(event => ({
    type: event.type, status: event.status, text: event.text, clientMessageId: event.clientMessageId,
  })), [{ type: 'interjection', status: 'undelivered', text: '她那句', clientMessageId: messageId }]);
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  const row = history.find(message => JSON.parse(message.metadata).clientMessageId === messageId);
  assert.equal(JSON.parse(row.metadata).interjection, 'undelivered');
  assert.equal(sends, 1, 'the sentence is not resent');
  assert.deepEqual(statuses, [], 'the shared interjection callback is not borrowed for this');
});

test('a local Claude command persists and streams command output without reply, Telegram, or usage', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-command-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root }];
  const telegram = new EventEmitter();
  const telegramSent = [];
  telegram.send = async (...args) => { telegramSent.push(args); return true; };
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw, { telegram });
  const runtime = ctx.manager.runtime('local');
  const localSessionId = runtime.ensureLocalSession();
  let delivered;
  runtime.send = async (message, options) => {
    delivered = { message, options };
    options.onStart(localSessionId);
    return {
      commandOutput: { command: 'usage', text: 'usage output' },
      localSessionId,
    };
  };

  const events = await captureAgentEvents(base, 'local', 1, async () => {
    const sent = await call('POST', '/api/agent/local/command', { command: '/usage --all' });
    assert.equal(sent.status, 200);
  });
  assert.equal(delivered.message, '/usage --all');
  assert.equal(delivered.options.command, 'usage');
  assert.equal(delivered.options.verbatim, true);
  assert.equal(delivered.options.source, 'dm');
  assert.deepEqual(events, [{
    type: 'command-output', command: 'usage', text: 'usage output', ts: events[0].ts,
  }]);

  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.deepEqual(history.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: '/usage --all' },
    { role: 'system', content: 'usage output' },
  ]);
  assert.deepEqual(JSON.parse(history[0].metadata), {
    dm: true, type: 'command', command: 'usage', localSessionId, inputAccepted: false,
  });
  assert.deepEqual(JSON.parse(history[1].metadata), {
    sender: 'system', type: 'command-output', command: 'usage', localSessionId,
  });
  assert.deepEqual(telegramSent, []);
  assert.equal(ctx.store.db.prepare('SELECT COUNT(*) AS count FROM usage_rows').get().count, 0);
});

test('direct-message turn records persist for success and failure, while standalone flow keeps its original time', async (t) => {
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-turn-record',
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, localCrew);
  const runtime = ctx.manager.runtime('local');
  const success = {
    version: 1, id: 'turn-success', durationMs: 1200, incomplete: false,
    items: [{ type: 'text', text: 'saved answer', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 1200 }],
  };
  runtime.send = async (_message, options) => {
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    ctx.manager.emit('done', { agent: 'local', text: 'saved answer', turn: success });
    return { text: 'saved answer', localSessionId, turn: success };
  };
  await call('POST', '/api/agent/local/chat', { message: 'success' });

  const failure = {
    version: 1, id: 'turn-failure', durationMs: 900, incomplete: true,
    items: [
      { type: 'text', text: 'partial', startedAt: '2026-01-01T00:01:00.000Z', durationMs: 500 },
      { type: 'flow', id: 'error-1', kind: 'error', text: 'failed', ts: '2026-01-01T00:01:01.000Z' },
    ],
  };
  runtime.send = async (_message, options) => {
    options.onStart(runtime.localSessionId);
    const error = new Error('failed');
    error.reported = true;
    error.turn = failure;
    error.text = 'partial';
    throw error;
  };
  await call('POST', '/api/agent/local/chat', { message: 'failure' });

  ctx.manager.emit('flow', {
    agent: 'local', id: 'idle-exit', kind: 'process-error', text: 'idle process exited',
    ts: '2026-01-01T00:02:03.000Z', turn: false, showInConversation: true,
  });
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  const assistants = history.filter(row => row.role === 'assistant');
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0].content, 'saved answer');
  assert.deepEqual(JSON.parse(assistants[0].metadata).turn, success);
  assert.equal(assistants[1].content, 'partial');
  assert.deepEqual(JSON.parse(assistants[1].metadata).turn, failure);
  const standalone = history.find(row => row.role === 'system' && JSON.parse(row.metadata).type === 'conversation-flow');
  assert.equal(standalone.ts, '2026-01-01T00:02:03.000Z');
  assert.equal(JSON.parse(standalone.metadata).flow.id, 'idle-exit');
});

test('real HTTP queue snapshots retain every pending interjection identity', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-queue-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: {
      provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'),
      extensions: [], args: [],
    },
  }].map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  const proc = createFakeProcess({ onKill() {} });
  ctx.manager.deps.spawn = () => proc;

  const { applyAgentEvent, reconcileHistory } = await import('../desktop/renderer/src/messages.js');
  let room = { id: 'local', state: 'stopped', workspace: 'desk', effort: 'high', messages: [], active: null };
  const controller = new AbortController();
  const response = await fetch(`${base}/api/agents/events`, {
    headers: { Authorization: `Bearer ${TOKEN}` }, signal: controller.signal,
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffered = '';
  const loop = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffered += decoder.decode(chunk.value, { stream: true });
      let newline;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.startsWith('data: ')) continue;
        const event = JSON.parse(line.slice(6));
        events.push(event);
        room = applyAgentEvent(room, event);
      }
    }
  })().catch(error => { if (error.name !== 'AbortError') throw error; });
  const waitFor = async predicate => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error(`queue event timeout: ${JSON.stringify(events)}`);
  };
  const ids = [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
  ];
  const send = async (text, clientMessageId) => {
    room = { ...room, messages: [...room.messages, {
      id: clientMessageId, clientMessageId, role: 'user', text,
      date: new Date().toISOString(), phase: 'done', optimistic: true,
    }] };
    const result = await call('POST', '/api/agent/local/chat', { message: text, clientMessageId });
    assert.equal(result.status, 200);
  };

  try {
    await send('first', ids[0]);
    await waitFor(() => events.some(event => event.type === 'activity' && event.phase === 'waking_up'));
    const waking = { ...room.activity };
    proc.say({
      type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'queue-session', isStreaming: false },
    });
    await waitFor(() => events.some(event => event.type === 'activity' && event.phase === 'waiting_model'));
    assert.equal(room.activity.id, waking.id);
    assert.equal(room.activity.word, waking.word);
    assert.equal(room.activity.startedAt, waking.startedAt);
    proc.say({
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
    });
    await send('second', ids[1]);
    await send('third', ids[2]);
    await waitFor(() => events.some(event => event.type === 'queue:update'
      && event.messages?.some(message => message.id === ids[2] && message.interjection === true)));
    const pending = events.filter(event => event.type === 'queue:update').at(-1);
    assert.deepEqual(pending.messages, [
      { id: ids[1], interjection: true },
      { id: ids[2], interjection: true },
    ]);
    const history = (await call('GET', '/api/agent/local/history')).body.messages;
    room = { ...room, messages: reconcileHistory(history, room.messages, 'local') };
    assert.deepEqual(room.messages.filter(message => message.role === 'user').map(message => ({
      text: message.text, clientMessageId: message.clientMessageId, ahead: message.queueAhead ?? null,
    })), [
      { text: 'first', clientMessageId: ids[0], ahead: null },
      { text: 'second', clientMessageId: ids[1], ahead: null },
      { text: 'third', clientMessageId: ids[2], ahead: null },
    ]);
    assert.deepEqual(history.slice(-2).map(message => JSON.parse(message.metadata).interjection), [
      'pending', 'pending',
    ]);
  } finally {
    controller.abort();
    await loop;
    for (const text of ['second', 'third']) {
      proc.say({
        type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] },
      });
    }
    proc.say({ type: 'agent_settled' });
    await flushEventLoop();
  }
});

test('a reported direct turn failure keeps the raw flow text single and still closes the turn', async (t) => {
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'pi', workDir: '/tmp/mousecrew-direct-failure',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-direct-failure' },
  }].map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  const runtime = ctx.manager.runtime('local');
  const raw = `400 first line\n\"${'x'.repeat(300)}\"`;
  runtime.send = async () => {
    ctx.manager.emit('flow', {
      agent: 'local', id: 'error-1', kind: 'error', text: raw,
      ts: '2026-10-09T14:00:00.000Z', turn: true, showInConversation: true,
    });
    const error = new Error(raw);
    error.reported = true;
    throw error;
  };
  const events = await captureAgentEvents(base, 'local', 2, async () => {
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'fail' })).status, 200);
  });
  assert.deepEqual(events, [{
    type: 'flow', id: 'error-1', kind: 'error', text: raw,
    ts: '2026-10-09T14:00:00.000Z', turn: true,
  }, { type: 'error', reported: true, ts: events[1].ts }]);
  assert.equal(events.filter(event => event.text === raw).length, 1);
});

test('a timed out runtime preserves split UTF-8 and reports one failure through SSE', async (t) => {
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-runtime-timeout',
  }].map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.kill = () => {};
  ctx.manager.deps.spawn = () => proc;

  const raw = Buffer.from('Error: 中🙂\n');
  const events = await captureAgentEvents(base, 'local', 12, async () => {
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'work' })).status, 200);
    proc.stderr.write(raw.subarray(0, 8));
    proc.stderr.write(raw.subarray(8));
    ctx.manager.runtime('local')._killAndRestart('no output for 10min');
  });

  assert.equal(
    events.filter(event => event.type === 'flow' && event.text.startsWith('stderr · '))
      .map(event => event.text.slice('stderr · '.length))
      .join(''),
    raw.toString(),
  );
  const processFailure = events.find(event => event.type === 'flow' && event.kind === 'process-error');
  assert.match(processFailure.text, /no output for 10min/);
  assert.deepEqual(events.slice(-3).map(event => ({
    type: event.type, kind: event.kind, state: event.state, reported: event.reported,
  })), [
    { type: 'state', kind: undefined, state: 'error', reported: undefined },
    { type: 'reply', kind: undefined, state: undefined, reported: undefined },
    { type: 'error', kind: undefined, state: undefined, reported: true },
  ]);
  const persistedFailure = events.find(event => event.type === 'reply');
  assert.equal(persistedFailure.incomplete, true);
  assert.equal(persistedFailure.turn.incomplete, true);
});

test('delivery chats hide their prompt, persist one marker, and keep visible work', async (t) => {
  const localCrew = ['claude', 'pi'].map(runner => ({
    id: `${runner}-seat`, transport: 'local', runner,
    workDir: `/tmp/mousecrew-delivery-${runner}`,
  })).map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  let humanMessages = 0;
  ctx.lifetick.humanMessage = () => { humanMessages += 1; };

  for (const runner of ['claude', 'pi']) {
    const id = `${runner}-seat`;
    const runtime = ctx.manager.runtime(id);
    const session = runtime.ensureLocalSession();
    for (const [delivery, marker] of [
      ['group', '收到一条群消息'],
      ['lifetick', '——lifetick——'],
    ]) {
      let finish;
      let delivered;
      runtime.send = (message, options) => new Promise((resolve) => {
        delivered = { message, options };
        finish = () => {
          options.onStart(session);
          ctx.manager.emit('tool', {
            agent: id, phase: 'start', id: `${runner}-${delivery}-tool`, name: 'read', input: '{}',
            background: true, showReply: true,
          });
          ctx.manager.emit('delta', {
            agent: id, text: `${runner} ${delivery} work`, background: true, showReply: true,
          });
          ctx.manager.emit('done', {
            agent: id, text: `${runner} ${delivery} reply`, localSessionId: session,
            background: true, showReply: true,
          });
          resolve({ text: `${runner} ${delivery} reply`, localSessionId: session });
        };
      });

      const events = await captureAgentEvents(base, id, 4, async () => {
        const response = await call('POST', `/api/agent/${id}/chat`, {
          message: `${runner} ${delivery} private payload`, delivery,
        });
        assert.deepEqual(response, { status: 200, body: { ok: true, inbox: id } });
        assert.equal(delivered.message, `${runner} ${delivery} private payload`);
        assert.equal(delivered.options.source, 'background');
        assert.equal(delivered.options.showReply, true);
        finish();
      });
      assert.deepEqual(events, [
        { type: 'delivery', delivery, text: marker, ts: events[0].ts },
        { type: 'tool', phase: 'start', id: `${runner}-${delivery}-tool`, name: 'read', input: '{}', ts: events[1].ts },
        { type: 'chunk', text: `${runner} ${delivery} work`, ts: events[2].ts },
        { type: 'reply', text: `${runner} ${delivery} reply`, ts: events[3].ts },
      ]);
    }

    const history = (await call(
      'GET', `/api/agent/${id}/history?localSessionId=${encodeURIComponent(session)}`,
    )).body.messages;
    assert.deepEqual(history.map(({ role, content, metadata }) => ({
      role, content, type: JSON.parse(metadata).type, delivery: JSON.parse(metadata).delivery,
    })), [
      { role: 'system', content: '收到一条群消息', type: 'delivery', delivery: 'group' },
      { role: 'assistant', content: `${runner} group reply`, type: undefined, delivery: undefined },
      { role: 'system', content: '——lifetick——', type: 'delivery', delivery: 'lifetick' },
      { role: 'assistant', content: `${runner} lifetick reply`, type: undefined, delivery: undefined },
    ]);
  }
  assert.equal(humanMessages, 0);
});

test('delivery chat rejects unsupported values, attachments, and nonlocal windows', async (t) => {
  const crew = [
    { id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-delivery-validation' },
    { id: 'remote', transport: 'remote' },
  ].map(normalizeAgent);
  const { call, ctx } = await boot(t, crew);
  const runtime = ctx.manager.runtime('local');
  let sends = 0;
  runtime.send = async (message, options) => {
    sends += 1;
    options.onStart?.(runtime.ensureLocalSession());
    return { text: '', localSessionId: runtime.localSessionId };
  };

  const invalid = await call('POST', '/api/agent/local/chat', {
    message: 'payload', delivery: 'unknown',
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /group/);
  assert.match(invalid.body.error, /lifetick/);
  assert.equal((await call('POST', '/api/agent/local/chat', {
    message: 'payload', delivery: ['group'],
  })).status, 400);
  assert.equal((await call('POST', '/api/agent/local/chat', {
    message: 'payload', clientMessageId: ['not-a-uuid'],
  })).status, 400);
  assert.equal((await call('POST', '/api/agent/local/chat', {
    message: 'payload', delivery: 'group',
    attachments: [{ name: 'x.txt', type: 'text/plain', data: 'eA==' }],
  })).status, 400);
  assert.equal((await call('POST', '/api/agent/remote/chat', {
    message: 'payload', delivery: 'group',
  })).status, 409);
  assert.equal(sends, 0);
  assert.equal((await call('GET', '/api/agent/local/history')).body.messages.length, 0);
});

test('queued delivery chat writes its marker only when that turn starts', async (t) => {
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-delivery-queue',
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, localCrew);
  let process;
  ctx.manager.deps.spawn = () => {
    process = new EventEmitter();
    process.stdout = new PassThrough();
    process.stderr = new PassThrough();
    process.stdin = new PassThrough();
    process.stdin.on('data', () => {});
    process.kill = () => process.emit('close', 143);
    process.say = event => process.stdout.write(JSON.stringify(event) + '\n');
    return process;
  };

  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'occupy the turn' })).status, 200);
  process.say({ type: 'system', subtype: 'init', session_id: 'delivery-queue-session' });
  await flushEventLoop();
  assert.equal((await call('POST', '/api/agent/local/chat', {
    message: 'queued group payload', delivery: 'group',
  })).status, 200);

  let history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.equal(history.some(({ content }) => content === 'queued group payload'), false);
  assert.equal(history.some(({ metadata }) => JSON.parse(metadata).type === 'delivery'), false);

  process.say({ type: 'result', result: 'first reply', session_id: 'delivery-queue-session' });
  await flushEventLoop();
  history = (await call('GET', '/api/agent/local/history')).body.messages;
  const marker = history.find(({ metadata }) => JSON.parse(metadata).type === 'delivery');
  assert.equal(marker.content, '收到一条群消息');
  assert.equal(JSON.parse(marker.metadata).localSessionId, ctx.manager.runtime('local').localSessionId);

  process.say({ type: 'result', result: 'group reply', session_id: 'delivery-queue-session' });
  await flushEventLoop();
  history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.deepEqual(history.filter(({ role }) => role === 'assistant').map(({ content }) => content), [
    'first reply', 'group reply',
  ]);
});

test('direct-message attachments reach the local runner, history, and restricted read route', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-direct-attachments-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'claude', workDir,
  }].map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  const runtime = ctx.manager.runtime('local');
  let delivered;
  runtime.send = async (message, options) => {
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    delivered = { message, options };
    return { text: '', localSessionId };
  };
  const picture = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const note = Buffer.from('private-note');
  const sent = await call('POST', '/api/agent/local/chat', {
    attachments: [
      { name: '../signal.png', type: 'image/png', data: picture.toString('base64') },
      { name: '..\\note.txt', type: 'text/plain', data: note.toString('base64') },
    ],
  });
  assert.equal(sent.status, 200);
  assert.equal(delivered.options.source, 'dm');
  assert.deepEqual(delivered.options.attachments, [{
    type: 'image', data: picture.toString('base64'), mimeType: 'image/png',
  }]);
  assert.match(delivered.message, /^The user attached a file: .*note\.txt$/);
  assert.equal(delivered.message.includes('signal.png'), false);

  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.equal(history.length, 1);
  assert.equal(history[0].content, '');
  const metadata = JSON.parse(history[0].metadata);
  assert.ok(metadata.localSessionId);
  assert.deepEqual(metadata.attachments.map(({ name, type, size }) => ({ name, type, size })), [
    { name: '../signal.png', type: 'image/png', size: picture.length },
    { name: '..\\note.txt', type: 'text/plain', size: note.length },
  ]);
  assert.equal(fs.readFileSync(metadata.attachments[1].path, 'utf8'), 'private-note');

  const route = `/api/agent/local/attachment?path=${encodeURIComponent(metadata.attachments[0].path)}`;
  assert.equal((await fetch(base + route)).status, 401);
  const read = await fetch(base + route, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(read.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), picture);

  const foreign = path.join(workDir, '.mousecrew', 'uploads', 'other', 'batch', 'foreign.txt');
  fs.mkdirSync(path.dirname(foreign), { recursive: true });
  fs.writeFileSync(foreign, 'foreign');
  assert.equal((await call(
    'GET', `/api/agent/local/attachment?path=${encodeURIComponent(foreign)}`,
  )).status, 404);

  const batches = fs.readdirSync(path.join(workDir, '.mousecrew', 'uploads', 'local'));
  const invalid = await call('POST', '/api/agent/local/chat', {
    message: 'do not persist these',
    attachments: [
      { name: 'good.txt', type: 'text/plain', data: Buffer.from('good').toString('base64') },
      { name: 'bad.txt', type: 'text/plain', data: 'not base64' },
    ],
  });
  assert.equal(invalid.status, 400);
  assert.equal(
    fs.readdirSync(path.join(workDir, '.mousecrew', 'uploads', 'local')).length,
    batches.length,
  );
  assert.equal((await call('POST', '/api/agent/local/chat', {
    message: 'too many', attachments: Array.from({ length: DmAttachments.LIMITS.count + 1 }, (_, index) => ({
      name: `${index}.txt`, type: 'text/plain', data: Buffer.from('x').toString('base64'),
    })),
  })).status, 400);
  const oversized = await call('POST', '/api/agent/local/chat', {
    attachments: [{ name: 'large.bin', type: 'application/octet-stream', data: 'A'.repeat(DmAttachments.REQUEST_BYTES + 1) }],
  });
  assert.equal(oversized.status, 400);
  assert.equal(oversized.body.error, DmAttachments.REQUEST_TOO_LARGE);
});

test('direct-message history carries the pixel size of a sent image and nothing extra for other files', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-direct-sizes-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const { call, ctx } = await boot(t, [{ id: 'local', transport: 'local', runner: 'claude', workDir }].map(normalizeAgent));
  const runtime = ctx.manager.runtime('local');
  runtime.send = async (message, options) => {
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    return { text: '', localSessionId };
  };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAFElEQVR4nGM8oaHBgASYGFABOh8AM7ABHoy1708AAAAASUVORK5CYII=', 'base64');
  assert.equal((await call('POST', '/api/agent/local/chat', { attachments: [
    { name: 'shot.png', type: 'image/png', data: png.toString('base64') },
    { name: 'notes.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') },
  ] })).status, 200);
  const [row] = (await call('GET', '/api/agent/local/history')).body.messages;
  const [image, note] = JSON.parse(row.metadata).attachments;
  assert.deepEqual({ width: image.width, height: image.height }, { width: 5, height: 3 });
  assert.equal(Object.hasOwn(note, 'width') || Object.hasOwn(note, 'height'), false);
});

test('a group message carrying the full 12 MiB attachment budget passes the request-body gate', async (t) => {
  const { call } = await boot(t);
  const quarter = Buffer.alloc(DmAttachments.LIMITS.totalBytes / 4, 97).toString('base64');
  const attachments = Array.from({ length: 4 }, (_, index) => ({
    name: `part${index}.bin`, type: 'application/octet-stream', data: quarter,
  }));
  const full = await call('POST', '/api/group/chat', { message: 'full budget', attachments });
  assert.equal(full.status, 200, JSON.stringify(full.body));
});

test('workspace database originals include App, Telegram, and the attributed reply as three readable entries', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-archive-route-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const raw = [{
    id: 'mouse', displayName: '小鼠', workspace: 'desk', transport: 'local',
    runner: 'claude', model: 'opus', workDir,
  }];
  const telegram = new EventEmitter();
  telegram.send = async () => true;
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const { call, ctx, dir } = await boot(
    t, crew, {}, { workspaces, agents: raw }, { telegram },
  );
  const runtime = ctx.manager.runtime('mouse');
  let turns = 0;
  runtime.send = async (_message, options) => {
    turns += 1;
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    return {
      text: turns === 2 ? '小鼠从手机这轮回复' : '',
      localSessionId,
      turn: turns === 2 ? { version: 1, id: 'turn-archive', startedAt: new Date().toISOString(), items: [] } : null,
    };
  };

  const app = await call('POST', '/api/agent/mouse/chat', {
    message: 'App 原话\n「引号」😀',
    attachments: [{ name: '图纸.png', type: 'image/png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]).toString('base64') }],
  });
  assert.equal(app.status, 200);
  telegram.emit('message', { agent: 'mouse', text: 'TG 原话', updateId: 11 });
  await flushEventLoop();
  await flushEventLoop();

  const file = path.join(dir, 'archive', 'desk.jsonl');
  assert.equal(fs.existsSync(file), false);
  const backup = require('../src/lib/db-backup').runDailyBackup({ db: ctx.store.db, dbPath: ctx.config.dbPath });
  assert.equal(ctx.conversationArchive.backfill(backup).ready, true);
  const entries = ctx.conversationArchive.sourceFor(ctx.manager.get('mouse'));
  const rawLines = entries.map(entry => JSON.stringify(entry));
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map(entry => [entry.speaker, entry.source]), [
    ['她', 'App'], ['她', 'TG'], ['小鼠', 'TG'],
  ]);
  assert.equal(entries[0].content, 'App 原话\n「引号」😀\n附件 1 个：图纸.png');
  assert.equal(entries[2].brain, 'claude');
  assert.equal(entries[2].model, 'opus');
  assert.equal(new Set(entries.map(entry => entry.messageId)).size, 3);
  assert.equal(rawLines.some(line => line.includes('\\u')), false);
});