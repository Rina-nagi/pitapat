'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');

const { piSignal } = require('./fixtures/pi-fixture');
const { startBackground } = require('./retract-real-state-fixture.cjs');

test('terminal and bridged private messages, and remote after terminal direct insertion, are rejected', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-unsupported-'));
  const raw = [
    { id: 'remote', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'terminal', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const { call, ctx } = await boot(t, raw.map(item => normalizeAgent(item)), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const issued = await call('POST', '/api/device-keys', { name: 'fixture device', issueId: require('node:crypto').randomUUID() });
  assert.equal(issued.status, 200);
  const pushed = await call('POST', '/api/group/roster', { device: 'fixture-device', entries: [
    { id: 'bridged', mouse: 'fixture-mouse', name: 'Fixture mouse', kind: 'main' },
  ] }, { token: issued.body.key });
  assert.equal(pushed.status, 200);
  raw.push({ id: 'bridged', transport: 'terminal', bridged: true });
  for (const item of raw) await t.test(item.id, async () => {
    const cfg = ctx.manager.get(item.id);
    assert.equal(cfg.transport, item.transport);
    if (item.runner) assert.equal(cfg.runner, item.runner);
    if (item.bridged) assert.equal(cfg.bridged, true);
    const sent = await call('POST', `/api/agent/${item.id}/chat`, { message: 'human private message' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    if (item.id === 'remote') {
      const updated = normalizeAgent({ id: 'remote', transport: 'remote' });
      assert.ok(ctx.manager.updateConfig(item.id, updated, false));
      assert.equal(ctx.manager.get(item.id).transport, 'remote');
    }
    const target = ctx.store.msg.all.all(`dm-${item.id}`).find(row => row.content === 'human private message');
    assert.ok(target);
    assert.equal(JSON.parse(target.metadata).dm, true);
    const messageId = target.id;
    const before = ctx.store.msg.all.all(`dm-${item.id}`);
    for (const operation of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/${item.id}/rounds/${operation}`, { messageId });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.code, 'unsupported_window');
      assert.match(result.body.error, /这种窗口不能撤回/);
      assert.equal((await call('POST', `/api/agent/${item.id}/rounds/${operation}`, { messageId: 987654321 })).status, 404);
    }
    assert.deepEqual(ctx.store.msg.all.all(`dm-${item.id}`), before);
  });
});

test('idle Kiro and sessionless exec windows reject their real private message', async t => {
  for (const runner of ['acp', 'exec']) await t.test(runner, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-unsupported-local-'));
    const raw = [{ id: 'local', transport: 'local', runner, workDir: root,
      ...(runner === 'exec' ? { exec: { command: '/bin/true' } } : { acp: { provider: 'kiro', env: { HOME: root } } }) }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.manager.deps.acpQuotas.kiro = { get: async () => null };
    ctx.manager.deps.spawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
      if (runner === 'exec') {
        proc.stdin.on('data', () => {});
        proc.stdin.on('finish', () => setImmediate(() => proc.emit('close', 0)));
      } else {
        proc.stdin.on('data', chunk => {
          for (const line of chunk.toString().trim().split('\n')) {
            const message = JSON.parse(line);
            if (['initialize', 'session/new', 'session/load', 'session/prompt'].includes(message.method)) {
              const result = message.method === 'session/new' ? { sessionId: 'kiro-current' }
                : message.method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
              setImmediate(() => proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`));
            }
          }
        });
      }
      return proc;
    };
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'human private message' })).status, 200);
    const runtime = ctx.manager.runtime('local');
    for (let n = 0; n < 100 && runtime.state !== 'idle'; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.state, 'idle');
    if (runner === 'acp') assert.ok(runtime.localSessionId);
    else assert.equal(runtime.localSessionId, null);
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'human private message');
    assert.ok(target);
    const metadata = JSON.parse(target.metadata);
    assert.equal(metadata.dm, true);
    assert.equal(metadata.localSessionId, runtime.localSessionId);
    const before = ctx.store.msg.all.all('dm-local');
    for (const operation of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.code, 'unsupported_window');
    }
    assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
  });
});

test('both round operations reject while a real Pi background task is running', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-background-'));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
  const file = path.join(root, 'session.jsonl');
  const session = `${JSON.stringify({ type: 'session', id: 'background-session' })}\n`;
  fs.writeFileSync(file, session);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'background-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first');
  const shutdown = await startBackground(t, root, runtime);
  const rows = ctx.store.msg.all.all('dm-local');
  for (const operation of ['retract', 'regenerate']) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.code, 'background_busy');
    assert.match(result.body.error, /后台任务.*先停它或等它交完/);
    assert.equal((await call('GET', '/api/agent/local/rounds?from=1')).body.reason, 'background_busy');
    const missing = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: 987654321 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'message_not_found');
  }
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), rows);
  assert.equal(fs.readFileSync(file, 'utf8'), session);
  assert.equal(runtime.backgroundTaskCount(), 1);
  await shutdown();
});

