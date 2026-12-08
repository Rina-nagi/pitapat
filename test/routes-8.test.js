const { assert, boot, captureAgentEvents, claudeProjectDirectory, comparableTurn, fs, normalizeAgent, openAgentFeed, openNumberedAgentEvents, os, path, perms, png, replayTurnEvents, start, test, windowAvatarPath } = require('./routes-helpers.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');


test('archive copies Claude history from the shared project-directory rule and keeps CLI files', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-claude-work-'));
  const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-claude-home-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(claudeHome, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{
    id: 'claude-window', displayName: 'Claude', workspace: 'desk', transport: 'local', runner: 'claude', claudeHome,
  }];
  const crew = roster.map((agent) => normalizeAgent(agent, workspaces));
  const { call, dir } = await boot(t, crew, {}, { workspaces, agents: roster });
  const cliSession = '11111111-1111-4111-8111-111111111111';
  const source = path.join(
    claudeHome, 'projects', claudeProjectDirectory(workDir), `${cliSession}.jsonl`,
  );
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'claude session\n');
  fs.writeFileSync(path.join(dir, 'session_claude-window.json'), JSON.stringify({
    sessionId: cliSession, localSessionId: 'local-claude',
    sessions: [{
      localSessionId: 'local-claude', sessionId: cliSession, title: 'Claude',
      startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:01.000Z', runner: 'claude',
    }],
    updatedAt: '2026-01-01T00:00:01.000Z',
  }));

  const archived = await call('POST', '/api/agents/claude-window/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(fs.readFileSync(source, 'utf8'), 'claude session\n');
  assert.equal(
    fs.readFileSync(path.join(archived.body.path, 'sessions', 'claude', `${cliSession}.jsonl`), 'utf8'),
    'claude session\n',
  );
});

test('archive preparation failure removes its directory and leaves the window and messages intact', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-failure-work-'));
  const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-failure-home-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(claudeHome, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{
    id: 'missing', displayName: 'Missing', workspace: 'desk', transport: 'local', runner: 'claude', claudeHome,
  }];
  const crew = roster.map((agent) => normalizeAgent(agent, workspaces));
  const { call, ctx, dir, agentsFile } = await boot(t, crew, {}, { workspaces, agents: roster });
  fs.writeFileSync(path.join(dir, 'session_missing.json'), JSON.stringify({
    sessionId: 'missing-cli-session', localSessionId: 'local-missing',
    sessions: [{
      localSessionId: 'local-missing', sessionId: 'missing-cli-session', title: 'Missing',
      startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:01.000Z', runner: 'claude',
    }],
    updatedAt: '2026-01-01T00:00:01.000Z',
  }));
  ctx.store.msg.insert.run('dm-missing', 'user', 'keep me', '2026-01-01T00:00:02.000Z', '{}');
  const original = fs.readFileSync(agentsFile, 'utf8');

  const failed = await call('POST', '/api/agents/missing/archive');
  assert.equal(failed.status, 500);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), original);
  assert.ok(ctx.manager.get('missing'));
  assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-missing'").get().n, 1);
  assert.deepEqual(fs.readdirSync(path.join(workDir, '.mousecrew', 'archive')), []);
});

test('archive removal failure restores roster, database rows, and staged source files', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-rollback-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const sessionDir = path.join(workDir, '.mousecrew', 'sessions', 'rollback');
  const roster = [{
    id: 'rollback', displayName: 'Rollback', workspace: 'desk', transport: 'local', runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir, extensions: [], args: [] },
  }];
  const crew = roster.map((agent) => normalizeAgent(agent, workspaces));
  const { call, ctx, dir, agentsFile } = await boot(t, crew, {}, { workspaces, agents: roster });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'rollback.jsonl'), 'session bytes\n');
  const runtimeFile = path.join(dir, 'session_rollback.json');
  const runtimeBytes = JSON.stringify({
    sessionId: 'rollback-session', localSessionId: 'local-rollback',
    sessions: [{
      localSessionId: 'local-rollback', sessionId: 'rollback-session', title: 'Rollback',
      startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:01.000Z', runner: 'pi',
    }],
    updatedAt: '2026-01-01T00:00:01.000Z',
  });
  fs.writeFileSync(runtimeFile, runtimeBytes);
  const avatar = windowAvatarPath(workDir, 'rollback');
  fs.mkdirSync(path.dirname(avatar), { recursive: true });
  fs.writeFileSync(avatar, png(32, 32));
  ctx.store.msg.insert.run('dm-rollback', 'user', 'keep', '2026-01-01T00:00:02.000Z', '{}');
  const originalRoster = fs.readFileSync(agentsFile, 'utf8');
  t.mock.method(ctx.manager, 'remove', () => false);

  const failed = await call('POST', '/api/agents/rollback/archive');
  assert.equal(failed.status, 500);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), originalRoster);
  assert.ok(ctx.manager.get('rollback'));
  assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-rollback'").get().n, 1);
  assert.equal(fs.readFileSync(runtimeFile, 'utf8'), runtimeBytes);
  assert.equal(fs.readFileSync(path.join(sessionDir, 'rollback.jsonl'), 'utf8'), 'session bytes\n');
  assert.equal(fs.existsSync(avatar), true);
  assert.deepEqual(fs.readdirSync(path.join(workDir, '.mousecrew', 'archive')), []);
});

