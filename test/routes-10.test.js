const { CREW, EventEmitter, PROJECTS, assert, boot, captureAgentEvents, crypto, flushEventLoop, fs, git, newOrder, normalizeAgent, once, os, path, perms, png, start, test } = require('./routes-helpers.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');


function originalEntries(ctx, id) {
  const backup = require('../src/lib/db-backup').runDailyBackup({ db: ctx.store.db, dbPath: ctx.config.dbPath });
  assert.equal(ctx.conversationArchive.backfill(backup).ready, true);
  return ctx.conversationArchive.sourceFor(ctx.manager.get(id));
}

test('database cutover leaves an existing old archive byte-identical after a real chat write', async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-existing-originals-'));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const roster = [{ id: 'mouse', displayName: 'Mouse', workspace: 'desk',
    transport: 'terminal', terminal: { adapter: 'none' } }];
  const { call, ctx, dir } = await boot(t, roster.map(agent => normalizeAgent(agent, workspaces)),
    {}, { workspaces, agents: roster });
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const file = path.join(dir, 'archive', 'desk.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ messageId: 999, windowId: 'mouse', speaker: 'Mouse',
    at: '2026-01-01T00:00:00.000Z', content: 'old archive original', source: 'App' })}\n`);
  const before = fs.readFileSync(file);
  assert.deepEqual(originalEntries(ctx, 'mouse').map(entry => entry.content), ['old archive original']);
  const sent = await call('POST', '/api/agent/mouse/chat', { message: 'new database original' });
  assert.equal(sent.status, 200);
  assert.equal(fs.statSync(file).size, before.length);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(ctx.conversationArchive.sourceFor(ctx.manager.get('mouse')).map(entry => entry.content),
    ['old archive original', 'new database original']);
});

test('workspace originals include post, self-wake and heartbeat replies but exclude other background callers', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-caller-route-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const raw = [{
    id: 'mouse', displayName: '小鼠', workspace: 'desk', transport: 'local',
    runner: 'claude', model: 'opus', workDir,
  }];
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const { call, ctx, dir } = await boot(t, crew, {}, { workspaces, agents: raw });

  assert.equal((await call('POST', '/api/dm/mouse/post', { content: '主动说的话' })).status, 200);
  for (const caller of [
    'self-wake', 'group:bridge', 'heartbeat:bridge', 'heartbeat', 'meeting', 'wash',
    'order:wake', 'order:nudge',
  ]) {
    ctx.manager.emit('done', {
      agent: 'mouse', text: `${caller} 的回话`, background: true, showReply: true, caller,
    });
  }
  ctx.manager.emit('flow', {
    agent: 'mouse', showInConversation: true, turn: false,
    kind: 'progress', text: '系统小字', ts: new Date().toISOString(),
  });

  const entries = originalEntries(ctx, 'mouse');
  assert.deepEqual(entries.map(entry => entry.content), ['主动说的话', 'self-wake 的回话', 'heartbeat:bridge 的回话', 'heartbeat 的回话']);
  assert.equal(fs.existsSync(path.join(dir, 'archive', 'desk.jsonl')), false);
  const history = (await call('GET', '/api/agent/mouse/history')).body.messages;
  assert.equal(history.some(message => message.content === 'group:bridge 的回话'), true);
  assert.equal(history.some(message => message.content === '系统小字'), true);
});

test('a silent App-group follow-up is not filed or marked as answered in the group', async (t) => {
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: os.tmpdir() }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const flows = [];
  ctx.manager.on('flow', event => flows.push(event));
  ctx.manager.emit('done', {
    agent: 'local', text: '「 不回群 」。', attachments: [], group: true,
    caller: 'group:app-followup', localSessionId: ctx.manager.runtime('local').ensureLocalSession(),
  });
  await flushEventLoop();

  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.equal(history.some(message => message.content.includes('不回群')), false);
  assert.equal(flows.some(event => event.text === '这句回在群里了'), false);
});

test('the 这句回在群里了 line names the group turn it closes, stored and live', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-group-turn-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const raw = [{ id: 'mouse', displayName: '小鼠', workspace: 'desk', transport: 'local', runner: 'claude', model: 'opus', workDir }];
  const { call, ctx, base } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  const turn = { version: 1, id: 'turn-g2', startedAt: new Date().toISOString(), items: [] };
  const events = await captureAgentEvents(base, 'mouse', 2, async () => {
    ctx.manager.emit('done', { agent: 'mouse', text: '回好了', group: true, turn, caller: 'order:wake' });
  });
  assert.deepEqual(events.map(event => [event.type, event.text, event.turnId]),
    [['reply', '回好了', undefined], ['flow', '这句回在群里了', 'turn-g2']]);
  const history = (await call('GET', '/api/agent/mouse/history')).body.messages;
  const line = history.find(message => message.content === '这句回在群里了');
  assert.equal(JSON.parse(line.metadata).executionTurnId, 'turn-g2');
});

test('a group-woken turn streams into the window, files the reply marked as answered in the group, and skips the archive', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-group-visible-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const raw = [{
    id: 'mouse', displayName: '小鼠', workspace: 'desk', transport: 'local',
    runner: 'claude', model: 'opus', workDir,
  }];
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const telegram = new EventEmitter();
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  const { call, ctx, dir, base } = await boot(t, crew, {}, { workspaces, agents: raw }, { telegram });

  const events = await captureAgentEvents(base, 'mouse', 5, async () => {
    ctx.manager.emit('delivery', {
      agent: 'mouse', delivery: 'group', from: 'human', excerpt: '@小鼠 看看这个',
    });
    ctx.manager.emit('delta', { agent: 'mouse', text: '我看看', group: true, turnId: 'turn-g1' });
    ctx.manager.emit('tool', {
      agent: 'mouse', phase: 'start', id: 'tool-g1', name: 'read', input: '{}', group: true,
    });
    ctx.manager.emit('done', {
      agent: 'mouse', text: '看完了，都好。', group: true, turnId: 'turn-g1', caller: 'order:wake',
    });
  });
  assert.deepEqual(events.map(event => event.type), ['delivery', 'chunk', 'tool', 'reply', 'flow']);
  assert.equal(events[0].text, '收到一条群消息：human：@小鼠 看看这个');
  assert.deepEqual(events[1], { type: 'chunk', text: '我看看', turnId: 'turn-g1', ts: events[1].ts });
  assert.deepEqual(events[2], { type: 'tool', phase: 'start', id: 'tool-g1', name: 'read', input: '{}', ts: events[2].ts });
  assert.equal(events[3].text, '看完了，都好。');
  assert.equal(events[4].text, '这句回在群里了');

  const history = (await call('GET', '/api/agent/mouse/history')).body.messages;
  const filed = history.find(message => message.content === '看完了，都好。');
  assert.ok(filed, 'group reply must be filed into the window');
  const filedMetadata = JSON.parse(filed.metadata);
  assert.equal(filedMetadata.caller, 'order:wake');
  assert.equal(filedMetadata.group, true);
  assert.equal(history.some(message => message.content === '这句回在群里了'), true);
  assert.equal(history.some(message => message.content === '收到一条群消息：human：@小鼠 看看这个'), true);

  const entries = originalEntries(ctx, 'mouse');
  assert.equal(entries.some(entry => entry.content === '看完了，都好。'), false, 'group replies stay out of the archive');
  assert.equal(entries.some(entry => entry.content === '这句回在群里了'), false);
  assert.deepEqual(sent, [], 'group replies are never forwarded to Telegram');
});

test('a nudge-woken turn files its reply with caller order:nudge, also outside the archive', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-nudge-visible-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const raw = [{
    id: 'mouse', displayName: '小鼠', workspace: 'desk', transport: 'local',
    runner: 'claude', model: 'opus', workDir,
  }];
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const { call, ctx, dir, base } = await boot(t, crew, {}, { workspaces, agents: raw });
  const events = await captureAgentEvents(base, 'mouse', 3, async () => {
    ctx.manager.emit('delivery', {
      agent: 'mouse', delivery: 'group', from: 'system', excerpt: '@小鼠 ORD-999 “换钥匙” is waiting on you.',
    });
    ctx.manager.emit('delta', { agent: 'mouse', text: '在看了', group: true, turnId: 'turn-n1' });
    ctx.manager.emit('done', {
      agent: 'mouse', text: '催办收到，这就去。', group: true, turnId: 'turn-n1', caller: 'order:nudge',
    });
  });
  assert.equal(events[0].text, '收到一条群消息：system：@小鼠 ORD-999 “换钥匙” is waiting on you.');
  assert.equal(events[1].text, '在看了');
  assert.equal(events[2].text, '催办收到，这就去。');
  const history = (await call('GET', '/api/agent/mouse/history')).body.messages;
  const filed = history.find(message => message.content === '催办收到，这就去。');
  assert.equal(JSON.parse(filed.metadata).caller, 'order:nudge');
  const entries = originalEntries(ctx, 'mouse');
  assert.equal(entries.some(entry => entry.content === '催办收到，这就去。'), false);
});

test('a group turn whose process dies mid-reply is filed in the window once, posted to the group once, and kept out of telegram and the archive', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-group-partial-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const raw = [{
    id: 'mouse', displayName: '小鼠', workspace: 'desk', transport: 'local',
    runner: 'claude', model: 'opus', workDir,
  }];
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const telegram = new EventEmitter();
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  const { call, ctx, dir } = await boot(t, crew, {}, { workspaces, agents: raw }, { telegram });
  let proc;
  ctx.manager.deps.spawn = () => (proc = createFakeProcess());

  const mention = await call('POST', '/api/group/chat', { message: '@小鼠 看看这个' });
  assert.equal(mention.status, 200);
  assert.deepEqual(mention.body.mentions, ['mouse']);
  await flushEventLoop();
  assert.ok(proc, 'the group wake spawned the runner');
  proc.say({ type: 'system', subtype: 'init', session_id: 'group-partial-session' });
  await flushEventLoop();
  proc.say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '看到一半——' } },
  });
  await flushEventLoop();
  proc.emit('close', 1);
  await flushEventLoop();
  await flushEventLoop();

  const groupReplies = ctx.store.db.prepare(
    "SELECT content FROM messages WHERE channel = 'group' AND role = 'assistant'",
  ).all();
  assert.deepEqual(groupReplies.map(({ content }) => content), ['看到一半——']);

  const history = (await call('GET', '/api/agent/mouse/history')).body.messages;
  const copies = history.filter(({ content }) => content === '看到一半——');
  assert.equal(copies.length, 1, 'the window files the partial exactly once');
  const metadata = JSON.parse(copies[0].metadata);
  assert.equal(metadata.caller, 'group');
  assert.equal(metadata.group, true);
  assert.equal(metadata.turn.incomplete, true);
  assert.equal(metadata.localSessionId, ctx.manager.runtime('mouse').localSessionId);
  assert.equal(history.some(({ content }) => content === '这句回在群里了'), true);
  assert.equal(history.some(({ content }) => content === '收到一条群消息：human：@小鼠 看看这个'), true);

  const archiveEntries = originalEntries(ctx, 'mouse');
  assert.equal(archiveEntries.some(entry => entry.content === '看到一半——'), false);
  assert.deepEqual(sent, [], 'group partials are never forwarded to Telegram');
});

test('workspace archive groups windows by workspace and separates different workspaces', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-files-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [
    { id: 'shared', displayName: 'Shared', workDir: path.join(root, 'shared') },
    { id: 'other', displayName: 'Other', workDir: path.join(root, 'other') },
  ];
  const raw = [
    { id: 'one', displayName: 'One', workspace: 'shared', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'two', displayName: 'Two', workspace: 'shared', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'three', displayName: 'Three', workspace: 'other', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const { call, ctx, dir } = await boot(t, crew, {}, { workspaces, agents: raw });
  for (const id of ['one', 'two', 'three']) {
    assert.equal((await call('POST', `/api/agent/${id}/chat`, { message: `${id} 原话` })).status, 200);
  }
  const shared = JSON.stringify(originalEntries(ctx, 'one'));
  const other = JSON.stringify(originalEntries(ctx, 'three'));
  assert.equal(fs.existsSync(path.join(dir, 'archive')), false);
  assert.match(shared, /one 原话/);
  assert.match(shared, /two 原话/);
  assert.doesNotMatch(shared, /three 原话/);
  assert.match(other, /three 原话/);
});

test('archive read failure does not redirect chat writes and retry cuts over without changing the archive', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-failure-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir: root }];
  const raw = [{
    id: 'mouse', displayName: 'Mouse', workspace: 'desk', transport: 'terminal',
    terminal: { adapter: 'none' },
  }];
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const { call, ctx, dir } = await boot(t, crew, {}, { workspaces, agents: raw });
  const archiveDirectory = path.join(dir, 'archive');
  fs.writeFileSync(archiveDirectory, 'blocks the archive directory');
  const secret = '这句原话不能进错误日志';

  const sent = await call('POST', '/api/agent/mouse/chat', { message: secret });
  assert.equal(sent.status, 200);
  assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-mouse'").get().n, 1);
  assert.equal(ctx.conversationArchive.backfill({ created: 'isolated-fixture' }).ready, false);
  const log = fs.readFileSync(path.join(dir, 'server-log.jsonl'), 'utf8');
  assert.match(log, /conversation-archive/);
  assert.equal(log.includes(secret), false);

  fs.unlinkSync(archiveDirectory);
  assert.match(JSON.stringify(originalEntries(ctx, 'mouse')), new RegExp(secret));
  assert.equal(fs.existsSync(archiveDirectory), false);
});

test('direct-message routes reject redirected attachment roots', async (t) => {
  const readWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-direct-root-read-'));
  const writeWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-direct-root-write-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-direct-root-outside-'));
  t.after(() => {
    fs.rmSync(readWorkDir, { recursive: true, force: true });
    fs.rmSync(writeWorkDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const otherRoot = path.join(readWorkDir, '.mousecrew', 'uploads', 'other');
  const secret = path.join(otherRoot, 'batch', 'secret.txt');
  fs.mkdirSync(path.dirname(secret), { recursive: true });
  fs.writeFileSync(secret, 'other window');
  const readRoot = path.join(readWorkDir, '.mousecrew', 'uploads', 'reader');
  fs.symlinkSync(otherRoot, readRoot, 'dir');
  fs.symlinkSync(outside, path.join(writeWorkDir, '.mousecrew'), 'dir');

  const roster = [
    { id: 'reader', transport: 'local', runner: 'claude', workDir: readWorkDir },
    { id: 'writer', transport: 'local', runner: 'claude', workDir: writeWorkDir },
  ].map(normalizeAgent);
  const { call } = await boot(t, roster);
  const disguised = path.join(readRoot, path.relative(otherRoot, secret));
  assert.equal((await call(
    'GET', `/api/agent/reader/attachment?path=${encodeURIComponent(disguised)}`,
  )).status, 404);

  const write = await call('POST', '/api/agent/writer/chat', {
    attachments: [{
      name: 'escape.txt', type: 'text/plain', data: Buffer.from('escape').toString('base64'),
    }],
  });
  assert.equal(write.status, 500);
  assert.match(write.body.error, /plain directories inside the workspace/);
  assert.equal(fs.existsSync(path.join(outside, 'uploads')), false);
});

test('attachment storage initialization failures return JSON without history or queue writes', async (t) => {
  const missingWorkDir = path.join(
    os.tmpdir(), `mousecrew-missing-attachment-workspace-${crypto.randomUUID()}`,
  );
  const roster = [{
    id: 'local', transport: 'local', runner: 'claude', workDir: missingWorkDir,
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, roster);
  const runtime = ctx.manager.runtime('local');
  let sends = 0;
  runtime.send = async () => { sends += 1; };

  const response = await call('POST', '/api/agent/local/chat', {
    attachments: [{
      name: 'note.txt', type: 'text/plain', data: Buffer.from('note').toString('base64'),
    }],
  });

  assert.equal(response.status, 500);
  assert.match(response.body.error, /^attachment storage failed: /);
  assert.equal((await call('GET', '/api/agent/local/history')).body.messages.length, 0);
  assert.equal(sends, 0);
});

test('a background-completion reply uses visible background persistence in its execution session', async (t) => {
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'pi', workDir: '/tmp/mousecrew-proactive-local',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-proactive-sessions' },
  }].map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  const runtime = ctx.manager.runtime('local');
  const session = runtime.ensureLocalSession();
  const events = await captureAgentEvents(base, 'local', 1, async () => {
    ctx.manager.emit('done', {
      agent: 'local', text: 'background result', background: true, showReply: true,
      localSessionId: session,
    });
  });
  assert.deepEqual(events, [{ type: 'reply', text: 'background result', ts: events[0].ts }]);
  const history = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(session)}`,
  )).body.messages;
  assert.deepEqual(history.map(({ role, content }) => ({ role, content })), [
    { role: 'assistant', content: 'background result' },
  ]);
  assert.equal(JSON.parse(history[0].metadata).localSessionId, session);
});