test('both operations accept an eligible private message in an idle window', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-idle-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const children = [];
    ctx.manager.deps.spawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
      children.push(proc); return proc;
    };
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'setup' })).status, 200);
    const proc = children[0];
    const file = path.join(root, 'session.jsonl');
    const header = `${JSON.stringify({ type: 'session', id: 'idle-session' })}\n`;
    fs.writeFileSync(file, header);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'idle-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'setup', parentId: null })}\n`);
    runtime._handleSignal(piSignal.done('setup answer'));
    await flushEventLoop();
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'eligible private message' })).status, 200);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'target', parentId: 'setup' })}\n`);
    runtime._handleSignal(piSignal.done('target answer'));
    await flushEventLoop();
    assert.equal(runtime.state, 'idle');
    assert.equal(runtime.retractionBlocked(), false);
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'eligible private message');
    const list = await call('GET', '/api/agent/local/rounds?from=1');
    assert.ok(list.body.rounds.some(round => round.messageId === target.id), JSON.stringify(list.body));
    assert.equal((await call('GET', `/api/agent/local/rounds?messageId=${target.id}`)).status, 200);
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.retractionActive(), true);
    proc.emit('close', 0);
    const result = await request;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(result.body.removed.messageIds.includes(target.id));
    assert.equal(fs.readFileSync(file, 'utf8').includes('"target"'), false);
  });
});

test('both operations work on a stopped window without a process', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-stopped-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const children = [];
    ctx.manager.deps.spawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
      children.push(proc); return proc;
    };
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
    const proc = children[0];
    const file = path.join(root, 'session.jsonl');
    const header = `${JSON.stringify({ type: 'session', id: 'stopped-session' })}\n`;
    fs.writeFileSync(file, header);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'stopped-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'removed', parentId: null })}\n`);
    runtime._handleSignal(piSignal.done('answer'));
    await flushEventLoop();
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first');
    runtime.stop();
    proc.emit('close', 0);
    assert.equal(runtime.state, 'stopped');
    assert.equal(runtime.proc, null);
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(fs.readFileSync(file, 'utf8'), header);
    assert.ok(result.body.removed.messageIds.includes(target.id));
    const rows = ctx.store.msg.all.all('dm-local');
    assert.equal(rows.some(row => row.content === 'answer'), false);
    assert.equal(rows.some(row => row.content === 'first'), operation === 'regenerate');
  });
});

test('both operations reject actual session-change and compaction holds', async t => {
  for (const hold of ['session change', 'compaction']) await t.test(hold, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-hold-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    ctx.manager.deps.spawn = () => proc;
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
    const file = path.join(root, 'session.jsonl');
    const session = `${JSON.stringify({ type: 'session', id: 'hold-session' })}\n`;
    fs.writeFileSync(file, session);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'hold-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    runtime._handleSignal(piSignal.done('answer'));
    await flushEventLoop();
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first');
    let token;
    if (hold === 'session change') {
      token = runtime.beginSessionChange();
      assert.ok(token);
    } else {
      runtime._handleSignal({ type: 'compaction', phase: 'start', reason: 'manual' });
      assert.equal(runtime._compacting, true);
    }
    const before = ctx.store.msg.all.all('dm-local');
    for (const operation of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.code, hold === 'compaction' ? 'compaction_busy' : 'session_busy');
      assert.match(result.body.error, hold === 'compaction' ? /压缩/ : /会话/);
      assert.equal((await call('GET', '/api/agent/local/rounds?from=1')).body.reason, result.body.code);
      assert.equal((await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: 987654321 })).status, 404);
    }
    assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
    assert.equal(fs.readFileSync(file, 'utf8'), session);
    if (token) runtime.endSessionChange(token);
    else runtime._handleSignal({ type: 'compaction', phase: 'end', reason: 'manual', ok: false });
  });
});

test('Claude session change, compaction and background snapshots reject both operations', async t => {
  for (const hold of ['session change', 'compaction', 'background']) await t.test(hold, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-claude-hold-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root, claudeHome: path.join(root, 'home') }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    ctx.manager.deps.spawn = () => proc;
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
    const id = require('node:crypto').randomUUID();
    proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: id })}\n`);
    await flushEventLoop();
    const file = runtime.currentSessionFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const session = `${JSON.stringify({ type: 'assistant', uuid: require('node:crypto').randomUUID(), message: { content: [] } })}\n`;
    fs.writeFileSync(file, session);
    proc.stdout.write(`${JSON.stringify({ type: 'result', result: 'answer', session_id: id })}\n`);
    await flushEventLoop();
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first');
    const RetractService = require('../src/lib/retract-service');
    const service = new RetractService({ manager: ctx.manager, store: ctx.store, archive: ctx.conversationArchive });
    assert.ok(service.inspect('local', undefined, target.id).candidates.some(candidate => candidate.row.id === target.id));
    let token;
    if (hold === 'session change') { token = runtime.beginSessionChange(); assert.ok(token); }
    if (hold === 'compaction') { runtime._handleSignal({ type: 'compaction', phase: 'start', reason: 'manual' }); assert.equal(runtime._compacting, true); }
    if (hold === 'background') {
      proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [
        { task_id: 'fixture-task', run_id: 'fixture-run', task_type: 'local_agent' },
      ] })}\n`);
      await flushEventLoop();
      assert.equal(runtime.backgroundTaskCount(), 1);
    }
    const before = ctx.store.msg.all.all('dm-local');
    for (const operation of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.code, hold === 'background' ? 'background_busy' : hold === 'compaction' ? 'compaction_busy' : 'session_busy');
      assert.match(result.body.error, hold === 'background' ? /后台任务.*先停它或等它交完/ : hold === 'compaction' ? /压缩/ : /会话/);
      assert.equal((await call('GET', '/api/agent/local/rounds?from=1')).body.reason, result.body.code);
      assert.equal((await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: 987654321 })).status, 404);
    }
    assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
    assert.equal(fs.readFileSync(file, 'utf8'), session);
    if (token) runtime.endSessionChange(token);
    if (hold === 'compaction') runtime._handleSignal({ type: 'compaction', phase: 'end', reason: 'manual', ok: false });
  });
});