test('archive restores a partially deleted internal Pi directory from its verified copy', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-delete-failure-'));
  const sessionParent = path.join(workDir, '.mousecrew', 'sessions');
  const sessionDir = path.join(sessionParent, 'partial');
  const lockedDir = path.join(sessionDir, 'z-locked');
  t.after(() => {
    for (const entry of fs.readdirSync(sessionParent, { withFileTypes: true })) {
      const nestedLocked = path.join(sessionParent, entry.name, 'z-locked');
      if (fs.existsSync(nestedLocked)) perms.allow(nestedLocked, 0o700);
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  });
  fs.mkdirSync(lockedDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'first-session.jsonl'), 'first session\n');
  fs.writeFileSync(path.join(lockedDir, 'keep.jsonl'), 'locked session\n');
  perms.restrict(lockedDir, 0o500);
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{
    id: 'partial', displayName: 'Partial', workspace: 'desk', transport: 'local', runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir, extensions: [], args: [] },
  }];
  const { call, ctx, dir, agentsFile } = await boot(
    t, roster.map((agent) => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: roster },
  );
  const runtimeFile = path.join(dir, 'session_partial.json');
  const runtimeBytes = JSON.stringify({
    sessionId: 'partial-session', localSessionId: 'local-partial',
    sessions: [{
      localSessionId: 'local-partial', sessionId: 'partial-session', title: 'Partial',
      startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:01.000Z', runner: 'pi',
    }],
    updatedAt: '2026-01-01T00:00:01.000Z',
  });
  fs.writeFileSync(runtimeFile, runtimeBytes);
  const avatar = windowAvatarPath(workDir, 'partial');
  const avatarBytes = png(32, 32);
  fs.mkdirSync(path.dirname(avatar), { recursive: true });
  fs.writeFileSync(avatar, avatarBytes);
  ctx.store.msg.insert.run('dm-partial', 'user', 'keep', '2026-01-01T00:00:02.000Z', '{}');
  const originalRoster = fs.readFileSync(agentsFile, 'utf8');

  const failed = await call('POST', '/api/agents/partial/archive');
  assert.equal(failed.status, 500);
  assert.ok(ctx.manager.get('partial'));
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), originalRoster);
  assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-partial'").get().n, 1);
  assert.equal(fs.readFileSync(runtimeFile, 'utf8'), runtimeBytes);
  assert.deepEqual(fs.readFileSync(avatar), avatarBytes);
  assert.equal(fs.readFileSync(path.join(sessionDir, 'first-session.jsonl'), 'utf8'), 'first session\n');
  assert.equal(fs.readFileSync(path.join(lockedDir, 'keep.jsonl'), 'utf8'), 'locked session\n');
  const archiveDirs = fs.readdirSync(path.join(workDir, '.mousecrew', 'archive'));
  assert.equal(archiveDirs.length, 1);
  const archiveDir = path.join(workDir, '.mousecrew', 'archive', archiveDirs[0]);
  assert.equal(fs.readFileSync(path.join(archiveDir, 'runtime-session.json'), 'utf8'), runtimeBytes);
  const archivePi = path.join(archiveDir, 'sessions', 'pi');
  assert.equal(fs.readFileSync(path.join(archivePi, 'first-session.jsonl'), 'utf8'), 'first session\n');
  assert.equal(fs.readFileSync(path.join(archivePi, 'z-locked', 'keep.jsonl'), 'utf8'), 'locked session\n');
});

