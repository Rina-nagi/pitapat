'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');

const { piSignal } = require('./fixtures/pi-fixture');
const { startBackground } = require('./retract-real-state-fixture.cjs');

test('real Telegram, command and interjection messages are not retractable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-sources-'));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const telegram = new EventEmitter();
  telegram.send = async () => true;
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw, { telegram });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  proc.stdin.on('data', chunk => {
    for (const line of chunk.toString().trim().split('\n')) {
      const request = JSON.parse(line);
      if (request.type === 'get_commands') setImmediate(() => proc.stdout.write(`${JSON.stringify({
        id: request.id, type: 'response', command: 'get_commands', success: true,
        data: { commands: [{ name: 'fixture', source: 'prompt' }] },
      })}\n`));
    }
  });
  let spawn = () => proc;
  ctx.manager.deps.spawn = (...args) => spawn(...args);
  const runtime = ctx.manager.runtime('local');
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'original' })).status, 200);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'source-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'source-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  proc.stdout.write(`${JSON.stringify({ type: 'message_start', message: { role: 'user', content: 'original' } })}\n`);
  await flushEventLoop();
  assert.equal(runtime.runner.interjectionReady(), true);
  const steer = await call('POST', '/api/agent/local/chat', { message: 'interjection' });
  assert.equal(steer.body.interjected, true);
  telegram.emit('message', { agent: 'local', text: 'telegram message', updateId: 1 });
  const command = await call('POST', '/api/agent/local/command', { command: '/fixture' });
  assert.equal(command.status, 200, JSON.stringify(command.body));
  await flushEventLoop();
  const rows = ctx.store.msg.all.all('dm-local');
  const targets = ['interjection', 'telegram message', '/fixture'].map(text => rows.find(row => row.content === text));
  assert.ok(targets.every(Boolean));
  assert.equal(JSON.parse(targets[0].metadata).interjection, 'pending');
  assert.equal(JSON.parse(targets[1].metadata).source, 'telegram');
  assert.equal(JSON.parse(targets[2].metadata).type, 'command');
  for (const operation of ['retract', 'regenerate']) for (const target of targets) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
  }
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), rows);
  runtime._handleSignal({ type: 'compaction', phase: 'start', reason: 'manual' });
  assert.equal(runtime._compacting, true);
  for (const operation of ['retract', 'regenerate']) for (const target of targets) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
  }
  runtime._handleSignal({ type: 'compaction', phase: 'end', reason: 'manual', ok: false });
  const shutdown = await startBackground(t, root, runtime);
  for (const operation of ['retract', 'regenerate']) for (const target of targets) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
  }
  await shutdown();
  runtime.stop();
  proc.emit('close', 0);
  await flushEventLoop();
  assert.equal(runtime.state, 'stopped');
  const stoppedRows = ctx.store.msg.all.all('dm-local');
  for (const operation of ['retract', 'regenerate']) {
    const missing = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: 987654321 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'message_not_found');
  }
  for (const operation of ['retract', 'regenerate']) for (const target of targets) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
  }
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), stoppedRows);
  const token = runtime.beginSessionChange({ force: true });
  assert.ok(token);
  for (const operation of ['retract', 'regenerate']) for (const target of targets) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
  }
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), stoppedRows);
  spawn = () => {
    const next = new EventEmitter();
    next.stdout = new PassThrough(); next.stderr = new PassThrough(); next.stdin = new PassThrough(); next.kill = () => true;
    return next;
  };
  runtime.endSessionChange(token);
});

