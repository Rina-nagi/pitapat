'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');

const { piSignal } = require('./fixtures/pi-fixture');

test('both operations leave storage untouched if the old process never closes', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-timeout-'));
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
    const session = `${JSON.stringify({ type: 'session', id: 'timeout-session' })}\n`;
    fs.writeFileSync(file, session);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'timeout-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    const before = ctx.store.msg.all.all('dm-local');
    const target = before.find(row => row.content === 'first');
    const original = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) => original(fn, ms === 10000 ? 25 : ms, ...args);
    try {
      const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
      assert.equal(result.status, 500, JSON.stringify(result.body));
      assert.equal(result.body.code, 'retract_stop_timeout');
      assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
      assert.equal(fs.readFileSync(file, 'utf8'), session);
    } finally { global.setTimeout = original; proc.emit('close', 0); }
  });
});

test('both operations reject an unavailable or unrecognized real session file without deleting rows', async t => {
  for (const broken of ['missing', 'malformed']) await t.test(broken, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-invalid-'));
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
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'invalid-session' })}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'invalid-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    const before = ctx.store.msg.all.all('dm-local');
    const target = before.find(row => row.content === 'first');
    if (broken === 'missing') fs.unlinkSync(file);
    else fs.writeFileSync(file, '{broken\n');
    for (const operation of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
      assert.equal(result.status, 409, JSON.stringify(result.body));
    }
    assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
    assert.equal(fs.existsSync(file), broken !== 'missing');
    if (broken === 'malformed') assert.equal(fs.readFileSync(file, 'utf8'), '{broken\n');
    assert.equal(runtime.proc, proc);
  });
});

test('both operations reject a message id belonging to another real window', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-other-window-'));
  const raw = ['local', 'other'].map(id => ({ id, transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, id), extensions: [], args: [] } }));
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  ctx.conversationArchive.ready = true;
  ctx.manager.deps.spawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    return proc;
  };
  assert.equal((await call('POST', '/api/agent/other/chat', { message: 'other window message' })).status, 200);
  const other = ctx.store.msg.all.all('dm-other').find(row => row.content === 'other window message');
  assert.ok(other);
  const before = ctx.store.msg.all.all('dm-other');
  for (const operation of ['retract', 'regenerate']) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: other.id });
    assert.equal(result.status, 404, JSON.stringify(result.body));
    assert.equal(result.body.code, 'message_not_found');
  }
  assert.deepEqual(ctx.store.msg.all.all('dm-other'), before);
});

test('both operations preserve a title sourced from an earlier real message', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-title-'));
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
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first title' })).status, 200);
    const proc = children[0];
    const file = path.join(root, 'session.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'title-session' })}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'title-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'one', parentId: null })}\n`);
    runtime._handleSignal(piSignal.done('answer'));
    await flushEventLoop();
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'second message' })).status, 200);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'two', parentId: 'one' })}\n`);
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'second message');
    const title = async () => (await call('GET', '/api/agents/local/sessions')).body.sessions
      .find(entry => entry.sessionId === 'title-session').title;
    assert.equal(await title(), 'first title');
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.retractionActive(), true);
    proc.emit('close', 0);
    const result = await request;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(await title(), 'first title');
  });
});