test('one live feed and a same-cut turn snapshot reconstruct every in-flight cut', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-turn-snapshot-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localCrew = [normalizeAgent({
    id: 'local', transport: 'local', runner: 'pi', effort: 'high', workDir: root,
    pi: {
      provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'),
      extensions: [], args: [],
    },
  })];
  const { call, ctx, base } = await boot(t, localCrew);
  const proc = createFakeProcess({ onKill() {} });
  ctx.manager.deps.spawn = () => proc;

  ctx.manager.emit('state', { agent: 'local', state: 'busy' });
  const stream = await openAgentFeed(base);
  t.after(() => stream.cancel());
  const hello = await stream.next();
  const health = (await call('GET', '/healthz', undefined, { token: null })).body;
  assert.equal(hello.id, null);
  assert.deepEqual(hello.data, { type: 'hello', server: health.startedAt, seq: 1, reset: true });

  const events = [];
  const cuts = [];
  let lastId = hello.data.seq;
  let lastSignalId = hello.data.seq;
  const isThrottledSnapshot = data => data.type === 'background-task' && data.action === 'snapshot' && data.windowId === 'local';
  const nextEvent = async () => {
    const event = await stream.next();
    assert.equal(event.id, lastId + 1);
    assert.equal(event.data.windowId, 'local');
    lastId = event.id;
    events.push(event);
    if (!isThrottledSnapshot(event.data)) lastSignalId = event.id;
    return event;
  };
  const receive = async () => {
    for (;;) {
      const event = await nextEvent();
      if (!isThrottledSnapshot(event.data)) return event;
    }
  };
  const drainTo = async target => {
    const extra = [];
    while (lastId < target) {
      let frame;
      try { frame = await stream.next(); } catch (error) { extra.push({ 读到一半断了: error.message }); break; }
      if (frame.id !== lastId + 1) {
        extra.push({ 跳号: `上一帧 ${lastId}，这一帧 ${frame.id}，这一帧是 ${JSON.stringify(frame.data)}` });
      }
      lastId = frame.id;
      events.push(frame);
      if (isThrottledSnapshot(frame.data)) continue;
      lastSignalId = frame.id;
      extra.push({ seq: frame.id, type: frame.data.type, data: frame.data });
    }
    assert.deepEqual(extra, [], `重连拿到的 hello.seq=${target}，刚收到的事件号是 ${lastSignalId}；`
      + `两者之间多出来的是 ${JSON.stringify(extra)}`);
  };
  // A fresh connection at every cut: what it hands over (hello + this window's turn record),
  // plus only the events after it, has to rebuild the same turn the uninterrupted stream shows.
  const cut = async (action, expectedType) => {
    action();
    const event = await receive();
    assert.equal(event.data.type, expectedType);
    const reconnect = await openAgentFeed(base);
    const fresh = await reconnect.next();
    await drainTo(fresh.data.seq);
    assert.deepEqual(fresh.data, { type: 'hello', server: health.startedAt, seq: lastId, reset: true });
    const record = await reconnect.next();
    await reconnect.cancel();
    assert.equal(record.data.type, 'turn');
    assert.equal(record.data.windowId, 'local');
    cuts.push({ seq: fresh.data.seq, turn: record.data.turn });
    return event;
  };
  // The same-cut snapshot is what a fresh connection hands over just after its hello.
  const snapshotNow = async () => {
    const feed = await openAgentFeed(base, { server: 'same-cut' });
    const fresh = await feed.next();
    assert.equal(fresh.data.type, 'hello');
    assert.equal(fresh.data.reset, true);
    await drainTo(fresh.data.seq);
    const record = await feed.next();
    await feed.cancel();
    assert.equal(record.data.type, 'turn');
    assert.equal(record.data.windowId, 'local');
    return { seq: fresh.data.seq, signalSeq: lastSignalId, turn: record.data.turn };
  };

  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'show the steps' })).status, 200);
  proc.say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-route-snapshot', isStreaming: false },
  });
  for (;;) {
    const event = await receive();
    if (event.data.type === 'activity' && event.data.phase === 'waiting_model') break;
  }
  const started = await snapshotNow();
  assert.equal(started.seq, lastId);
  assert.deepEqual(started.turn.items, []);
  cuts.push(started);

  await cut(() => proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'First.' },
  }), 'chunk');
  await cut(() => proc.say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'First.' }], usage: {} },
  }), 'text:end');
  await cut(() => proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
  }), 'thinking');
  await cut(() => proc.say({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'reasoning' },
  }), 'thinking');
  await cut(() => proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 },
  }), 'thinking');
  await cut(() => proc.say({
    type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'a.txt' },
  }), 'tool');
  await cut(() => proc.say({
    type: 'tool_execution_update', toolCallId: 'tool-1', toolName: 'read',
    partialResult: { content: [{ type: 'text', text: 'rolling' }] },
  }), 'tool');
  await cut(() => proc.say({
    type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read',
    result: { content: [{ type: 'text', text: 'file' }] },
  }), 'tool');
  await cut(() => ctx.manager.runtime('local')._handleSignal({
    type: 'flow', id: 'flow-1', kind: 'progress', text: 'one step',
  }), 'flow');
  await cut(() => ctx.manager.emit('queue:update', {
    agent: 'local', conversation: [{ id: 'queued-message', ahead: 1 }],
  }), 'queue:update');
  await cut(() => ctx.manager.emit('compaction', {
    agent: 'local', phase: 'start', reason: 'manual',
  }), 'compaction');
  await cut(() => ctx.manager.emit('approval', {
    agent: 'local', type: 'approval', requestId: 'approval-1', tool: 'read',
    title: 'Read a file', input: '{"path":"a.txt"}', source: 'builtin',
  }), 'approval');
  await cut(() => proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Second.' },
  }), 'chunk');
  await cut(() => proc.say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Second.' }], usage: {} },
  }), 'text:end');

  proc.say({ type: 'agent_settled' });
  const reply = await receive();
  assert.equal(reply.data.type, 'reply');
  const idle = await receive();
  const { windowId: idleWindow, seq: idleSeq, ...idleEvent } = idle.data;
  assert.equal(idleWindow, 'local');
  assert.equal(idleSeq, idle.id);
  assert.deepEqual(idleEvent, { type: 'state', state: 'idle', ts: idleEvent.ts });

  const turnEvents = events.filter(({ data }) => (
    ['chunk', 'text:end', 'thinking', 'tool'].includes(data.type)
    || (data.type === 'flow' && data.turn)
  ));
  const expected = comparableTurn(reply.data.turn);
  assert.deepEqual(comparableTurn(replayTurnEvents(turnEvents, null, 'high')), expected);
  for (const point of cuts) {
    const later = turnEvents.filter(event => event.id > point.seq);
    assert.deepEqual(
      comparableTurn(replayTurnEvents(later, point.turn, 'high')),
      expected,
      `snapshot at seq ${point.seq} plus later turn events reconstructs the final turn`,
    );
  }

  const background = ctx.manager.sendBackgroundMessage(
    'local', 'heartbeat', { showReply: true },
  );
  const backgroundStart = events.length;
  for (;;) {
    const event = await receive();
    if (event.data.type === 'activity' && event.data.phase === 'waiting_model') break;
  }
  const beforeWhitespace = await snapshotNow();
  proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' \n ' },
  });
  const heldWhitespace = await snapshotNow();
  assert.equal(heldWhitespace.signalSeq, beforeWhitespace.signalSeq);
  assert.deepEqual(heldWhitespace.turn.items, []);

  proc.say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: ' \n ' }], usage: {} },
  });
  const whitespaceEnd = await receive();
  assert.deepEqual(
    { type: whitespaceEnd.data.type, content: whitespaceEnd.data.content },
    { type: 'text:end', content: ' \n ' },
  );
  const publishedWhitespace = await snapshotNow();
  assert.equal(publishedWhitespace.signalSeq, whitespaceEnd.id);

  proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Heartbeat reply.' },
  });
  const released = await receive();
  assert.equal(typeof released.data.turnId, 'string');
  assert.deepEqual(
    { type: released.data.type, text: released.data.text },
    { type: 'chunk', text: 'Heartbeat reply.' },
  );
  const releasedSnapshot = await snapshotNow();
  assert.equal(releasedSnapshot.signalSeq, released.id);
  assert.deepEqual(
    releasedSnapshot.turn.items.map(item => item.text),
    [' \n ', 'Heartbeat reply.'],
  );
  proc.say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Heartbeat reply.' }], usage: {} },
  });
  await receive();
  proc.say({ type: 'agent_settled' });
  await background;
  let backgroundReply = null;
  for (;;) {
    const event = await receive();
    if (event.data.type === 'reply') backgroundReply = event;
    if (event.data.type === 'state' && event.data.state === 'idle') break;
  }
  assert.ok(backgroundReply);
  const backgroundTurnEvents = events.slice(backgroundStart).filter(({ data }) => (
    ['chunk', 'text:end', 'thinking', 'tool'].includes(data.type)
    || (data.type === 'flow' && data.turn)
  ));
  const backgroundExpected = comparableTurn(backgroundReply.data.turn);
  assert.deepEqual(
    comparableTurn(replayTurnEvents(backgroundTurnEvents, null, 'high')),
    backgroundExpected,
  );
  assert.deepEqual(
    comparableTurn(replayTurnEvents(
      backgroundTurnEvents.filter(event => event.id > publishedWhitespace.seq),
      publishedWhitespace.turn,
      'high',
    )),
    backgroundExpected,
  );

  const completionHistoryBefore = (await call(
    'GET', '/api/agent/local/history',
  )).body.messages;
  const completionStart = events.length;
  ctx.manager.runtime('local')._handleSignal({
    type: 'background:started', taskId: 'completed-task', taskType: 'pi',
  });
  ctx.manager.runtime('local')._handleSignal({
    type: 'background:finished', taskId: 'completed-task', status: 'completed',
  });
  for (;;) {
    const event = await receive();
    if (event.data.type === 'activity' && event.data.phase === 'waiting_model') break;
  }
  const completionStarted = await snapshotNow();
  assert.deepEqual(completionStarted.turn.items, []);

  proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' \n ' },
  });
  await new Promise(resolve => setImmediate(resolve));
  const completionHeldWhitespace = await snapshotNow();
  assert.equal(completionHeldWhitespace.signalSeq, completionStarted.signalSeq);
  assert.deepEqual(completionHeldWhitespace.turn.items, []);

  proc.say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: ' \n ' }], usage: {} },
  });
  const completionWhitespaceEnd = await receive();
  assert.equal(completionWhitespaceEnd.data.type, 'text:end');
  const completionWhitespaceCut = await snapshotNow();
  assert.equal(completionWhitespaceCut.signalSeq, completionWhitespaceEnd.id);

  await cut(() => proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'First.' },
  }), 'chunk');
  await cut(() => proc.say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'First.' }], usage: {} },
  }), 'text:end');
  await cut(() => proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
  }), 'thinking');
  await cut(() => proc.say({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'reasoning' },
  }), 'thinking');
  await cut(() => proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 },
  }), 'thinking');
  await cut(() => proc.say({
    type: 'tool_execution_start', toolCallId: 'completion-tool', toolName: 'read',
    args: { path: 'a.txt' },
  }), 'tool');
  await cut(() => proc.say({
    type: 'tool_execution_end', toolCallId: 'completion-tool', toolName: 'read',
    result: { content: [{ type: 'text', text: 'file' }] },
  }), 'tool');
  await cut(() => ctx.manager.runtime('local')._handleSignal({
    type: 'flow', id: 'completion-flow', kind: 'progress', text: 'one step',
  }), 'flow');
  await cut(() => ctx.manager.runtime('local')._handleSignal({
    type: 'compaction', phase: 'start', reason: 'manual',
  }), 'compaction');
  ctx.manager.runtime('local')._handleSignal({
    type: 'compaction', phase: 'end', reason: 'manual', ok: true,
    tokensBefore: 100, tokensAfter: 50,
  });
  for (;;) {
    const event = await receive();
    if (event.data.type === 'compaction' && event.data.phase === 'end') break;
  }
  await cut(() => proc.say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Second.' },
  }), 'chunk');
  await cut(() => proc.say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Second.' }], usage: {} },
  }), 'text:end');
  proc.say({ type: 'agent_settled' });
  let completionReply = null;
  for (;;) {
    const event = await receive();
    if (event.data.type === 'reply') completionReply = event;
    if (event.data.type === 'state' && event.data.state === 'idle') break;
  }
  assert.ok(completionReply);
  const completionEvents = events.slice(completionStart);
  assert.equal(completionEvents.filter(event => event.data.type === 'reply').length, 1);
  const completionTurnEvents = completionEvents.filter(({ data }) => (
    ['chunk', 'text:end', 'thinking', 'tool'].includes(data.type)
    || (data.type === 'flow' && data.turn)
  ));
  const completionExpected = comparableTurn(completionReply.data.turn);
  assert.deepEqual(
    comparableTurn(replayTurnEvents(completionTurnEvents, null, 'high')),
    completionExpected,
  );
  assert.deepEqual(
    comparableTurn(replayTurnEvents(
      completionTurnEvents.filter(event => event.id > completionWhitespaceCut.seq),
      completionWhitespaceCut.turn,
      'high',
    )),
    completionExpected,
  );
  const completionTurnId = completionReply.data.turn.id;
  const completionTypesWithTurnIds = new Set([
    'chunk', 'text:end', 'thinking', 'tool', 'activity', 'flow', 'compaction',
  ]);
  for (const event of completionEvents) {
    if (completionTypesWithTurnIds.has(event.data.type)) {
      assert.equal(event.data.turnId, completionTurnId, `${event.data.type} uses the completion turn id`);
    }
  }
  const completionHistoryAfter = (await call(
    'GET', '/api/agent/local/history',
  )).body.messages;
  // the task's started and finished rows, the compaction row, and the answer itself
  assert.equal(completionHistoryAfter.length, completionHistoryBefore.length + 4);
  assert.equal(completionHistoryAfter.at(-1).content, ' \n First.Second.');
});