test('idle real Telegram, command and interjection rows with a test-added boundary are rejected', async t => {
  for (const source of ['telegram', 'command', 'interjection']) await t.test(source, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-source-idle-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const telegram = new EventEmitter();
    telegram.send = async () => true;
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw, { telegram });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    const prompts = [];
    proc.stdin.on('data', chunk => {
      for (const line of chunk.toString().trim().split('\n')) {
        const request = JSON.parse(line);
        if (request.type === 'prompt') prompts.push(request.message);
        if (request.type === 'get_commands') setImmediate(() => proc.stdout.write(`${JSON.stringify({
          id: request.id, type: 'response', command: 'get_commands', success: true,
          data: { commands: [{ name: 'fixture', source: 'prompt' }] },
        })}\n`));
      }
    });
    ctx.manager.deps.spawn = () => proc;
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'setup' })).status, 200);
    const file = path.join(root, 'session.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'source-idle-session' })}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'source-idle-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'setup', parentId: null })}\n`);
    runtime._handleSignal(piSignal.done('setup answer'));
    await flushEventLoop();
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'eligible baseline' })).status, 200);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'baseline', parentId: 'setup' })}\n`);
    runtime._handleSignal(piSignal.done('baseline answer'));
    await flushEventLoop();
    const baseline = ctx.store.msg.all.all('dm-local').find(row => row.content === 'eligible baseline');
    const boundary = JSON.parse(baseline.metadata).retractBoundary;
    assert.ok(boundary);
    if (source === 'telegram') telegram.emit('message', { agent: 'local', text: 'source target', updateId: 1 });
    if (source === 'command') assert.equal((await call('POST', '/api/agent/local/command', { command: '/fixture' })).status, 200);
    if (source === 'interjection') {
      assert.equal((await call('POST', '/api/agent/local/chat', { message: 'carrier' })).status, 200);
      proc.stdout.write(`${JSON.stringify({ type: 'message_start', message: { role: 'user', content: 'carrier' } })}\n`);
      await flushEventLoop();
      assert.equal((await call('POST', '/api/agent/local/chat', { message: 'source target' })).body.interjected, true);
      await flushEventLoop();
      runtime._handleSignal(piSignal.done('carrier answer'));
      await flushEventLoop();
      proc.stdout.write(`${JSON.stringify({ type: 'message_start', message: { role: 'user', content: prompts.at(-1) } })}\n`);
    }
    await flushEventLoop();
    runtime._handleSignal(piSignal.done('source answer'));
    await flushEventLoop();
    assert.equal(runtime.state, 'idle');
    assert.equal(runtime.retractionBlocked(), false);
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === (source === 'command' ? '/fixture' : 'source target'));
    assert.ok(target);
    const data = JSON.parse(target.metadata);
    assert.equal(data.dm, true);
    assert.equal(data.localSessionId, runtime.localSessionId);
    assert.equal(data.retractBoundary, undefined);
    const field = source === 'telegram' ? 'source' : source === 'command' ? 'type' : 'interjection';
    assert.equal(data[field], source === 'interjection' ? 'delivered' : source);
    for (const operation of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.code, 'round_unavailable');
    }
    const update = ctx.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');
    const withBoundary = { ...data, retractBoundary: boundary };
    assert.equal(update.run(JSON.stringify(withBoundary), target.id).changes, 1);
    for (const operation of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.code, 'round_unavailable');
    }
    const withoutSource = { ...withBoundary };
    delete withoutSource[field];
    assert.equal(update.run(JSON.stringify(withoutSource), target.id).changes, 1);
    const list = await call('GET', '/api/agent/local/rounds?from=1');
    assert.ok(list.body.rounds.some(round => round.messageId === target.id), JSON.stringify(list.body));
    assert.equal((await call('GET', `/api/agent/local/rounds?messageId=${target.id}`)).status, 200);
    assert.equal(update.run(JSON.stringify(data), target.id).changes, 1);
  });
});