test('regenerating the title source clears it before the resent message titles the session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-regenerate-title-'));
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
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first title' })).status, 200);
  const proc = children[0];
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'title-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'title-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'one', parentId: null })}\n`);
  runtime._handleSignal(piSignal.done('answer'));
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first title');
  const title = () => runtime.listSessions().sessions.find(entry => entry.sessionId === 'title-session').title;
  assert.equal(title(), 'first title');
  const clearTitle = runtime.clearRetractedTitle.bind(runtime);
  let titleAfterRemoval;
  runtime.clearRetractedTitle = ids => {
    const snapshot = clearTitle(ids);
    titleAfterRemoval = title();
    return snapshot;
  };
  const request = call('POST', '/api/agent/local/rounds/regenerate', { messageId: target.id });
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  proc.emit('close', 0);
  const result = await request;
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(titleAfterRemoval, null);
  assert.equal(title(), 'first title');
});

test('automatic wash waits for both round operations and starts only after removal', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-wash-'));
    const piCli = path.resolve(__dirname, '..', 'desktop', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [],
        command: [process.execPath, piCli] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const children = [];
    const forks = [];
    const forkScript = path.join(__dirname, 'fixtures', 'fake-pi-fork.cjs');
    const { spawn: realSpawn } = require('node:child_process');
    ctx.manager.deps.spawn = (_binary, args, options) => {
      if (args.includes('auth')) {
        const proc = new EventEmitter();
        proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
        proc.kill = () => true;
        setImmediate(() => { proc.stdout.end(JSON.stringify({ status: 'ready' })); proc.emit('close', 0); });
        return proc;
      }
      if (args.includes('--fork')) {
        // 预写分叉走真子进程：照 pi 的 rpc 协议写成一份四节齐全的交接。
        const forkSource = args[args.indexOf('--fork') + 1];
        const probe = path.join(root, `fork-at-start-${forks.length}.jsonl`);
        const env = { ...options?.env, FAKE_PI_FORK_PROBE: probe };
        const proc = realSpawn(process.execPath, [forkScript, '--fork', forkSource], { ...options, env });
        forks.push({ proc, probe, startedAt: Date.now() });
        return proc;
      }
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
      proc.kill = () => true;
      children.push(proc);
      return proc;
    };
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'kept first' })).status, 200);
    const proc = children[0];
    const file = path.join(root, 'session.jsonl');
    const header = `${JSON.stringify({ type: 'session', version: 3, id: 'wash-session' })}\n`;
    const kept = `${JSON.stringify({ type: 'message', id: 'keptmsg1', parentId: null,
      message: { role: 'user', content: [{ type: 'text', text: 'kept first' }] } })}\n`;
    fs.writeFileSync(file, header);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'wash-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    fs.appendFileSync(file, kept);
    runtime._handleSignal(piSignal.done('first answer'));
    await flushEventLoop();
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'remove second' })).status, 200);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'removed2', parentId: 'keptmsg1',
      message: { role: 'user', content: [{ type: 'text', text: 'remove second' }] } })}\n`);
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'remove second');
    const events = [], phases = [];
    ctx.manager.on('wash', event => {
      if (event.auto) phases.push(event.phase);
      if (event.auto && event.phase === 'start') events.push(fs.readFileSync(file, 'utf8'));
    });
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.retractionActive(), true);
    runtime._handleSignal({ type: 'context', tokens: 200000, window: 1000000, final: true });
    ctx.manager.updateConfig('local', { ...runtime.cfg, autoWash: { enabled: true, by: 'tokens', limit: 200000 } }, false);
    const wake = runtime.send('queued group', { source: 'group', caller: 'group' });
    wake.catch(() => {});
    await flushEventLoop();
    assert.deepEqual(events, []);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(forks.length, 0, 'no prewrite fork starts while the removal is in flight');
    proc.emit('close', 0);
    const result = await request;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(events, []);
    children[1].stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'wash-session', sessionFile: file, isStreaming: false } })}\n`);
    for (let n = 0; n < 100 && runtime.currentJob?.message !== 'queued group'; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.currentJob?.message, 'queued group');
    runtime._handleSignal(piSignal.done('group reply'));
    if (operation === 'regenerate') {
      for (let n = 0; n < 100 && runtime.currentJob?.message !== 'remove second'; n++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(runtime.currentJob?.message, 'remove second');
      runtime._handleSignal(piSignal.done('new answer'));
    }
    for (let n = 0; n < 100 && !events.length; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(events, [header + kept]);
    assert.equal(forks.length, 1, 'the wash window prewrites its handoff in one fork');
    for (let n = 0; n < 200 && !fs.existsSync(forks[0].probe); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(fs.existsSync(forks[0].probe), true, 'the fork records its source copy at startup');
    assert.equal(fs.readFileSync(forks[0].probe, 'utf8'), header + kept,
      'the source copy at the moment the fork starts already loses the removed message');
    assert.equal(fs.readFileSync(file, 'utf8'), header + kept,
      'the fork started after the removal: the session file already loses the removed message');
    for (let n = 0; n < 200 && !phases.includes('done'); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(phases.includes('done'), 'the wash completes with the prewritten handoff');
    assert.equal(phases.includes('skipped'), false,
      'nobody writes a handoff in a foreground turn, so done can only come from the prewritten one');
  });
});

test('group and heartbeat jobs wait for removal before starting a new turn', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-wait-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const children = [];
    let sessionAtRestart;
    ctx.manager.deps.spawn = (_binary, args) => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
      if (args[0] === 'auth') {
        setImmediate(() => { proc.stdout.end(JSON.stringify({ status: 'ready' })); proc.emit('close', 0); });
        return proc;
      }
      if (children.length) sessionAtRestart = fs.readFileSync(path.join(root, 'session.jsonl'), 'utf8');
      children.push(proc); return proc;
    };
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
    const proc = children[0];
    const file = path.join(root, 'session.jsonl');
    const header = `${JSON.stringify({ type: 'session', id: 'wait-session' })}\n`;
    fs.writeFileSync(file, header);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'wait-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'deleted', parentId: null })}\n`);
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first');
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.retractionActive(), true);
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'while removing' })).status, 409);
    for (const competing of ['retract', 'regenerate']) {
      const result = await call('POST', `/api/agent/local/rounds/${competing}`, { messageId: target.id });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.code, 'session_busy');
    }
    let starts = 0;
    const group = runtime.send('group waiting', { source: 'group', caller: 'group', onStart() { starts++; } });
    const tick = runtime.send('heartbeat waiting', { source: 'background', caller: 'lifetick', onStart() { starts++; } });
    group.catch(() => {}); tick.catch(() => {});
    await flushEventLoop();
    assert.equal(starts, 0);
    assert.equal(children.length, 1);
    assert.equal(runtime.queue.some(job => job.message === 'group waiting'), true);
    assert.equal(runtime.queue.some(job => job.message === 'heartbeat waiting'), true);
    proc.emit('close', 0);
    const result = await request;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(children.length, 2);
    assert.equal(sessionAtRestart, header);
    children[1].stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'wait-session', sessionFile: file, isStreaming: false } })}\n`);
    for (let n = 0; n < 100 && starts === 0; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(starts, 1);
    assert.equal(runtime.currentJob.message, 'group waiting');
    runtime._handleSignal(piSignal.done('group reply'));
    for (let n = 0; n < 100 && starts < 2; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(starts, 2);
    assert.equal(runtime.currentJob.message, 'heartbeat waiting');
  });
});