test('image-only direct and visible background replies share SSE, history, and Telegram attachments', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-image-only-replies-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'claude', workDir,
  }].map(normalizeAgent);
  const telegram = new EventEmitter();
  const sent = [];
  telegram.send = async (...args) => { sent.push(args); return true; };
  const { call, ctx, base } = await boot(t, localCrew, {}, localCrew, { telegram });
  const runtime = ctx.manager.runtime('local');
  const session = runtime.ensureLocalSession();
  const records = ['direct', 'background-completion', 'background', 'hidden'].map((name) => ({
    name: `${name}.png`, type: 'image/png', size: name.length,
    path: path.join(workDir, `${name}.png`),
  }));
  runtime.send = async (_message, options) => {
    options.onStart(session);
    const result = { text: '', localSessionId: session, attachments: [records[0]] };
    ctx.manager.emit('done', { agent: 'local', ...result });
    return result;
  };

  const events = await captureAgentEvents(base, 'local', 3, async () => {
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'send a picture' })).status, 200);
    ctx.manager.emit('done', {
      agent: 'local', text: '', background: true, showReply: true, localSessionId: session,
      attachments: [records[1]],
    });
    ctx.manager.emit('done', {
      agent: 'local', text: '', background: true, showReply: true, localSessionId: session,
      attachments: [records[2]],
    });
    ctx.manager.emit('done', {
      agent: 'local', text: '', background: true, showReply: false, localSessionId: session,
      attachments: [records[3]],
    });
  });
  assert.deepEqual(events, records.slice(0, 3).map((record, index) => ({
    type: 'reply', text: '', attachments: [record], ts: events[index].ts,
  })));

  const history = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(session)}`,
  )).body.messages;
  assert.deepEqual(history.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: 'send a picture' },
    { role: 'assistant', content: '' },
    { role: 'assistant', content: '' },
    { role: 'assistant', content: '' },
  ]);
  assert.deepEqual(
    history.filter(({ role }) => role === 'assistant')
      .map(({ metadata }) => JSON.parse(metadata).attachments),
    records.slice(0, 3).map(record => [record]),
  );
  assert.deepEqual(sent, records.slice(0, 3).map(record => ['local', '', [record]]));
});

test('queued rotation keeps direct-message history in the session that executed each turn', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-direct-rotate-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const raw = [{
    id: 'local', transport: 'local', runner: 'claude', workDir,
  }];
  const localCrew = raw.map(normalizeAgent);
  const { call, ctx } = await boot(t, localCrew, {}, raw);
  const processes = [];
  let nextSession = 1;
  ctx.manager.deps.spawn = () => {
    const proc = createFakeProcess();
    processes.push(proc);
    return proc;
  };
  ctx.manager.deps.washSession = async (manager, id) => {
    const runtime = manager.runtime(id);
    const token = runtime.beginSessionChange();
    assert.ok(token);
    const sessionId = `washed-cli-${nextSession++}`;
    assert.equal(runtime.adoptSession(sessionId, null, 'claude'), true);
    const target = runtime.listSessions().sessions.find(session => session.sessionId === sessionId);
    assert.equal(runtime.switchSession(target.localSessionId, 'wash', token).ok, true);
    runtime.endSessionChange(token);
    return { status: 'done' };
  };
  const runtime = ctx.manager.runtime('local');

  await call('POST', '/api/agent/local/chat', { message: 'current-question' });
  await flushEventLoop();
  processes[0].say({ type: 'system', subtype: 'init', session_id: 'old-cli' });
  const oldLocalSessionId = runtime.localSessionId;
  await call('POST', '/api/agent/local/chat', { message: 'queued-before-rotate' });
  assert.deepEqual((await call('POST', '/api/agents/local/session/rotate', {})).body, { queued: true });
  await call('POST', '/api/agent/local/chat', { message: 'queued-after-rotate' });

  processes[0].say({ type: 'result', result: 'current-answer', session_id: 'old-cli' });
  await flushEventLoop();
  processes[0].say({ type: 'result', result: 'before-answer', session_id: 'old-cli' });
  await flushEventLoop();
  processes[0].say({ type: 'result', result: 'after-answer', session_id: 'old-cli' });
  for (let pass = 0; pass < 20 && !runtime.status().lastRotate; pass++) await flushEventLoop();

  const newLocalSessionId = runtime.localSessionId;
  assert.notEqual(newLocalSessionId, oldLocalSessionId);
  assert.equal(runtime.status().lastRotate.ok, true);
  await call('POST', '/api/agent/local/chat', { message: 'after-wash-question' });
  await flushEventLoop();
  processes.at(-1).say({
    type: 'result', result: 'after-wash-answer', session_id: runtime.sessionId,
  });
  await flushEventLoop();

  const oldHistory = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(oldLocalSessionId)}`,
  )).body.messages;
  const newHistory = (await call(
    'GET', `/api/agent/local/history?localSessionId=${encodeURIComponent(newLocalSessionId)}`,
  )).body.messages;
  assert.deepEqual(oldHistory.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: 'current-question' },
    { role: 'system', content: 'session-separator' },
    { role: 'user', content: 'queued-before-rotate' },
    { role: 'user', content: 'queued-after-rotate' },
    { role: 'assistant', content: 'current-answer' },
    { role: 'assistant', content: 'before-answer' },
    { role: 'assistant', content: 'after-answer' },
  ]);
  assert.deepEqual(newHistory.map(({ role, content }) => ({ role, content })), [
    { role: 'system', content: 'session-separator' },
    { role: 'user', content: 'after-wash-question' },
    { role: 'assistant', content: 'after-wash-answer' },
  ]);
  assert.deepEqual(
    [oldHistory, newHistory].map(history => JSON.parse(
      history.find(({ content }) => content === 'session-separator').metadata,
    ).sessionNumber),
    [1, 2],
  );
  assert.equal(
    JSON.parse(newHistory.find(({ content }) => content === 'session-separator').metadata).reason,
    'wash',
  );
  for (const message of [...oldHistory, ...newHistory]) {
    assert.equal(JSON.parse(message.metadata).localSessionId,
      oldHistory.includes(message) ? oldLocalSessionId : newLocalSessionId);
  }
  assert.equal(
    [...oldHistory, ...newHistory].some(message => (
      JSON.parse(message.metadata).type === 'process-error'
    )),
    false,
  );
});