test('the shared group row is not a window target, while its window opening can be retracted', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-group-'));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  ctx.conversationArchive.ready = true;
  const proc = require('./fixtures/pi-fixture').createFakeProcess();
  ctx.manager.deps.spawn = () => proc;
  assert.equal((await call('POST', '/api/group/chat', { message: '@local group message', sender: 'human' })).status, 200);
  await flushEventLoop();
  const runtime = ctx.manager.runtime('local');
  assert.ok(runtime.currentJob || runtime.queue.length);
  const target = ctx.store.msg.all.all('group').find(row => row.content === '@local group message');
  assert.ok(target);
  for (const operation of ['retract', 'regenerate']) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 404, JSON.stringify(result.body));
    assert.equal(result.body.code, 'message_not_found');
  }
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'group-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'group-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  assert.equal(runtime.currentJob?.opts.source, 'group');
  runtime._handleSignal(piSignal.done('group reply'));
  await flushEventLoop();
  const rows = ctx.store.msg.all.all('dm-local');
  assert.equal(runtime.currentJob, null);
  const groupRows = rows.filter(row => row.content === 'group reply' || JSON.parse(row.metadata).delivery === 'group');
  assert.equal(groupRows.length, 2);
  const reply = groupRows.find(row => row.role === 'assistant');
  const opener = groupRows.find(row => row.role === 'system');
  for (const operation of ['retract', 'regenerate']) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: reply.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.code, 'round_unavailable');
  }
  assert.equal((await call('POST', '/api/agent/local/rounds/regenerate', { messageId: opener.id })).status, 409);
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), rows);
  const removed = await call('POST', '/api/agent/local/rounds/retract', { messageId: opener.id });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.text, '');
  assert.deepEqual(removed.body.attachments, []);
});

test('a previous real local session stays unavailable across real window states', async t => {
  for (const state of ['idle', 'running', 'session change', 'compaction', 'background', 'stopped']) await t.test(state, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-old-session-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const children = [];
    ctx.manager.deps.spawn = (_binary, args) => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
      if (args[0] === 'auth') {
        setImmediate(() => { proc.stdout.end(JSON.stringify({ status: 'ready' })); proc.emit('close', 0); });
        return proc;
      }
      children.push(proc); return proc;
    };
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'old session' })).status, 200);
    const first = children[0];
    const oldFile = path.join(root, 'old.jsonl');
    fs.writeFileSync(oldFile, `${JSON.stringify({ type: 'session', id: 'old-session' })}\n`);
    first.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'old-session', sessionFile: oldFile, isStreaming: false } })}\n`);
    await flushEventLoop();
    runtime._handleSignal(piSignal.done('old answer'));
    await flushEventLoop();
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'old session');
    const oldLocalId = runtime.localSessionId;
    runtime.stop();
    first.emit('close', 0);
    runtime.newSession();
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'new session' })).status, 200);
    const second = children[1];
    const newFile = path.join(root, 'new.jsonl');
    fs.writeFileSync(newFile, `${JSON.stringify({ type: 'session', id: 'new-session' })}\n`);
    second.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'new-session', sessionFile: newFile, isStreaming: false } })}\n`);
    await flushEventLoop();
    assert.notEqual(runtime.localSessionId, oldLocalId);
    assert.equal(runtime.state, 'busy');
    assert.equal(runtime.currentJob?.message, 'new session');
    if (!['running', 'stopped'].includes(state)) {
      runtime._handleSignal(piSignal.done('new answer'));
      await flushEventLoop();
    }
    let token, shutdown;
    if (state === 'session change') { token = runtime.beginSessionChange(); assert.ok(token); }
    if (state === 'compaction') { runtime._handleSignal({ type: 'compaction', phase: 'start', reason: 'manual' }); assert.equal(runtime._compacting, true); }
    if (state === 'background') {
      shutdown = await startBackground(t, root, runtime);
    }
    if (state === 'stopped') {
      runtime.stop(); second.emit('close', 0);
      await flushEventLoop();
      assert.equal(runtime.state, 'stopped');
    }
    const before = ctx.store.msg.all.all('dm-local');
    const session = fs.readFileSync(newFile, 'utf8');
    for (const operation of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
      assert.equal(result.status, 409, JSON.stringify(result.body));
    }
    assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
    assert.equal(fs.readFileSync(newFile, 'utf8'), session);
    if (shutdown) await shutdown();
    if (token) runtime.endSessionChange(token);
    if (state === 'compaction') runtime._handleSignal({ type: 'compaction', phase: 'end', reason: 'manual', ok: false });
  });
});