test('the old per-window stream and turn endpoints are gone, and a server restart resets the feed identity', async (t) => {
  const crew = [
    normalizeAgent({ id: 'local', transport: 'local', runner: 'claude', workDir: os.tmpdir() }),
    normalizeAgent({ id: 'remote', transport: 'remote' }),
  ];
  const first = await boot(t, crew);
  assert.equal((await first.call('GET', '/api/agent/local/turn')).status, 404);
  assert.equal((await first.call('GET', '/api/agent/local/events')).status, 404);
  first.ctx.manager.emit('state', { agent: 'local', state: 'busy' });
  const firstStream = await openAgentFeed(first.base);
  const firstHello = await firstStream.next();
  await firstStream.cancel();
  assert.equal(firstHello.data.type, 'hello');
  assert.equal(firstHello.data.reset, true);
  assert.equal(firstHello.data.seq, 1);

  await new Promise(resolve => setTimeout(resolve, 5));
  const second = await boot(t, crew);
  const secondStream = await openAgentFeed(second.base);
  const secondHello = await secondStream.next();
  await secondStream.cancel();
  assert.notEqual(secondHello.data.server, firstHello.data.server);
  assert.equal(secondHello.data.seq, 0);
  assert.equal(secondHello.data.reset, true);
  assert.equal(
    secondHello.data.server,
    (await second.call('GET', '/healthz', undefined, { token: null })).body.startedAt,
  );
  const crossed = await openAgentFeed(second.base, { server: firstHello.data.server, since: 0 });
  const crossedHello = await crossed.next();
  await crossed.cancel();
  assert.deepEqual(crossedHello.data, { type: 'hello', server: secondHello.data.server, seq: 0, reset: true },
    'a sequence from the previous server is not a gap this one can fill');
});