test('a group-triggered local turn broadcasts one reply to the agent stream', async (t) => {
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-group-local',
  }].map(normalizeAgent);
  const { call, ctx, base } = await boot(t, localCrew);
  const runtime = ctx.manager.runtime('local');
  runtime.send = async (message, options) => {
    assert.equal(message, '[group] human: @local hello');
    assert.equal(options.source, 'group');
    options.onStart();
    ctx.manager.emit('done', { agent: 'local', text: 'group reply', group: true, caller: 'group' });
    return { text: 'group reply' };
  };

  const events = await captureAgentEvents(base, 'local', 3, async () => {
    const result = await call('POST', '/api/group/chat', { message: '@local hello' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.mentions, ['local']);
  });

  assert.deepEqual(events, [
    { type: 'delivery', delivery: 'group', text: '收到一条群消息：human：@local hello', ts: events[0].ts },
    { type: 'reply', text: 'group reply', ts: events[1].ts },
    {
      type: 'flow', turn: false, kind: 'progress', text: '这句回在群里了', ts: events[2].ts,
    },
  ]);
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.deepEqual(history.map(({ role, content, metadata }) => ({
    role, content, caller: JSON.parse(metadata).caller ?? null, group: JSON.parse(metadata).group ?? null,
  })), [
    { role: 'system', content: '收到一条群消息：human：@local hello', caller: null, group: null },
    { role: 'assistant', content: 'group reply', caller: 'group', group: true },
    { role: 'system', content: '这句回在群里了', caller: null, group: null },
  ]);
});

test('abort distinguishes idle, unsupported, and accepted turns', async (t) => {
  const localCrew = [{
    id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-abort-route',
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, localCrew);
  const runtime = ctx.manager.runtime('local');

  let result = await call('POST', '/api/agent/local/abort');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: false, reason: 'idle' });

  runtime.abort = () => ({ ok: false, reason: 'unsupported' });
  result = await call('POST', '/api/agent/local/abort');
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, { ok: false, reason: 'unsupported' });

  runtime.abort = () => ({ ok: true });
  result = await call('POST', '/api/agent/local/abort');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true });
});

test('restart and wake routes: per-turn runner gets 409, remote and unknown get 404', async (t) => {
  const crew = [
    { id: 'local', transport: 'local', runner: 'claude', workDir: '/tmp/mousecrew-rw-route' },
    { id: 'one-shot', transport: 'local', runner: 'exec', workDir: '/tmp/mousecrew-rw-route', exec: { command: 'true' } },
    { id: 'faraway', transport: 'remote', runner: 'claude' },
  ].map(normalizeAgent);
  const { call, ctx } = await boot(t, crew);
  const runtime = ctx.manager.runtime('local');

  for (const door of ['restart', 'wake']) {
    let result = await call('POST', `/api/agent/one-shot/${door}`);
    assert.equal(result.status, 409, `${door} on a per-turn runner`);
    assert.deepEqual(result.body, { ok: false, reason: 'no-persistent-process' });

    result = await call('POST', `/api/agent/faraway/${door}`);
    assert.equal(result.status, 404, `${door} on a remote worker`);
    result = await call('POST', `/api/agent/nobody/${door}`);
    assert.equal(result.status, 404, `${door} on an unknown agent`);
  }

  runtime.restart = () => ({ ok: true, interrupted: false });
  let result = await call('POST', '/api/agent/local/restart');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, interrupted: false });

  runtime.wake = () => ({ ok: false, reason: 'already-running' });
  result = await call('POST', '/api/agent/local/wake');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: false, reason: 'already-running' });
});