test('the agent event stream forwards visible activity, thinking, tool, queue, and existing room events', async (t) => {
  const { ctx, base, call } = await boot(t);
  const stream = await openNumberedAgentEvents(base, 'backend');
  t.after(() => stream.cancel());
  assert.equal((await stream.next()).data.type, 'hello');

  ctx.manager.emit('tool', {
    agent: 'backend', phase: 'start', id: 'tool-1', name: 'read', input: '{"path":"a.txt"}',
  });
  ctx.manager.emit('activity', {
    agent: 'backend', phase: 'waiting_model', showInConversation: true,
  });
  ctx.manager.emit('thinking', {
    agent: 'backend', phase: 'delta', id: 'thought-1', text: 'carefully',
    showInConversation: true,
  });
  ctx.manager.emit('queue:update', {
    agent: 'backend', length: 3,
    conversation: [{ id: 'second-id', ahead: 1 }, { id: 'third-id', ahead: 2 }],
  });
  ctx.manager.emit('thinking', {
    agent: 'backend', phase: 'delta', id: 'hidden-thought', text: 'hidden',
    showInConversation: false,
  });
  ctx.manager.emit('tool', {
    agent: 'backend', phase: 'update', id: 'group-tool', name: 'bash', output: 'visible now', group: true,
  });
  ctx.manager.emit('delta', { agent: 'backend', text: 'group answer visible now', group: true });
  ctx.manager.emit('flow', {
    agent: 'backend', id: 'retry-1-1', kind: 'retry',
    text: 'retry 1/3 in 2s · raw', ts: '2026-10-09T14:00:00.000Z', turn: true,
    showInConversation: true,
  });
  ctx.manager.emit('flow', {
    agent: 'backend', id: 'hidden', kind: 'error', text: 'must stay hidden',
    showInConversation: false,
  });
  ctx.manager.emit('state', { agent: 'backend', state: 'busy' });
  ctx.manager.emit('context', {
    agent: 'backend', tokens: 233_000, window: 1_048_576, sessionBytes: 1_334_272,
  });
  ctx.manager.emit('compaction', { agent: 'backend', phase: 'start', reason: 'manual' });
  ctx.manager.emit('compaction', {
    agent: 'backend', phase: 'end', reason: 'manual', ok: true, count: 2,
    tokensBefore: 250_000, tokensAfter: 42_000,
  });
  ctx.manager.emit('self-compaction', {
    agent: 'backend', phase: 'rewrite', reason: 'missing_details',
  });
  ctx.manager.emit('quota', {
    agent: 'backend', provider: 'claude', windows: [{
      minutes: 300, usedPercent: 3, resetsAt: '2026-09-24T09:30:00.000Z',
    }],
  });
  ctx.manager.emit('session', { agent: 'backend', sessionId: 'session-2', reason: 'switch' });
  ctx.manager.emit('approval', {
    agent: 'backend', type: 'approval', requestId: 'approval-1', tool: 'Bash',
    title: 'Run shell command', input: '{"command":"touch proof"}', source: 'builtin',
  });
  const waitingApproval = (await call('GET', '/api/user-notifications')).body.notifications
    .find(item => item.kind === 'approval');
  assert.equal(waitingApproval.closed, false);
  assert.equal(waitingApproval.body, '在等你批准：Run shell command');
  assert.equal(JSON.stringify(waitingApproval).includes('touch proof'), false);
  ctx.manager.emit('approval:resolved', {
    agent: 'backend', requestId: 'approval-1', decision: 'deny',
  });
  const closedApproval = (await call('GET', '/api/user-notifications')).body.notifications
    .find(item => item.id === waitingApproval.id);
  assert.equal(closedApproval.closed, true);

  const events = [];
  while (events.length < 16) events.push((await stream.next()).data);
  assert.deepEqual(events, [
    { type: 'tool', phase: 'start', id: 'tool-1', name: 'read', input: '{"path":"a.txt"}', ts: events[0].ts },
    { type: 'activity', phase: 'waiting_model', ts: events[1].ts },
    { type: 'thinking', phase: 'delta', id: 'thought-1', text: 'carefully', ts: events[2].ts },
    { type: 'queue:update', messages: [{ id: 'second-id', ahead: 1 }, { id: 'third-id', ahead: 2 }], ts: events[3].ts },
    { type: 'tool', phase: 'update', id: 'group-tool', name: 'bash', output: 'visible now', ts: events[4].ts },
    { type: 'chunk', text: 'group answer visible now', ts: events[5].ts },
    {
      type: 'flow', id: 'retry-1-1', kind: 'retry', text: 'retry 1/3 in 2s · raw',
      ts: '2026-10-09T14:00:00.000Z', turn: true,
    },
    { type: 'state', state: 'busy', ts: events[7].ts },
    { type: 'context', tokens: 233_000, window: 1_048_576, sessionBytes: 1_334_272, ts: events[8].ts },
    {
      type: 'compaction', phase: 'start', reason: 'manual',
      id: events[9].id, ts: events[9].ts,
    },
    {
      type: 'compaction', phase: 'end', reason: 'manual', ok: true, count: 2,
      tokensBefore: 250_000, tokensAfter: 42_000,
      id: events[9].id, ts: events[10].ts, startedAt: events[9].ts,
    },
    { type: 'self-compaction', phase: 'rewrite', reason: 'missing_details', ts: events[11].ts },
    {
      type: 'quota', provider: 'claude', windows: [{
        minutes: 300, usedPercent: 3, resetsAt: '2026-09-24T09:30:00.000Z',
      }],
      ts: events[12].ts,
    },
    { type: 'session', sessionId: 'session-2', reason: 'switch', ts: events[13].ts },
    {
      type: 'approval', requestId: 'approval-1', tool: 'Bash',
      title: 'Run shell command', input: '{"command":"touch proof"}', source: 'builtin',
      ts: events[14].ts,
    },
    { type: 'approval:resolved', requestId: 'approval-1', decision: 'deny', ts: events[15].ts },
  ]);
});