test('configured projects merge into the registry, list with the full shape, and number independently', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  assert.deepEqual((await call('GET', '/api/projects')).body, PROJECTS.map(project => ({
    ...project, folder: project.name, description: '', archived: false, repos: [],
  })));
  assert.deepEqual(
    (({ id, name, prefix }) => ({ id, name, prefix }))(ctx.projectRegistry.find('app')),
    PROJECTS[0],
  );

  const app1 = await newOrder(call, { project_id: 'app' });
  const docs1 = await newOrder(call, { project_id: 'docs' });
  const app2 = await newOrder(call, { project_id: 'app' });
  assert.deepEqual([app1, docs1, app2], ['APP-001', 'DOC-001', 'APP-002']);

  const appOrders = (await call('GET', '/api/orders?open=1&project_id=app')).body;
  assert.deepEqual(appOrders.map((order) => order.id).sort(), ['APP-001', 'APP-002']);
  assert.ok(appOrders.every((order) => order.project_id === 'app'));
});

test('project candidate routes read fail-closed consent and persist only valid choices', async (t) => {
  const seen = [];
  const response = {
    candidates: [{
      repo: '/repo', name: 'repo', dirs: ['/repo'], sources: ['workspace'],
      lastActiveAt: '2026-10-23T00:00:00.000Z',
    }],
    skipped: [{ source: 'git', reason: 'timeout', count: 1 }],
  };
  const { call, dir } = await boot(t, CREW, { projects: PROJECTS }, CREW, {
    projectCandidates: {
      async discover(consent) {
        seen.push(consent);
        return { consent, ...response };
      },
    },
  });

  assert.deepEqual((await call('GET', '/api/projects/candidates')).body, { consent: 'unasked', ...response });
  assert.equal(seen.at(-1), 'unasked');
  const invalid = await call('PUT', '/api/projects/discovery-consent', { allow: 'yes' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, 'invalid_discovery_consent');
  assert.equal(fs.existsSync(path.join(dir, 'project-discovery.json')), false);

  const saved = await call('PUT', '/api/projects/discovery-consent', { allow: true });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { consent: 'yes' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'project-discovery.json'), 'utf8')),
    { allow: true });
  assert.deepEqual((await call('GET', '/api/projects/candidates')).body, { consent: 'yes', ...response });
  assert.equal(seen.at(-1), 'yes');
  assert.deepEqual((await call('PUT', '/api/projects/discovery-consent', { allow: false })).body,
    { consent: 'no' });
  assert.deepEqual((await call('GET', '/api/projects/candidates')).body, { consent: 'no', ...response });
  assert.equal(seen.at(-1), 'no');
});

test('discovery consent write failures expose only the error code', async (t) => {
  // 写不进去的只有同意记录自己那一层：数据目录整个设成写不了时，Windows 夹具会给
  // 同层的 auth.json 也加一条本人的「拒绝」，令牌检查见了就回 401，请求走不到这里。
  const consentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-consent-'));
  t.after(() => fs.rmSync(consentDir, { recursive: true, force: true }));
  const { call, dir } = await boot(t, CREW, { projectDiscoveryFile: path.join(consentDir, 'project-discovery.json') });
  await perms.restrictingAsync(consentDir, 0o555, 0o755, async () => {
    const failed = await call('PUT', '/api/projects/discovery-consent', { allow: true });
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, { error: perms.errno('EACCES') });
    assert.equal(JSON.stringify(failed.body).includes(consentDir), false);
    assert.equal(JSON.stringify(failed.body).includes(dir), false);
  });
});