test('numbered session events persist separators in direct-message history', async (t) => {
  const local = normalizeAgent({
    id: 'local', transport: 'local', runner: 'claude', workDir: os.tmpdir(), repos: [],
  });
  const { call, ctx, base } = await boot(t, [local], {}, [local]);
  const events = await captureAgentEvents(base, 'local', 2, () => {
    ctx.manager.emit('session', {
      agent: 'local', sessionId: 'session-a', localSessionId: 'local-a',
      sessionNumber: 1, reason: 'new',
    });
    ctx.manager.emit('session', {
      agent: 'local', sessionId: 'session-b', localSessionId: 'local-b',
      sessionNumber: 2, reason: 'switch',
    });
  });
  assert.deepEqual(events, [
    {
      type: 'session', sessionId: 'session-a', localSessionId: 'local-a',
      sessionNumber: 1, reason: 'new', ts: events[0].ts,
    },
    {
      type: 'session', sessionId: 'session-b', localSessionId: 'local-b',
      sessionNumber: 2, reason: 'switch', ts: events[1].ts,
    },
  ]);

  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.deepEqual(history.map(({ role, content, metadata }) => ({
    role, content, metadata: JSON.parse(metadata),
  })), [
    {
      role: 'system', content: 'session-separator',
      metadata: { type: 'session-start', localSessionId: 'local-a', sessionNumber: 1 },
    },
    {
      role: 'system', content: 'session-separator',
      metadata: { type: 'session-start', localSessionId: 'local-b', sessionNumber: 2 },
    },
  ]);
  const filtered = (await call(
    'GET', '/api/agent/local/history?localSessionId=local-b',
  )).body.messages;
  assert.equal(filtered.length, 1);
  assert.equal(JSON.parse(filtered[0].metadata).sessionNumber, 2);
});

test('agent stream events carry a backend timestamp, and a native ts is kept verbatim', async (t) => {
  const { call, ctx, base } = await boot(t);

  const events = await captureAgentEvents(base, 'backend', 3, async () => {
    ctx.manager.emit('state', { agent: 'backend', state: 'busy' });
    ctx.manager.emit('delivery', {
      agent: 'backend', delivery: 'group', from: 'human', excerpt: 'hello',
    });
    ctx.manager.emit('flow', {
      agent: 'backend', id: 'native-ts', kind: 'progress', text: 'step',
      ts: '2026-10-23T12:00:00.000Z', turn: true, showInConversation: true,
    });
  });

  for (const event of events) {
    assert.ok(!Number.isNaN(Date.parse(event.ts)), `${event.type} carries an ISO ts`);
  }
  const delivery = events.find(({ type }) => type === 'delivery');
  assert.equal(delivery.delivery, 'group');
  assert.equal(
    events.find(({ type }) => type === 'flow').ts,
    '2026-10-23T12:00:00.000Z',
    'an event that already has a ts keeps its own clock',
  );

  const history = (await call('GET', '/api/agent/backend/history')).body.messages;
  assert.equal(history.length, 1);
  assert.equal(history[0].ts, delivery.ts, 'the broadcast ts is the persisted row ts');
});

test('a compaction pair shares one id and files its row at the start timestamp', async (t) => {
  const local = normalizeAgent({
    id: 'local', transport: 'local', runner: 'claude', workDir: os.tmpdir(), repos: [],
  });
  const { call, ctx, base } = await boot(t, [local], {}, [local]);
  const session = ctx.manager.runtime('local').ensureLocalSession();
  // Distinct stamps per call so start/end ts never collide inside one millisecond.
  let stamp = 0;
  t.mock.method(Date.prototype, 'toISOString', () => (
    `2026-10-23T12:00:${String(10 + stamp++).padStart(2, '0')}.000Z`
  ));

  const events = await captureAgentEvents(base, 'local', 2, async () => {
    ctx.manager.emit('compaction', { agent: 'local', phase: 'start', reason: 'manual' });
    ctx.manager.emit('compaction', {
      agent: 'local', phase: 'end', reason: 'manual', ok: true, count: 3,
      tokensBefore: 250_000, tokensAfter: 42_000,
    });
  });

  const [start, end] = events;
  assert.equal(start.type, 'compaction');
  assert.equal(start.phase, 'start');
  assert.equal(end.id, start.id, 'start and end share this pass\'s id');
  assert.equal(end.startedAt, start.ts);
  assert.ok(!Number.isNaN(Date.parse(end.startedAt)));

  const history = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(session)}`,
  )).body.messages;
  assert.equal(history.length, 1);
  const row = history[0];
  assert.equal(row.role, 'system');
  assert.equal(row.content, '压缩完 · 第 3 次');
  assert.equal(row.ts, start.ts, 'the row is filed where the compaction began');
  assert.deepEqual(JSON.parse(row.metadata), {
    sender: 'system',
    type: 'compaction',
    id: start.id,
    ok: true,
    count: 3,
    reason: 'manual',
    tokensBefore: 250_000,
    tokensAfter: 42_000,
    startedAt: start.ts,
    endedAt: end.ts,
    localSessionId: session,
  });

  const second = await captureAgentEvents(base, 'local', 2, async () => {
    ctx.manager.emit('compaction', { agent: 'local', phase: 'start', reason: 'manual' });
    ctx.manager.emit('compaction', {
      agent: 'local', phase: 'end', reason: 'manual', ok: true, count: 4,
    });
  });
  assert.notEqual(second[0].id, start.id, 'each pass gets its own id');
  assert.equal(second[1].id, second[0].id);
});

test('a compaction inside a background turn broadcasts and files like any other; an unfinished start leaves no row', async (t) => {
  const local = normalizeAgent({
    id: 'local', transport: 'local', runner: 'claude', workDir: os.tmpdir(), repos: [],
  });
  const { call, ctx, base } = await boot(t, [local], {}, [local]);
  ctx.manager.runtime('local').ensureLocalSession();
  let stamp = 0;
  t.mock.method(Date.prototype, 'toISOString', () => (
    `2026-10-23T12:00:${String(10 + stamp++).padStart(2, '0')}.000Z`
  ));

  const events = await captureAgentEvents(base, 'local', 5, async () => {
    ctx.manager.emit('compaction', {
      agent: 'local', phase: 'start', reason: 'auto', background: true, showReply: false,
    });
    ctx.manager.emit('compaction', {
      agent: 'local', phase: 'end', reason: 'auto', ok: true, count: 1,
      background: true, showReply: false,
    });
    ctx.manager.emit('self-compaction', { agent: 'local', phase: 'rewrite', reason: 'missing_details' });
    ctx.manager.emit('compaction', { agent: 'local', phase: 'start', reason: 'manual' });
    ctx.manager.emit('compaction', {
      agent: 'local', phase: 'end', reason: 'manual', ok: false, count: 1,
    });
  });

  assert.deepEqual(events.map(({ type, phase, reason }) => ({ type, phase, reason })), [
    { type: 'compaction', phase: 'start', reason: 'auto' },
    { type: 'compaction', phase: 'end', reason: 'auto' },
    { type: 'self-compaction', phase: 'rewrite', reason: 'missing_details' },
    { type: 'compaction', phase: 'start', reason: 'manual' },
    { type: 'compaction', phase: 'end', reason: 'manual' },
  ]);
  assert.equal(events[1].id, events[0].id);
  assert.ok(!Number.isNaN(Date.parse(events[2].ts)));
  assert.equal(events[4].id, events[3].id);

  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.deepEqual(history.map(row => [row.content, JSON.parse(row.metadata).ok, row.ts]), [
    ['压缩完 · 第 1 次', true, events[0].ts],
    ['压缩没成', false, events[3].ts],
  ], 'the background pass is filed like any other, the unfinished start leaves nothing');
});

test('new-session HTTP washes a non-empty Claude window and marks its history segment', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-route-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const raw = [{
    id: 'local', transport: 'local', runner: 'claude', workDir,
    claudeHome: path.join(workDir, 'claude-home'), compactKind: 'work', repos: [],
  }];
  const local = raw.map(normalizeAgent);
  const { call, ctx, base } = await boot(t, local, {}, raw);
  const runtime = ctx.manager.runtime('local');
  runtime.ensureLocalSession();
  runtime._sessionLedger.sessionId = 'old-cli-session';
  runtime._sessionLedger.sessionMessages = 2;
  runtime._sessionLedger.sessions[0].sessionId = 'old-cli-session';
  runtime._sessionLedger.sessions[0].sessionMessages = 2;
  runtime._saveSession();
  const oldRecord = path.join(
    local[0].claudeHome, 'projects', claudeProjectDirectory(workDir), 'old-cli-session.jsonl',
  );
  fs.mkdirSync(path.dirname(oldRecord), { recursive: true });
  fs.writeFileSync(oldRecord, 'old record\n');
  let queueRotate = false;
  let queuedRotate;
  let handoffCalls = 0;
  ctx.manager.sendBackgroundMessage = async (id, message, options) => {
    assert.equal(id, 'local');
    assert.equal(options.showReply, false);
    assert.ok(options.sessionChangeToken);
    if (queueRotate) queuedRotate = runtime.rotate();
    handoffCalls += 1;
    const target = message.match(/存到 (.+?)。/)[1];
    fs.writeFileSync(target, 'The lighthouse ledger uses a copper bookmark.');
    const fresh = new Date(Date.now() + 1000);
    fs.utimesSync(target, fresh, fresh);
    return { text: 'written' };
  };

  let response;
  const events = await captureAgentEvents(base, 'local', 5, async () => {
    response = await call('POST', '/api/agents/local/session/new', {});
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.washed, true);
  assert.ok(response.body.localSessionId);
  assert.deepEqual(events.filter(({ type }) => type === 'wash'), [
    { type: 'wash', phase: 'start', ts: events[0].ts },
    { type: 'wash', phase: 'done', localSessionId: response.body.localSessionId, ts: events.at(-1).ts },
  ]);
  assert.equal(events.find(({ type }) => type === 'session').reason, 'wash');
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  const separator = history.find(({ content }) => content === 'session-separator');
  assert.equal(JSON.parse(separator.metadata).reason, 'wash');

  const from = runtime.sessionId;
  handoffCalls = 0;
  queueRotate = true;
  const changed = await call('POST', '/api/agents/local/session/new', {});
  assert.deepEqual(queuedRotate, { queued: true });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.washed, true);
  const rotation = runtime.status();
  assert.equal(rotation.rotationStatus, 'verified');
  assert.equal(rotation.lastRotate.from, from);
  assert.equal(rotation.lastRotate.to, changed.body.sessionId);
  assert.equal(handoffCalls, 1, 'the queued rotate is settled by session/new instead of washing again');
});

test('new-session HTTP falls back with a short reason and refuses a busy mouse', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-fallback-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const raw = [{
    id: 'local', transport: 'local', runner: 'pi', workDir,
    compactKind: 'work', repos: [],
    pi: {
      provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(workDir, '.mousecrew', 'sessions', 'local'),
      extensions: [], args: [],
    },
  }];
  const local = raw.map(normalizeAgent);
  const { call, ctx, base } = await boot(t, local, {}, raw);
  const runtime = ctx.manager.runtime('local');
  runtime.ensureLocalSession();
  runtime._sessionLedger.sessionMessages = 1;
  runtime._sessionLedger.sessions[0].sessionMessages = 1;
  runtime._saveSession();
  ctx.manager.sendBackgroundMessage = async () => ({ text: 'claimed done' });

  let fallback;
  const events = await captureAgentEvents(base, 'local', 6, async () => {
    fallback = await call('POST', '/api/agents/local/session/new', {});
  });
  assert.deepEqual(fallback.body, {
    ok: true, washed: false, reason: 'no_file', previous: null,
  });
  assert.deepEqual(events.filter(({ type }) => type === 'wash'), [
    { type: 'wash', phase: 'start', ts: events.find(({ type }) => type === 'wash').ts },
    {
      type: 'wash', phase: 'rewrite', reason: 'no_file',
      ts: events.filter(({ type }) => type === 'wash')[1].ts,
    },
    {
      type: 'wash', phase: 'fallback', reason: 'no_file',
      ts: events.filter(({ type }) => type === 'wash')[2].ts,
    },
  ]);

  runtime.state = 'busy';
  const busy = await call('POST', '/api/agents/local/session/new', {});
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'agent_busy');
  assert.equal(runtime.state, 'busy');
});

test('new-session HTTP retries a failed locked wash and never creates a blank fallback', async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-retry-route-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir,
    claudeHome: path.join(workDir, 'claude-home'), compactKind: 'work', repos: [] }];
  const local = raw.map(normalizeAgent);
  const { call, ctx } = await boot(t, local, {}, raw);
  const runtime = ctx.manager.runtime('local');
  const lockedLocal = runtime.ensureLocalSession();
  runtime._sessionLedger.sessionId = 'old-cli-session';
  runtime._sessionLedger.sessionMessages = 2;
  runtime._sessionLedger.sessions[0].sessionId = 'old-cli-session';
  runtime._sessionLedger.sessions[0].sessionMessages = 2;
  runtime._saveSession();
  const oldRecord = path.join(
    local[0].claudeHome, 'projects', claudeProjectDirectory(workDir), 'old-cli-session.jsonl',
  );
  fs.mkdirSync(path.dirname(oldRecord), { recursive: true });
  fs.writeFileSync(oldRecord, 'old record\n');
  assert.equal(runtime.markWashFailure({
    reason: 'prewrite_exited', detail: 'EXIT_7', at: '2026-10-23T00:00:00.000Z',
    current: 171_234, limit: 200_000, by: 'tokens',
  }), true);
  assert.equal(runtime.failWashFallback('no_file'), true);
  let retries = 0;
  ctx.manager.retryHandoffPrewrite = (_id, candidate) => {
    retries += 1;
    return candidate.prepareWashRetry();
  };
  ctx.manager.takeHandoffPrewrite = async () => null;
  ctx.manager.sendBackgroundMessage = async (_id, message, options) => {
    if (!options.showReply) {
      const target = message.match(/存到 (.+?)。/)[1];
      fs.writeFileSync(target, 'Retry keeps the amber map.');
      const fresh = new Date(Date.now() + 1000);
      fs.utimesSync(target, fresh, fresh);
    }
    return { text: 'done' };
  };

  const response = await call('POST', '/api/agents/local/session/new', {});
  assert.equal(response.status, 200);
  assert.equal(response.body.washed, true);
  assert.equal(retries, 1);
  assert.equal(runtime.washLocked(), false);
  assert.notEqual(runtime.localSessionId, lockedLocal);
  assert.equal(runtime.switchSession(lockedLocal).ok, true);
  assert.equal(runtime.washLocked(), true, 'the incident remains attached only to the old session');
  runtime.state = 'busy';
  const busy = await call('POST', '/api/agents/local/session/new', {});
  assert.equal(busy.status, 409);
  assert.equal(retries, 1, 'busy retry is rejected before a new attempt starts');
});

test('approval answers distinguish invalid, unknown, resolved, and pending requests', async (t) => {
  const roster = [{
    id: 'local', displayName: 'Local', transport: 'local', runner: 'claude',
    workDir: '/tmp/mousecrew-approval-route',
  }];
  const { call, ctx } = await boot(t, roster.map(normalizeAgent), {}, roster);
  const runtime = ctx.manager.runtime('local');
  runtime.state = 'waiting_approval';
  runtime.pendingApprovals.set('pending', {
    requestId: 'pending', tool: 'Bash', title: 'Run shell command',
    input: '{"command":"touch proof"}', source: 'builtin', protocol: { input: {} },
  });
  const status = await call('GET', '/api/agents/local/status');
  assert.equal(status.body.state, 'waiting_approval');
  assert.deepEqual(status.body.approvals, [{
    type: 'approval', requestId: 'pending', tool: 'Bash',
    title: 'Run shell command', input: '{"command":"touch proof"}', source: 'builtin',
  }]);

  const writes = [];
  runtime.proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  assert.equal((await call(
    'POST', '/api/agent/local/approval/pending', { decision: 'sometimes' },
  )).status, 400);
  assert.equal((await call(
    'POST', '/api/agent/local/approval/missing', { decision: 'allow' },
  )).status, 404);
  for (const decision of ['allow', 'deny', 'allow_session']) {
    runtime.pendingApprovals.set(decision, {
      requestId: decision, tool: 'Bash', title: 'Run shell command',
      input: '{"command":"touch proof"}', source: 'builtin',
      key: 'builtin\0\0Bash', protocol: { input: { command: 'touch proof' } },
    });
    const answered = await call('POST', `/api/agent/local/approval/${decision}`, { decision });
    assert.deepEqual(answered, {
      status: 200, body: { ok: true, requestId: decision, decision },
    });
  }
  assert.equal(writes.length, 3);
  assert.equal((await call(
    'POST', '/api/agent/local/approval/allow', { decision: 'deny' },
  )).status, 409);
  assert.equal((await call(
    'POST', '/api/agent/missing/approval/request', { decision: 'allow' },
  )).status, 404);
});

test('a direct local turn broadcasts one reply and keeps it in direct-message history', async (t) => {
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-direct-local',
  }].map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  const runtime = ctx.manager.runtime('local');
  runtime.send = async (message, options) => {
    assert.equal(options.source, 'dm');
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    const text = message === 'hello' ? 'direct reply' : 'later reply';
    ctx.manager.emit('done', { agent: 'local', text });
    return { text, localSessionId };
  };

  const events = await captureAgentEvents(base, 'local', 1, async () => {
    const result = await call('POST', '/api/agent/local/chat', {
      message: 'hello', clientMessageId: '00000000-0000-4000-8000-000000000001',
    });
    assert.equal(result.status, 200);
  });

  assert.deepEqual(events, [{ type: 'reply', text: 'direct reply', ts: events[0].ts }]);
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.deepEqual(history.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'direct reply' },
  ]);
  const firstLocal = JSON.parse(history[0].metadata).localSessionId;
  assert.ok(firstLocal);
  assert.equal(JSON.parse(history[0].metadata).clientMessageId, '00000000-0000-4000-8000-000000000001');
  assert.equal(JSON.parse(history[1].metadata).localSessionId, firstLocal);

  runtime.newSession();
  await call('POST', '/api/agent/local/chat', { message: 'later' });
  const filtered = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(firstLocal)}`,
  )).body.messages;
  assert.deepEqual(filtered.map(({ content }) => content), ['hello', 'direct reply']);
});