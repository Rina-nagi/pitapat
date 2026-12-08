const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { removeTempRoot } = require('./server-cli-fixture.cjs');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { AgentManager } = require('../src/lib/agent-manager');
const ClaudeLoginExpiry = require('../src/lib/claude-login-expiry');
const LoginService = require('../src/lib/LoginService');
const { ScopedTokenRegistry } = require('../src/lib/require-token');
const { normalizeAgent } = require('../src/config');
const { CodexQuota } = require('../src/lib/codex-quota');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { writeHandoff } = require('../src/lib/session-handoff');
const sendBackgroundMessage = require('../src/lib/background-message');

function userWrites(proc) {
  return proc.written.map(line => JSON.parse(line)).filter(message => message.type === 'user');
}

const tempRoots = new Set();
const liveRuntimes = new Set();

function stopRuntimeNow(rt) {
  const proc = rt.proc;
  const closed = proc && proc.exitCode === null && proc.signalCode === null ? once(proc, 'close') : Promise.resolve();
  const saved = rt.destroy();
  return Promise.all([closed, saved]);
}

test.after(async () => {
  const failures = [];
  for (const rt of liveRuntimes) {
    try { await stopRuntimeNow(rt); } catch (error) { failures.push(`收尾停 ${rt.cfg.id} 起的进程时出错：${error.message}`); }
  }
  liveRuntimes.clear();
  for (const root of tempRoots) {
    try { removeTempRoot(root); } catch (error) { failures.push(error.message); }
  }
  tempRoots.clear();
  if (failures.length) throw new Error(failures.join('\n'));
});

// A pi background task finished: the extension reports it, the ledger records it, and the
// runtime queues the one wake turn that reads the output.
function piWake(over = {}) {
  return {
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
    ...over,
  };
}

function wakeQueuesBackground(rt, taskId = 'task') {
  rt._handleSignal({ type: 'background:started', taskId, taskType: 'pi' });
  rt._handleSignal({ type: 'background:finished', taskId, status: 'completed' });
}

// pi 1.4 answers a prompt ('started') before the run it starts.
function piAnswersAndStarts(proc) {
  const prompt = proc.written.map(line => JSON.parse(line)).filter(row => row.type === 'prompt').at(-1);
  proc.say({ type: 'response', command: 'prompt', id: prompt.id, success: true, data: { disposition: 'started' } });
  proc.say({ type: 'agent_start' });
}

function requestClaudeApproval(proc, requestId, {
  tool = 'Bash', input = { command: 'touch proof' }, title = 'Run shell command', server,
} = {}) {
  proc.say({
    type: 'control_request', request_id: requestId,
    request: {
      subtype: 'can_use_tool', tool_name: tool, display_name: title, input,
      ...(server ? { mcp_server: server } : {}),
    },
  });
}

function makeRuntime(over = {}, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-rt-'));
  const procs = [];
  const spawns = [];
  const authChecks = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000, ...over,
  });
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    codexQuota: { get: async () => null },
    spawn: (command, args, options) => {
      // pi's billing probe spawns `pi auth check` alongside the main process —
      // it is not a window process: it answers itself and stays out of procs.
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        authChecks.push({ command, args });
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const p = fakeProcess();
      procs.push(p);
      spawns.push({ command, args, options });
      return p;
    },
    ...deps,
  });
  return { rt, procs, spawns, authChecks, dir };
}

function breakSpawnArgs(rt, file = '/private/prompt.md') {
  const original = rt.buildSpawnArgs.bind(rt);
  rt.buildSpawnArgs = () => { throw new Error(`Cannot read system prompt ${file}: ENOENT`); };
  return () => { rt.buildSpawnArgs = original; };
}

function breakWorkspacePrompt(dir) {
  const file = path.join(dir, 'SYSTEM.md');
  fs.rmSync(file, { force: true });
  fs.symlinkSync('missing-persona.md', file);
  return file;
}

function repairWorkspacePrompt(dir) {
  const file = path.join(dir, 'SYSTEM.md');
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, 'repaired persona');
}

async function recoverAfterPromptRepair(made, message) {
  repairWorkspacePrompt(made.dir);
  const before = made.procs.length;
  const work = made.rt.send(message);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(made.procs.length, before + 1);
  assert.deepEqual(userWrites(made.procs.at(-1)).map(write => write.message.content), [message]);
  made.procs.at(-1).say({ type: 'result', result: 'recovered' });
  assert.equal((await work).text, 'recovered');
}

function advanceScheduledRestart(t, rt) {
  const next = rt.status().process?.nextRestartAt;
  assert.ok(next, 'a retry is scheduled');
  t.mock.timers.tick(Date.parse(next) - Date.now());
}

function loginExpiry(overrides = {}) {
  return new ClaudeLoginExpiry({
    provider: async () => ({ loggedIn: false }), notify: async () => {},
    clock: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    ...overrides,
  });
}

function expireClaude(proc, message = 'Login expired · Please run /login', result = true) {
  proc.say({
    type: 'assistant', is_api_error_message: true, error: 'authentication_failed',
    message: { content: [{ type: 'text', text: message }] },
  });
  if (result) proc.say({ type: 'result', is_error: true, result: message });
}

test('a registered agent is not a running process until someone talks to it', () => {
  const { rt, procs } = makeRuntime();
  assert.equal(rt.state, 'stopped');
  assert.equal(procs.length, 0);
  assert.equal(rt.status().processAlive, false);
  rt.destroy();
});

test('a real runner prompt read failure rejects the queued message and recovers after repair', async () => {
  const { rt, procs, dir } = makeRuntime();
  const flows = [];
  rt.on('flow', event => flows.push(event));
  const prompt = breakWorkspacePrompt(dir);
  const failed = rt.send('wait for prompt');
  await assert.rejects(failed, error => error.message.includes(prompt));
  assert.equal(procs.length, 0);
  assert.equal(rt.status().state, 'error');
  assert.equal(rt.status().queueLength, 0);
  assert.equal(rt._restartTimer, null);
  assert.equal(flows.length, 1);
  assert.equal(flows[0].kind, 'process-error');
  assert.equal(flows[0].text.includes(prompt), true);
  assert.equal(flows[0].text.includes('repaired persona'), false);

  repairWorkspacePrompt(dir);
  const repaired = rt.send('try again');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(procs.length, 1);
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['try again']);
  procs[0].say({ type: 'result', result: 'recovered' });
  assert.equal((await repaired).text, 'recovered');
  rt.destroy();
});

test('wake and restart return the prompt build error instead of throwing', () => {
  for (const action of ['wake', 'restart']) {
    const { rt, procs } = makeRuntime();
    breakSpawnArgs(rt, `/private/${action}.md`);
    const result = rt[action]();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'start-failed');
    assert.match(result.error, new RegExp(`/private/${action}\\.md`));
    assert.equal(procs.length, 0);
    assert.equal(rt.status().state, 'error');
    rt.destroy();
  }
});

test('generic runtime reports a prompt-build failure once and never schedules a retry', async () => {
  const { rt } = makeRuntime({}, { startFailureLimit: 3 });
  const events = [];
  rt.on('gave-up', event => events.push(event));
  breakSpawnArgs(rt, '/private/secret/prompt.md');

  await assert.rejects(rt.send('first'), /prompt\.md/);
  assert.equal(rt.status().state, 'error');
  assert.equal(rt.status().process.nextRestartAt, undefined);
  assert.deepEqual(events, [{
    agent: 'tester', kind: 'start', reason: '起进程前的准备没完成', attempts: 1,
  }]);
  assert.equal(rt.wake().ok, false);
  assert.equal(events.length, 1, 'the same outage is reported once');
  rt.destroy();
});

test('generic runtime stops after three pre-handshake exits and never creates a fourth process', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  const { rt, procs } = makeRuntime({}, { startFailureLimit: 3 });
  const events = [];
  rt.on('gave-up', event => events.push(event));

  rt.start();
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    procs[attempt - 1].emit('close', 10 + attempt);
    assert.equal(rt.status().process.restartAttempt, attempt);
    advanceScheduledRestart(t, rt);
  }
  procs[2].emit('close', 13);

  assert.equal(rt.status().state, 'error');
  assert.equal(rt.status().process.reason, 'error');
  assert.equal(rt.status().process.restartAttempt, 3);
  assert.equal(Object.hasOwn(rt.status().process, 'nextRestartAt'), false);
  assert.deepEqual(events, [{
    agent: 'tester', kind: 'start',
    reason: '进程在握手成功前退出（code 13）', attempts: 3,
  }]);
  t.mock.timers.tick(30_000);
  assert.equal(procs.length, 3);
  rt.destroy();
});

test('a stopped generic runtime retries on new input, reports once per outage, and resets only after ready', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  const made = makeRuntime({}, { startFailureLimit: 3 });
  const { rt, procs } = made;
  const events = [];
  rt.on('gave-up', event => events.push(event));
  rt.start();
  procs[0].emit('close', 1);
  advanceScheduledRestart(t, rt);
  procs[1].emit('close', 1);
  advanceScheduledRestart(t, rt);
  procs[2].emit('close', 1);
  assert.equal(events.length, 1);

  const stillBroken = rt.send('try while broken');
  stillBroken.catch(() => {});
  assert.equal(procs.length, 4, 'new input starts another round immediately');
  procs[3].emit('close', 1);
  assert.equal(rt.status().process.restartAttempt, 1);
  assert.equal(Date.parse(rt.status().process.nextRestartAt) - Date.now(), 2_000);
  advanceScheduledRestart(t, rt);
  procs[4].emit('close', 1);
  assert.equal(rt.status().process.restartAttempt, 2);
  assert.equal(Date.parse(rt.status().process.nextRestartAt) - Date.now(), 4_000);
  advanceScheduledRestart(t, rt);
  procs[5].emit('close', 1);
  await assert.rejects(stillBroken, /process exited/);
  assert.equal(rt.status().process.restartAttempt, 3);
  assert.equal(Object.hasOwn(rt.status().process, 'nextRestartAt'), false);
  assert.equal(events.length, 1, 'no successful handshake means no second report');

  const recovered = rt.send('recover now');
  const recoveredProc = procs.length - 1;
  procs[recoveredProc].say({ type: 'system', subtype: 'init', session_id: 'recovered' });
  procs[recoveredProc].say({ type: 'result', result: 'ok' });
  await recovered;
  procs[recoveredProc].emit('close', 1);
  advanceScheduledRestart(t, rt);
  const firstAfterReady = procs.length - 1;
  procs[firstAfterReady].emit('close', 1);
  assert.equal(events.length, 1, 'an exit after ready did not consume a start-failure attempt');
  advanceScheduledRestart(t, rt);
  procs[firstAfterReady + 1].emit('close', 1);
  advanceScheduledRestart(t, rt);
  procs[firstAfterReady + 2].emit('close', 1);
  assert.equal(events.length, 2, 'a real ready handshake opens a new reportable outage');
  rt.destroy();
});

test('new input waits for the pending generic retry and the third failure still stops', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  const { rt, procs } = makeRuntime({}, { startFailureLimit: 3 });
  const events = [];
  rt.on('gave-up', event => events.push(event));

  rt.start();
  procs[0].emit('close', 1);
  const queued = rt.send('wait for the scheduled retry');
  queued.catch(() => {});
  assert.equal(procs.length, 1, 'new input stays queued during start-failure backoff');
  assert.equal(rt.status().process.restartAttempt, 1);

  advanceScheduledRestart(t, rt);
  procs[1].emit('close', 1);
  advanceScheduledRestart(t, rt);
  procs[2].emit('close', 1);

  assert.equal(rt.status().process.restartAttempt, 3);
  assert.equal(Object.hasOwn(rt.status().process, 'nextRestartAt'), false);
  assert.equal(events.length, 1);
  t.mock.timers.tick(30_000);
  assert.equal(procs.length, 3);
  rt.destroy();
});

test('a successful handshake clears earlier start failures before the next outage', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  const { rt, procs } = makeRuntime({}, { startFailureLimit: 3 });
  const events = [];
  rt.on('gave-up', event => events.push(event));

  rt.start();
  procs[0].emit('close', 1);
  advanceScheduledRestart(t, rt);
  procs[1].emit('close', 1);
  advanceScheduledRestart(t, rt);
  procs[2].say({ type: 'system', subtype: 'init', session_id: 'recovered' });
  procs[2].emit('close', 1);
  advanceScheduledRestart(t, rt);
  procs[3].emit('close', 1);
  advanceScheduledRestart(t, rt);
  procs[4].emit('close', 1);

  assert.ok(rt.status().process.nextRestartAt, 'two failures after ready still retry');
  assert.equal(events.length, 0);
  rt.destroy();
});

test('missing commands are reported by basename without leaking their absolute path', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  const { rt, procs } = makeRuntime({}, { startFailureLimit: 3 });
  const events = [];
  rt.on('gave-up', event => events.push(event));
  rt.start();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const error = Object.assign(new Error('spawn /private/secret/bin/broken-brain ENOENT'), {
      code: 'ENOENT', path: '/private/secret/bin/broken-brain',
    });
    procs[attempt].emit('error', error);
    if (attempt < 2) advanceScheduledRestart(t, rt);
  }
  assert.equal(events[0].reason, '找不到命令〈broken-brain〉');
  assert.equal(events[0].reason.includes('/private/secret/'), false);
  rt.destroy();
});

test('synchronous spawn errors use the same three-attempt owner', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  let calls = 0;
  const error = Object.assign(new Error('spawn /private/bin/sync-broken ENOENT'), {
    code: 'ENOENT', path: '/private/bin/sync-broken',
  });
  const { rt } = makeRuntime({}, {
    startFailureLimit: 3,
    spawn: () => { calls += 1; throw error; },
  });
  const events = [];
  rt.on('gave-up', event => events.push(event));

  rt.start();
  t.mock.timers.tick(2_000);
  t.mock.timers.tick(4_000);
  assert.equal(calls, 3);
  assert.equal(rt.status().state, 'error');
  assert.equal(rt.status().process.reason, 'error');
  assert.ok(rt.status().process.at);
  assert.equal(rt.status().process.restartAttempt, 3);
  assert.equal(Object.hasOwn(rt.status().process, 'nextRestartAt'), false);
  assert.equal(events[0].reason, '找不到命令〈sync-broken〉');
  rt.destroy();
});

test('an omitted start-failure limit preserves main input and synchronous-spawn behavior', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  const { rt, procs } = makeRuntime();
  rt.start();
  procs[0].emit('close', 1);
  const queued = rt.send('home input during backoff');
  queued.catch(() => {});
  assert.equal(procs.length, 2, 'home input starts immediately as before');
  procs[1].emit('close', 1);
  t.mock.timers.tick(1_999);
  assert.equal(procs.length, 2);
  t.mock.timers.tick(1);
  assert.equal(procs.length, 3, 'the original two-second home timer still fires');
  rt.destroy();

  const error = new Error('fixture spawn failed synchronously');
  const made = makeRuntime({}, { spawn: () => { throw error; } });
  assert.throws(() => made.rt.start(), error);
  assert.equal(made.rt.status().state, 'stopped');
  assert.equal(made.rt.status().process.nextRestartAt, undefined);
  made.rt.destroy();
});

test('an omitted start-failure limit preserves unlimited backoff for home-bridge runtimes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  const { rt, procs } = makeRuntime();
  const events = [];
  rt.on('gave-up', event => events.push(event));
  rt.start();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    procs[attempt].emit('close', 1);
    advanceScheduledRestart(t, rt);
  }
  assert.equal(procs.length, 5);
  assert.equal(events.length, 0);
  rt.destroy();
});

test('real Pi pre-handshake failures stop, stay stopped, and retry one unreported round', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => t.mock.timers.reset());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-start-failure-real-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const count = (file) => {
    try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length; }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  };
  const script = (name, contents) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, `${contents}\n`);
    return file;
  };
  const makeReal = (id, command, countFile) => {
    const workDir = path.join(root, id);
    fs.mkdirSync(workDir, { recursive: true });
    const cfg = normalizeAgent({
      id, transport: 'local', runner: 'pi', permissions: 'never', workDir,
      pi: {
        provider: 'fixture', model: 'fixture', command, extensions: [], args: [],
        env: countFile ? { COUNT_FILE: countFile } : {},
      },
    });
    const rt = new AgentRuntime(cfg, {
      dataDir: path.join(root, `${id}-data`), startFailureLimit: 3,
    });
    const events = [];
    const starts = [];
    rt.on('gave-up', event => events.push(event));
    rt.on('log', event => { if (event.kind === 'process-start') starts.push(event); });
    t.after(() => rt.destroy());
    return { rt, events, starts };
  };
  const waitFor = async (predicate, label) => {
    const deadline = performance.now() + 3_000;
    while (performance.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail(`timed out waiting for ${label}`);
  };
  const processShape = made => {
    const process = made.rt.status().process;
    return process && {
      reason: process.reason,
      restartAttempt: process.restartAttempt,
      nextRestartAt: process.nextRestartAt,
    };
  };

  const immediateCount = path.join(root, 'immediate.count');
  const preReadyCount = path.join(root, 'pre-ready.count');
  const immediate = script('exit-immediately.js', `const fs = require('node:fs');
if (process.argv.slice(2).join(' ').includes('auth check')) process.exit(0);
fs.appendFileSync(process.env.COUNT_FILE, process.pid + '\\n');
process.exit(1);`);
  const preReady = script('exit-before-handshake.js', `const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.slice(2).join(' ').includes('auth check')) process.exit(0);
fs.appendFileSync(process.env.COUNT_FILE, process.pid + '\\n');
readline.createInterface({ input: process.stdin }).once('line', () => process.exit(1));`);
  const failures = [
    makeReal('generic-immediate', [process.execPath, immediate], immediateCount),
    makeReal('generic-pre-ready', [process.execPath, preReady], preReadyCount),
    makeReal('generic-missing', [path.join(root, 'missing-brain')], null),
  ];
  for (const made of failures) made.rt.start();

  await waitFor(() => failures.every(made => made.rt.status().process?.restartAttempt === 1), 'first failures');
  t.mock.timers.tick(2_000);
  await waitFor(() => failures.every(made => made.rt.status().process?.restartAttempt === 2), 'second failures');
  t.mock.timers.tick(4_000);
  await waitFor(() => failures.every(made => made.events.length === 1), 'third failures');

  assert.equal(count(immediateCount), 3);
  assert.equal(count(preReadyCount), 3);
  for (const made of failures) {
    assert.deepEqual(processShape(made), {
      reason: 'error', restartAttempt: 3, nextRestartAt: undefined,
    });
  }
  assert.equal(failures[2].events[0].reason, '找不到命令〈missing-brain〉');
  assert.equal(failures[2].events[0].reason.includes(root), false);

  t.mock.timers.tick(30_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count(immediateCount), 3);
  assert.equal(count(preReadyCount), 3);
  for (const made of failures) assert.equal(made.starts.length, 3);

  const queued = failures.map((made, index) => made.rt.send(`retry ${index}`));
  queued.forEach(promise => promise.catch(() => {}));
  await waitFor(() => failures.every(made => made.rt.status().process?.nextRestartAt), 'first retry-round failures');
  t.mock.timers.tick(16_000);
  await waitFor(() => failures.every(made => made.rt.status().process?.nextRestartAt), 'second retry-round failures');
  t.mock.timers.tick(30_000);
  await waitFor(() => failures.every((made) => {
    const shape = processShape(made);
    return shape?.reason === 'error' && shape.restartAttempt === 3
      && shape.nextRestartAt === undefined;
  }) && count(immediateCount) === 6 && count(preReadyCount) === 6, 'retry round stopped');

  assert.equal(count(immediateCount), 6);
  assert.equal(count(preReadyCount), 6);
  for (const made of failures) {
    assert.equal(made.starts.length, 6);
    assert.equal(made.events.length, 1, 'the same outage is not reported twice');
    assert.deepEqual(processShape(made), {
      reason: 'error', restartAttempt: 3, nextRestartAt: undefined,
    });
  }
});

test('real Pi processes enforce the generic limit and preserve home-bridge backoff', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-start-failure-live-'));
  tempRoots.add(root);
  const count = (file) => {
    try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length; }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  };
  const script = (name, contents) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, `${contents}\n`);
    return file;
  };
  const makeReal = (id, command, countFile, startFailureLimit) => {
    const workDir = path.join(root, id);
    fs.mkdirSync(workDir, { recursive: true });
    const cfg = normalizeAgent({
      id, transport: 'local', runner: 'pi', permissions: 'never', workDir,
      pi: {
        provider: 'fixture', model: 'fixture', command, extensions: [], args: [],
        env: countFile ? { COUNT_FILE: countFile } : {},
      },
    });
    const deps = { dataDir: path.join(root, `${id}-data`) };
    if (startFailureLimit !== undefined) deps.startFailureLimit = startFailureLimit;
    const rt = new AgentRuntime(cfg, deps);
    const events = [];
    rt.on('gave-up', event => events.push(event));
    liveRuntimes.add(rt);
    t.after(async () => { liveRuntimes.delete(rt); await stopRuntimeNow(rt); });
    return { rt, events };
  };

  const exitCount = path.join(root, 'generic-exit.count');
  const readyCount = path.join(root, 'generic-ready.count');
  const homeCount = path.join(root, 'home-exit.count');
  const homePreReadyCount = path.join(root, 'home-pre-ready.count');
  const exits = script('exit-before-ready.js', `const fs = require('node:fs');
if (process.argv.slice(2).join(' ').includes('auth check')) process.exit(0);
fs.appendFileSync(process.env.COUNT_FILE, process.pid + '\\n');
process.exit(1);`);
  const exitsAfterInput = script('exit-after-input.js', `const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.slice(2).join(' ').includes('auth check')) process.exit(0);
fs.appendFileSync(process.env.COUNT_FILE, process.pid + '\\n');
readline.createInterface({ input: process.stdin }).once('line', () => process.exit(1));`);
  const readyThenExits = script('ready-then-exit.js', `const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.slice(2).join(' ').includes('auth check')) process.exit(0);
fs.appendFileSync(process.env.COUNT_FILE, process.pid + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.includes('"get_state"')) {
    process.stdout.write('{"type":"response","command":"get_state","success":true,"data":{"sessionId":"real-ready","isStreaming":false}}\\n');
    process.exit(1);
  }
});`);
  const missing = path.join(root, 'missing-brain');
  const genericExit = makeReal('generic-exit', [process.execPath, exits], exitCount, 3);
  const genericMissing = makeReal('generic-missing', [missing], null, 3);
  const genericReady = makeReal('generic-ready', [process.execPath, readyThenExits], readyCount, 3);
  const homeExit = makeReal('home-exit', [process.execPath, exits], homeCount);
  const homePreReady = makeReal('home-pre-ready', [process.execPath, exitsAfterInput], homePreReadyCount);
  const homeMissing = makeReal('home-missing', [missing], null);
  for (const made of [
    genericExit, genericMissing, genericReady, homeExit, homePreReady, homeMissing,
  ]) made.rt.start();

  const deadline = Date.now() + 22_000;
  while (Date.now() < deadline) {
    if (genericExit.events.length === 1 && genericMissing.events.length === 1
        && count(readyCount) >= 4 && count(homeCount) >= 4 && count(homePreReadyCount) >= 4
        && (homeMissing.rt.status().process?.restartAttempt || 0) >= 4) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  assert.equal(count(exitCount), 3);
  assert.deepEqual(genericExit.rt.status().process && {
    reason: genericExit.rt.status().process.reason,
    restartAttempt: genericExit.rt.status().process.restartAttempt,
    nextRestartAt: genericExit.rt.status().process.nextRestartAt,
  }, { reason: 'error', restartAttempt: 3, nextRestartAt: undefined });
  assert.equal(genericExit.events.length, 1);
  assert.equal(genericMissing.events.length, 1);
  assert.equal(genericMissing.events[0].reason, '找不到命令〈missing-brain〉');
  assert.equal(genericMissing.events[0].reason.includes(root), false);
  assert.ok(count(readyCount) >= 4, 'a process that completed the handshake keeps restarting');
  assert.equal(genericReady.events.length, 0);
  assert.ok(count(homeCount) >= 4, 'home-bridge immediate exits remain unlimited');
  assert.equal(homeExit.events.length, 0);
  assert.ok(count(homePreReadyCount) >= 4, 'home-bridge pre-ready exits remain unlimited');
  assert.equal(homePreReady.events.length, 0);
  assert.ok(homeMissing.rt.status().process.restartAttempt >= 4);
  assert.ok(homeMissing.rt.status().process.nextRestartAt);
  assert.equal(homeMissing.events.length, 0);
});

test('wake, restart, config change, and stop each reset a pending start-failure round', async (t) => {
  for (const action of ['wake', 'restart', 'config', 'stop']) {
    await t.test(action, (st) => {
      st.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
      st.after(() => st.mock.timers.reset());
      const { rt, procs } = makeRuntime({}, { startFailureLimit: 3 });
      rt.start();
      procs[0].emit('close', 1);
      advanceScheduledRestart(st, rt);
      procs[1].emit('close', 1);
      const startsBeforeAction = procs.length;

      if (action === 'wake') rt.wake();
      else if (action === 'restart') rt.restart();
      else if (action === 'config') {
        rt.updateConfig({ ...rt.cfg, effort: 'max' });
        advanceScheduledRestart(st, rt);
      } else {
        rt.stop();
        rt.wake();
      }
      assert.equal(procs.length, startsBeforeAction + 1, 'the explicit reset starts now');
      const first = procs.length - 1;
      procs[first].emit('close', 1);
      advanceScheduledRestart(st, rt);
      procs[first + 1].emit('close', 1);
      assert.ok(rt.status().process.nextRestartAt, 'two failures after the explicit reset still retry');
      rt.destroy();
    });
  }
});

test('close and timer fire paths contain real prompt read failures and recover once', async () => {
  const requested = makeRuntime();
  requested.rt.start();
  const closePrompt = breakWorkspacePrompt(requested.dir);
  requested.rt.restart();
  const queuedForClose = requested.rt.send('queued while old process closes');
  queuedForClose.catch(() => {});
  assert.equal(requested.rt.status().queueLength, 1);
  requested.procs[0].emit('close', 0);
  await assert.rejects(queuedForClose, error => error.message.includes(closePrompt));
  assert.equal(requested.procs.length, 1);
  assert.equal(requested.rt.status().state, 'error');
  assert.equal(requested.rt.status().queueLength, 0);
  assert.equal(requested.rt._restartTimer, null);
  repairWorkspacePrompt(requested.dir);
  const afterClose = requested.rt.send('after close repair');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requested.procs.length, 2);
  assert.deepEqual(userWrites(requested.procs[1]).map(write => write.message.content), ['after close repair']);
  requested.procs[1].say({ type: 'result', result: 'close recovered' });
  assert.equal((await afterClose).text, 'close recovered');
  requested.rt.destroy();

  const automatic = makeRuntime();
  const active = automatic.rt.send('active before crash');
  active.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  const queued = [automatic.rt.send('queued one'), automatic.rt.send('queued two')];
  queued.forEach(promise => promise.catch(() => {}));
  const timerPrompt = breakWorkspacePrompt(automatic.dir);
  automatic.procs[0].emit('close', 1);
  assert.equal(automatic.rt.queue[0].message, 'active before crash');
  const timer = automatic.rt._restartTimer;
  const fire = timer._onTimeout;
  clearTimeout(timer);
  fire();
  for (const promise of [active, ...queued]) {
    await assert.rejects(promise, error => error.message.includes(timerPrompt));
  }
  assert.equal(automatic.procs.length, 1);
  assert.equal(automatic.rt.status().state, 'error');
  assert.equal(automatic.rt.status().queueLength, 0);
  assert.equal(automatic.rt._restartTimer, null);
  repairWorkspacePrompt(automatic.dir);
  const afterTimer = automatic.rt.send('after timer repair');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(automatic.procs.length, 2);
  assert.deepEqual(userWrites(automatic.procs[1]).map(write => write.message.content), ['after timer repair']);
  automatic.procs[1].say({ type: 'result', result: 'timer recovered' });
  assert.equal((await afterTimer).text, 'timer recovered');
  automatic.rt.destroy();
});

test('a queued message cancels a pending restart timer after a real prompt read failure', async () => {
  const pending = makeRuntime();
  pending.rt.start();
  const pendingPrompt = breakWorkspacePrompt(pending.dir);
  pending.procs[0].emit('close', 1);
  assert.notEqual(pending.rt._restartTimer, null);
  const retryBeforeTimer = pending.rt.send('retry before timer');
  await assert.rejects(retryBeforeTimer, error => error.message.includes(pendingPrompt));
  assert.equal(pending.procs.length, 1);
  assert.equal(pending.rt.status().state, 'error');
  assert.equal(pending.rt.status().queueLength, 0);
  assert.equal(pending.rt._restartTimer, null);
  repairWorkspacePrompt(pending.dir);
  const afterPendingTimer = pending.rt.send('after pending timer repair');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.procs.length, 2);
  assert.deepEqual(userWrites(pending.procs[1]).map(write => write.message.content), ['after pending timer repair']);
  pending.procs[1].say({ type: 'result', result: 'pending timer recovered' });
  assert.equal((await afterPendingTimer).text, 'pending timer recovered');
  pending.rt.destroy();
});

test('config restart, session-change end, and login completion contain real prompt read failures', async t => {
  await t.test('config restart lands on error and can recover', async () => {
    const made = makeRuntime();
    made.rt.start();
    const prompt = breakWorkspacePrompt(made.dir);
    assert.doesNotThrow(() => made.rt.updateConfig({ ...made.rt.cfg }));
    assert.equal(made.rt.status().state, 'error');
    assert.equal(made.rt.status().queueLength, 0);
    assert.equal(made.procs.length, 1);
    assert.equal(prompt.endsWith(path.sep + 'SYSTEM.md'), true);
    await recoverAfterPromptRepair(made, 'after config repair');
    made.rt.destroy();
  });

  await t.test('session-change end rejects its queued message and can recover', async () => {
    const made = makeRuntime();
    assert.equal(made.rt.holdForHumanReview(), true);
    await new Promise(resolve => setImmediate(resolve));
    const token = made.rt.beginSessionChange({ force: true });
    assert.ok(token);
    const queued = made.rt.send('queued through window change', { source: 'background' });
    queued.catch(() => {});
    const prompt = breakWorkspacePrompt(made.dir);
    assert.equal(made.rt.releaseHumanReviewHold(), true);
    assert.equal(made.rt.endSessionChange(token), true);
    await assert.rejects(queued, error => error.message.includes(prompt));
    assert.equal(made.rt.status().state, 'error');
    assert.equal(made.rt.sessionChangeActive, false);
    await recoverAfterPromptRepair(made, 'after window repair');
    made.rt.destroy();
  });

  await t.test('login completion rejects its queued message and can recover', async () => {
    const owner = loginExpiry();
    const made = makeRuntime({}, { loginExpiry: owner });
    assert.equal(made.rt._login.required('login required'), true);
    const queued = made.rt.send('queued through login');
    queued.catch(() => {});
    const prompt = breakWorkspacePrompt(made.dir);
    assert.equal(owner.complete(null), 1);
    await assert.rejects(queued, error => error.message.includes(prompt));
    assert.equal(made.rt.status().state, 'error');
    await recoverAfterPromptRepair(made, 'after login repair');
    made.rt.destroy();
  });
});

test('human-review release paths contain real prompt read failures', async t => {
  await t.test('stop close owes one failed start, releases the hold, and can recover', async () => {
    const made = makeRuntime();
    made.rt.start();
    const old = made.procs[0];
    const prompt = breakWorkspacePrompt(made.dir);
    assert.equal(made.rt.holdForHumanReview(), true);
    await new Promise(resolve => setImmediate(resolve));
    const released = made.rt.send('human release while old process closes', { source: 'dm', caller: 'dm' });
    released.catch(() => {});
    old.emit('close', 0);
    await assert.rejects(released, error => error.message.includes(prompt));
    assert.equal(made.rt.humanReviewHeld(), false);
    assert.equal(made.rt.status().state, 'error');
    assert.equal(made.rt._restartTimer, null);
    await recoverAfterPromptRepair(made, 'after held close repair');
    made.rt.destroy();
  });

  await t.test('resume release rejects the held queue without throwing and can recover', async () => {
    const made = makeRuntime();
    assert.equal(made.rt.holdForHumanReview(), true);
    await new Promise(resolve => setImmediate(resolve));
    const queued = made.rt.send('held automatic work', { source: 'background' });
    queued.catch(() => {});
    const prompt = breakWorkspacePrompt(made.dir);
    assert.equal(made.rt.releaseHumanReviewHold({ resume: true }), true);
    await assert.rejects(queued, error => error.message.includes(prompt));
    assert.equal(made.rt.humanReviewHeld(), false);
    assert.equal(made.rt.status().state, 'error');
    await recoverAfterPromptRepair(made, 'after review repair');
    made.rt.destroy();
  });
});

test('Claude login lock requeues the failed job and releases every queued source in FIFO order', async () => {
  const owner = loginExpiry();
  const { rt, procs } = makeRuntime({}, { loginExpiry: owner });
  const loginStates = [];
  const starts = [];
  let freshnessChecks = 0;
  rt.on('state', () => loginStates.push(rt.status().login));
  const first = rt.send('first', {
    source: 'group', caller: 'group',
    freshness: () => { freshnessChecks++; return null; },
    onStart: () => starts.push('first'),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['first']);

  expireClaude(procs[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.status().login.needed, true);
  assert.equal(rt.status().login.message, 'Login expired · Please run /login');
  assert.equal(rt.status().queueLength, 1, 'the failed job returned to the queue head');
  assert.equal(freshnessChecks, 1);
  assert.deepEqual(starts, ['first']);

  const queued = [
    rt.send('heartbeat', { source: 'background', caller: 'lifetick' }),
    rt.send('direct', { source: 'dm', caller: 'dm' }),
    rt.send('order', { source: 'background', caller: 'order:wake' }),
    rt.send('group', { source: 'group', caller: 'group' }),
  ];
  assert.equal(rt.status().queueLength, 5);
  assert.equal(userWrites(procs[0]).length, 1, 'nothing starts while login is locked');

  assert.equal(owner.complete(null), 1);
  assert.equal(rt.status().login, null);
  const expected = ['first', 'heartbeat', 'direct', 'order', 'group'];
  for (let index = 0; index < expected.length; index++) {
    assert.equal(userWrites(procs[0]).at(-1).message.content, expected[index]);
    procs[0].say({ type: 'result', result: `reply-${index}`, session_id: 'session-login' });
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual((await Promise.all([first, ...queued])).map(result => result.text), [
    'reply-0', 'reply-1', 'reply-2', 'reply-3', 'reply-4',
  ]);
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['first', ...expected]);
  assert.equal(freshnessChecks, 1, 'a retried job does not rerun freshness');
  assert.deepEqual(starts, ['first'], 'a retried job does not rerun onStart');
  assert.ok(loginStates.some(login => login?.needed === true));
  assert.equal(loginStates.at(-1), null);
  rt.destroy();
});

test('Claude login failure before result keeps the current promise and does not restart while locked', async () => {
  const owner = loginExpiry();
  const { rt, procs } = makeRuntime({}, { loginExpiry: owner });
  const flows = [];
  rt.on('flow', event => flows.push(event));
  const work = rt.send('keep me', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  expireClaude(procs[0], 'Not logged in · Please run /login', false);
  await new Promise(resolve => setImmediate(resolve));
  procs[0].emit('close', 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(procs.length, 1, 'the login gate suppresses crash restart');
  assert.equal(flows.some(event => event.text.includes('restarting in')), false);
  assert.equal(rt.status().queueLength, 1);
  owner.complete(null);
  assert.equal(procs.length, 2, 'release wakes a stopped runtime immediately');
  assert.equal(userWrites(procs[1])[0].message.content, 'keep me');
  procs[1].say({ type: 'result', result: 'delivered after login' });
  assert.equal((await work).text, 'delivered after login');
  rt.destroy();
});

test('Claude login completion before the failure result still retries the original job', async () => {
  const owner = loginExpiry();
  const { rt, procs } = makeRuntime({}, { loginExpiry: owner });
  const work = rt.send('race-result', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  expireClaude(procs[0], 'Not logged in · Please run /login', false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owner.complete(null), 1);
  procs[0].say({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['race-result', 'race-result']);
  procs[0].say({ type: 'result', result: 'recovered' });
  assert.equal((await work).text, 'recovered');
  rt.destroy();
});

test('Claude login completion before process close leaves the original job queued', async () => {
  const owner = loginExpiry();
  const { rt, procs } = makeRuntime({}, { loginExpiry: owner });
  let rejected = false;
  rt.send('race-close', { source: 'dm' }).catch(() => { rejected = true; });
  await new Promise(resolve => setImmediate(resolve));
  expireClaude(procs[0], 'Not logged in · Please run /login', false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owner.complete(null), 1);
  procs[0].emit('close', 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rejected, false);
  assert.equal(rt.status().queueLength, 1);
  assert.equal(rt.queue[0].message, 'race-close');
  rt.destroy();
});

test('a retried Claude login job survives the old process closing after release', async () => {
  const owner = loginExpiry();
  const { rt, procs } = makeRuntime({}, { loginExpiry: owner });
  let rejected = false;
  rt.send('race-retry-close', { source: 'dm' }).catch(() => { rejected = true; });
  await new Promise(resolve => setImmediate(resolve));
  expireClaude(procs[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owner.complete(null), 1);
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), [
    'race-retry-close', 'race-retry-close',
  ]);
  procs[0].emit('close', 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rejected, false);
  assert.equal(rt.status().queueLength, 1);
  assert.equal(rt.queue[0].message, 'race-retry-close');
  rt.destroy();
});

test('a retried Claude login job rejects an ordinary failure and advances the queue', async () => {
  const owner = loginExpiry();
  const { rt, procs } = makeRuntime({}, { loginExpiry: owner });
  const first = rt.send('expired-first', { source: 'dm' });
  let firstOutcome = 'pending';
  first.then(
    () => { firstOutcome = 'resolved'; },
    error => { firstOutcome = `rejected:${error.message}`; },
  );
  await new Promise(resolve => setImmediate(resolve));
  expireClaude(procs[0]);
  await new Promise(resolve => setImmediate(resolve));
  const second = rt.send('queued-second', { source: 'group' });

  assert.equal(owner.complete(null), 1);
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), [
    'expired-first', 'expired-first',
  ]);
  procs[0].say({ type: 'result', is_error: true, result: 'ordinary upstream failure' });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(firstOutcome, 'rejected:ordinary upstream failure');
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), [
    'expired-first', 'expired-first', 'queued-second',
  ]);
  assert.equal(rt.status().login, null);
  assert.equal(rt.status().queueLength, 0);
  procs[0].say({ type: 'result', result: 'second delivered' });
  assert.equal((await second).text, 'second delivered');
  assert.equal(userWrites(procs[0]).filter(write => write.message.content === 'expired-first').length, 2);
  rt.destroy();
});

test('an old login exit guard does not protect the retried job in a new process', async () => {
  const owner = loginExpiry();
  const { rt, procs } = makeRuntime({}, { loginExpiry: owner });
  const first = rt.send('new-process-first', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  expireClaude(procs[0]);
  await new Promise(resolve => setImmediate(resolve));
  procs[0].emit('close', 1);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(owner.complete(null), 1);
  assert.equal(procs.length, 2);
  assert.deepEqual(userWrites(procs[1]).map(write => write.message.content), ['new-process-first']);
  const second = rt.send('new-process-second', { source: 'dm' });
  procs[1].emit('close', 1);

  await assert.rejects(first, /process exited \(code 1\) mid-turn/);
  assert.deepEqual(rt.queue.map(job => job.message), ['new-process-second']);
  assert.equal(rt.queue.some(job => job.message === 'new-process-first'), false);
  second.catch(() => {});
  rt.destroy();
});

test('successful window login releases a queued runtime before replacement reports busy', async () => {
  const owner = loginExpiry();
  const { rt, procs } = makeRuntime({}, { loginExpiry: owner });
  const first = rt.send('first', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  expireClaude(procs[0]);
  await new Promise(resolve => setImmediate(resolve));
  const second = rt.send('second', { source: 'dm' });
  assert.equal(rt.status().queueLength, 2);

  const service = new LoginService({
    pi: {},
    claude: { async login() { return { runner: 'claude' }; }, destroy() {} },
    acp: { kiro: { async provider() { return { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], loggedIn: false }; }, async listModels() { return []; }, destroy() {} } },
    connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'test' }),
    fetchImpl: async () => new Response(JSON.stringify({ error: 'busy', code: 'agent_busy' }), {
      status: 409, headers: { 'Content-Type': 'application/json' },
    }),
    completed: ({ configDir }) => owner.complete(configDir),
  });
  await service.startLogin({
    workspaceId: 'desk', windowId: 'tester', provider: 'claude', authType: 'oauth',
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.state().last.code, 'window_failed');
  assert.equal(service.state().last.window.code, 'agent_busy');
  assert.equal(rt.status().login, null);
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['first', 'first']);

  procs[0].say({ type: 'result', result: 'first-ok' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['first', 'first', 'second']);
  procs[0].say({ type: 'result', result: 'second-ok' });
  assert.deepEqual((await Promise.all([first, second])).map(result => result.text), ['first-ok', 'second-ok']);
  service.destroy();
  rt.destroy();
});

test('each process gets one scoped token and private MCP config until that process stops', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const inheritedConfig = process.env.MOUSECREW_CONFIG;
  process.env.MOUSECREW_CONFIG = '/private/full-server-config.json';
  const made = makeRuntime({ localMcp: false, kimiCu: false }, { scopedTokens });
  const workspace = path.join(made.dir, 'workspace');
  fs.mkdirSync(workspace);
  made.rt.cfg.workDir = workspace;
  made.rt.cfg.crewMcp = {
    url: 'http://127.0.0.1:4567/mcp/crew', tokenFile: '/not-read/auth.json',
  };
  try {
    made.rt.start();
    const first = made.spawns[0];
    const firstToken = first.options.env.MOUSECREW_TOKEN;
    assert.equal(typeof firstToken, 'string');
    assert.equal(firstToken.length >= 40, true);
    assert.deepEqual(scopedTokens.authenticate(firstToken), { agent: 'tester', scope: 'agent-process' });
    assert.equal(first.options.env.MOUSECREW_CONFIG, undefined);
    assert.equal(first.options.env.MOUSECREW_URL, 'http://127.0.0.1:4567');
    const configPath = first.args[first.args.indexOf('--mcp-config') + 1];
    assert.equal(configPath.startsWith(path.join(made.dir, 'mcp') + path.sep), true);
    assert.equal(configPath.startsWith(workspace + path.sep), false);
    assert.equal(fs.readFileSync(configPath, 'utf8').includes(firstToken), true);

    made.rt.stop();
    assert.equal(scopedTokens.authenticate(firstToken), null);
    assert.equal(fs.existsSync(configPath), false);

    made.rt.start();
    const secondToken = made.spawns[1].options.env.MOUSECREW_TOKEN;
    assert.notEqual(secondToken, firstToken);
    assert.deepEqual(scopedTokens.authenticate(secondToken), { agent: 'tester', scope: 'agent-process' });

    made.rt.restart();
    assert.equal(scopedTokens.authenticate(secondToken), null);
    made.procs[1].emit('close', 0, null);
    const thirdToken = made.spawns[2].options.env.MOUSECREW_TOKEN;
    assert.notEqual(thirdToken, secondToken);

    made.rt.newSession();
    assert.equal(scopedTokens.authenticate(thirdToken), null);
    made.procs[2].emit('close', 0, null);
    const fourthToken = made.spawns[3].options.env.MOUSECREW_TOKEN;
    assert.notEqual(fourthToken, thirdToken);

    made.procs[3].emit('close', 1, null);
    assert.equal(scopedTokens.authenticate(fourthToken), null);
    made.rt.start();
    const fifthToken = made.spawns[4].options.env.MOUSECREW_TOKEN;
    assert.notEqual(fifthToken, fourthToken);
    assert.deepEqual(scopedTokens.authenticate(fifthToken), { agent: 'tester', scope: 'agent-process' });
  } finally {
    made.rt.destroy();
    if (inheritedConfig === undefined) delete process.env.MOUSECREW_CONFIG;
    else process.env.MOUSECREW_CONFIG = inheritedConfig;
  }
});

test('Claude commands persist across runtime reopen and unknown stays distinct from empty', async () => {
  const first = makeRuntime();
  assert.deepEqual(await first.rt.readCommands(), { known: false, commands: [] });
  first.rt.start();
  first.procs[0].say({
    type: 'system', subtype: 'init', session_id: 'command-session',
    slash_commands: ['usage', 'skill-a', 'clear', 'doctor'],
    terminal_slash_commands: ['doctor'], skills: ['skill-a'],
  });
  assert.deepEqual(await first.rt.readCommands(), {
    known: true,
    commands: [
      { name: 'usage', execution: 'local' },
      { name: 'skill-a', execution: 'model' },
    ],
  });
  first.rt.destroy();

  const reopened = new AgentRuntime(first.rt.cfg, {
    dataDir: first.dir,
    spawn: () => fakeProcess(),
  });
  assert.deepEqual(await reopened.readCommands(), {
    known: true,
    commands: [
      { name: 'usage', execution: 'local' },
      { name: 'skill-a', execution: 'model' },
    ],
  });
  reopened.destroy();
});

test('Pi command discovery is unknown while stopped and queries only an existing process', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  assert.deepEqual(await rt.readCommands(), { known: false, commands: [] });
  assert.equal(procs.length, 0, 'reading commands must not wake Pi');
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-command-session', isStreaming: false },
  });
  const pending = rt.readCommands();
  const request = procs[0].written.map(line => JSON.parse(line))
    .find(message => message.type === 'get_commands');
  assert.ok(request.id);
  procs[0].say({
    id: request.id, type: 'response', command: 'get_commands', success: true,
    data: { commands: [
      { name: 'extension-a', source: 'extension', sourceInfo: {} },
      { name: 'prompt-a', source: 'prompt', sourceInfo: {} },
    ] },
  });
  assert.deepEqual(await pending, {
    known: true, commands: [{ name: 'prompt-a', execution: 'model' }],
  });
  rt.destroy();
});

test('a Pi turn prompt rejection without an id leaves the turn running, and its own id still ends it', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const logs = [];
  rt.on('log', event => { if (event.kind === 'turn-end') logs.push(event); });
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-session', isStreaming: false },
  });
  const turn = rt.send('hello', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  const prompt = procs[0].written.map(line => JSON.parse(line)).find(message => message.type === 'prompt');
  assert.equal(typeof prompt.id, 'string', 'the turn prompt carries its own request id');
  procs[0].say({
    type: 'response', command: 'prompt', success: false,
    error: 'No API key found for openai-codex. Use /login to log into a provider via OAuth or API key.',
  });
  const untouched = await Promise.race([
    turn.then(value => ({ value }), error => ({ error })),
    new Promise(resolve => setTimeout(() => resolve({ waiting: true }), 300)),
  ]);
  assert.deepEqual(untouched, { waiting: true }, 'an id-less rejection belongs to nobody and does not touch this turn');
  procs[0].say({
    type: 'response', command: 'prompt', id: prompt.id, success: false,
    error: 'No API key found for openai-codex. Use /login to log into a provider via OAuth or API key.',
  });
  const settled = await Promise.race([
    turn.then(value => ({ value }), error => ({ error })),
    new Promise(resolve => setTimeout(() => resolve({ waiting: true }), 300)),
  ]);
  assert.equal(settled.waiting, undefined, 'the turn own id ends the turn, not the watchdog');
  assert.match(settled.error.message, /No API key found for openai-codex/);
  assert.equal(logs.at(-1).outcome, 'failed');
  assert.match(logs.at(-1).message, /No API key found for openai-codex/);
  rt.destroy();
});

test('a verbatim Claude command preserves prefixes for the next normal message and ends outside model accounting', async () => {
  const { rt, procs } = makeRuntime();
  const commandDone = [];
  const usage = [];
  rt.on('done', event => commandDone.push(event));
  rt.on('usage', event => usage.push(event));
  const localSessionId = rt.ensureLocalSession();
  rt.todoState.load({
    [localSessionId]: {
      items: [{ title: 'pending task', status: 'in_progress' }],
      updatedAt: new Date().toISOString(), turnsSinceUpdate: 10,
      turnsSinceReminder: 10, lastReminderAt: null,
    },
  });
  const command = rt.send('/usage', {
    source: 'dm', caller: 'dm:command', command: 'usage', verbatim: true,
  });
  assert.equal(userWrites(procs[0])[0].message.content, '/usage');
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'finished-task', run_id: 'queued-followup', task_type: 'local_agent' }] });
  procs[0].say({
    type: 'system', subtype: 'task_notification', task_id: 'finished-task',
    run_id: 'queued-followup', status: 'completed', summary: 'finished in background',
  });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.deepEqual(rt._claudeFollowupsPending, ['queued-followup']);
  procs[0].say({
    type: 'system', subtype: 'init', session_id: 'command-session',
    slash_commands: ['usage'], terminal_slash_commands: [], skills: [],
  });
  assert.equal(rt._backgroundTurn, null, 'the command init belongs to the current queued job');
  assert.deepEqual(rt._claudeFollowupsPending, ['queued-followup']);
  procs[0].say({
    type: 'assistant', session_id: 'command-session',
    message: {
      model: '<synthetic>', content: [{ type: 'text', text: 'usage output' }], usage: {},
    },
    local_command_run: { command: 'usage', args: '' },
  });
  procs[0].say({
    type: 'result', session_id: 'command-session', num_turns: 0,
    local_command: 'usage', result: 'usage output', total_cost_usd: 99,
  });
  const commandResult = await command;
  assert.deepEqual({ ...commandResult, durationMs: 0 }, {
    commandOutput: { command: 'usage', text: 'usage output' },
    sessionId: 'command-session', localSessionId, durationMs: 0,
  });
  assert.equal(commandDone.length, 0);
  assert.equal(usage.length, 0);
  assert.equal(rt.stats.messages, 0);
  assert.equal(rt.sessionMessages, 0);
  assert.equal(rt.todoState.read(localSessionId).turnsSinceUpdate, 10);
  assert.deepEqual(rt._claudeFollowupsPending, ['queued-followup']);

  const normal = rt.send('normal message', { source: 'dm' });
  assert.deepEqual(userWrites(procs[0]).map(message => message.message.content), ['/usage']);
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'command-session' });
  assert.ok(rt._backgroundTurn);
  assert.deepEqual(rt._claudeFollowupsPending, []);
  procs[0].say({
    type: 'result', result: 'background follow-up', session_id: 'command-session',
  });
  const delivered = userWrites(procs[0])[1].message.content;
  assert.match(delivered, /Todo list:/);
  assert.match(delivered, /normal message$/);
  procs[0].say({ type: 'result', result: 'normal answer', session_id: 'command-session' });
  await normal;
  rt.destroy();
});

test('a command waits behind the active turn before it is written verbatim', async () => {
  const { rt, procs } = makeRuntime();
  const first = rt.send('first');
  const command = rt.send('/context', {
    source: 'dm', command: 'context', verbatim: true,
  });
  assert.deepEqual(userWrites(procs[0]).map(message => message.message.content), ['first']);
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'busy-command-session' });
  procs[0].say({ type: 'result', result: 'first answer', session_id: 'busy-command-session' });
  await first;
  assert.deepEqual(userWrites(procs[0]).map(message => message.message.content), ['first', '/context']);
  procs[0].say({
    type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'context output' }] },
    local_command_run: { command: 'context', args: '' },
  });
  procs[0].say({
    type: 'result', num_turns: 0, local_command: 'context', result: 'context output',
    session_id: 'busy-command-session',
  });
  assert.equal((await command).commandOutput.text, 'context output');
  rt.destroy();
});

test('a local Claude result from the ordinary chat path remains an assistant reply', async () => {
  const { rt, procs } = makeRuntime();
  const done = [];
  rt.on('done', event => done.push(event));
  const work = rt.send('/usage', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'ordinary-command-session' });
  procs[0].say({
    type: 'assistant', message: {
      model: '<synthetic>', content: [{ type: 'text', text: 'ordinary output' }],
    },
    local_command_run: { command: 'usage', args: '' },
  });
  procs[0].say({
    type: 'result', num_turns: 0, local_command: 'usage', result: 'ordinary output',
    session_id: 'ordinary-command-session',
  });
  assert.equal((await work).text, 'ordinary output');
  assert.equal(done.length, 1);
  assert.equal(done[0].text, 'ordinary output');
  assert.equal(rt.stats.messages, 1);
  rt.destroy();
});

test('archive availability reuses the session-change gate and also rejects queued work', () => {
  const idle = makeRuntime();
  assert.equal(idle.rt.canArchive(), true);
  idle.rt.queue.push({ message: 'waiting' });
  assert.equal(idle.rt.canArchive(), false);
  idle.rt.queue.length = 0;
  idle.rt.state = 'starting';
  assert.equal(idle.rt.canArchive(), false);
  idle.rt.destroy();
});

test('a wash lock dequeues only human and wash work until the session changes', () => {
  const { rt } = makeRuntime();
  rt.ensureLocalSession();
  assert.equal(rt.markWashFailure({
    reason: 'prewrite_failed', detail: null, at: '2026-10-23T00:00:00.000Z',
    current: 10, limit: 20, by: 'tokens',
  }), true);
  const job = (message, caller) => ({ message, opts: caller ? { caller } : {},
    resolve() {}, reject() {} });
  const blocked = [
    job('group', 'group:bridge'), job('heartbeat', 'heartbeat'),
    job('order', 'order:nudge'), job('background', null),
  ];
  const human = [
    job('window dm', 'dm'), job('telegram dm', 'dm:telegram'),
    job('command', 'dm:command'), job('home dm', 'dm:home'), job('wash', 'wash'),
  ];
  rt.queue.push(blocked[0], human[0], blocked[1], human[1], blocked[2],
    human[2], human[3], blocked[3], human[4]);

  assert.equal(rt.canArchive(), false, 'queued human input must run before fallback/retry');
  assert.deepEqual(human.map(expected => rt._takeFreshJob() === expected), [true, true, true, true, true]);
  assert.deepEqual(rt.queue, blocked);
  assert.equal(rt._takeFreshJob(), null);
  assert.equal(rt.canArchive(), true, 'blocked external work does not prevent the wash itself');

  rt.newSession();
  assert.equal(rt.washLocked(), false);
  assert.equal(rt._takeFreshJob(), blocked[0], 'the original order resumes after the session changes');
  rt.destroy();
});

test('a persistent wash lock deduplicates identical order nudges before and after rebuild', async () => {
  for (const runner of ['pi', 'claude']) {
    const made = makeRuntime(runner === 'pi' ? {
      runner: 'pi',
      pi: {
        provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
        extensions: [], args: [],
      },
    } : {});
    made.rt.ensureLocalSession();
    assert.equal(made.rt.markWashFailure({
      reason: 'prewrite_failed', detail: null, at: '2026-10-23T00:00:00.000Z',
      current: 10, limit: 20, by: 'tokens',
    }), true);
    assert.equal(made.rt.failWashFallback('no_file'), true);

    const check = async runtime => {
      runtime.proc = {};
      runtime.state = 'idle';
      const duplicates = [];
      runtime.send('ORDER-1 in progress', { source: 'background', caller: 'order:nudge' });
      runtime.send('ORDER-1 in progress', { source: 'background', caller: 'order:nudge' })
        .then(value => duplicates.push(value));
      runtime.send('ORDER-1 in progress', { source: 'background', caller: 'order:nudge' })
        .then(value => duplicates.push(value));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(runtime.queue.length, 1, `${runner} keeps one nudge`);
      assert.deepEqual(duplicates, [
        { text: '', skipped: 'duplicate' },
        { text: '', skipped: 'duplicate' },
      ]);
      for (const job of runtime.queue.splice(0)) job.resolve({ text: '' });
      runtime.proc = null;
    };

    await check(made.rt);
    made.rt.destroy();
    const rebuilt = new AgentRuntime(made.rt.cfg, {
      dataDir: made.dir, spawn: () => fakeProcess(),
    });
    assert.equal(rebuilt.washFailure().stage, 'fallback_failed');
    await check(rebuilt);
    rebuilt.destroy();
    fs.rmSync(made.dir, { recursive: true, force: true });
  }
});

test('a rebuilt wash lock blocks ordinary prewrite and explicit retry starts one', async () => {
  const made = makeRuntime({
    runner: 'pi', autoWash: { enabled: true, by: 'tokens', limit: 185_000 },
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const local = made.rt.ensureLocalSession();
  made.rt._sessionLedger.registerCliSession('persisted-session', {
    firstMessage: 'fixture', hasFirstMessage: true,
  });
  made.rt._sessionLedger.completeMessage(local, '2026-10-23T00:00:00.000Z');
  made.rt._sessionLedger.setContext({ tokens: 175_000, window: 200_000, final: true });
  assert.equal(made.rt.markWashFailure({
    reason: 'prewrite_failed', detail: null, at: '2026-10-23T00:00:00.000Z',
    current: 175_000, limit: 185_000, by: 'tokens',
  }), true);
  made.rt._sessionLedger.markAutoWashAttempted();
  assert.equal(made.rt.failWashFallback('no_file'), true);
  made.rt.destroy();

  const rebuilt = new AgentRuntime(made.rt.cfg, {
    dataDir: made.dir, spawn: () => fakeProcess(),
  });
  rebuilt.state = 'busy';
  const manager = new AgentManager([]);
  let starts = 0;
  manager.instances.set(made.rt.cfg.id, rebuilt);
  manager._handoffPrewrites.set(made.rt.cfg.id, {
    attempted: new Set(), reconcile() {}, start() { starts += 1; },
  });
  manager._scheduleAutoWash(made.rt.cfg.id, rebuilt);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 0, 'ordinary threshold check does not restart the fork');
  assert.equal(manager.retryHandoffPrewrite(made.rt.cfg.id, rebuilt), true);
  assert.equal(starts, 1, 'the explicit retry starts exactly one fork');

  rebuilt.destroy();
  fs.rmSync(made.dir, { recursive: true, force: true });
});

test('a session-change reservation excludes concurrent session changes', () => {
  const { rt } = makeRuntime();
  const token = rt.beginSessionChange();
  assert.ok(token);
  assert.equal(rt.canArchive(), false);
  assert.equal(rt.beginSessionChange(), null);
  assert.deepEqual(rt.newSession(), { ok: false, reason: 'busy' });
  assert.equal(rt.endSessionChange(token), true);
  assert.equal(rt.canArchive(), true);
  rt.destroy();
});

test('an explicit Claude home reaches the child env without replacing inherited variables', async () => {
  const { rt, procs, spawns } = makeRuntime({ claudeHome: '/tmp/explicit-claude-home' });
  const work = rt.send('hello');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawns[0].options.env.CLAUDE_CONFIG_DIR, '/tmp/explicit-claude-home');
  assert.equal(spawns[0].options.env.PATH.split(path.delimiter)[0], path.join(__dirname, '..', 'bin'));
  assert.equal(spawns[0].options.env.PATH.split(path.delimiter).slice(1).join(path.delimiter), process.env.PATH);
  procs[0].say({ type: 'result', result: 'ok' });
  await work;
  rt.destroy();
});

test('an implicit Claude home does not add a config directory to the child env', async () => {
  const inherited = process.env.CLAUDE_CONFIG_DIR;
  try {
    delete process.env.CLAUDE_CONFIG_DIR;
    const { rt, procs, spawns } = makeRuntime();
    const work = rt.send('hello');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(Object.hasOwn(spawns[0].options.env, 'CLAUDE_CONFIG_DIR'), false);
    procs[0].say({ type: 'result', result: 'ok' });
    await work;
    rt.destroy();
  } finally {
    if (inherited === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = inherited;
  }
});

test('queued image attachments stay with the direct-message job that owns them', async () => {
  const { rt, procs } = makeRuntime();
  const firstImage = { type: 'image', data: 'Zmlyc3Q=', mimeType: 'image/png' };
  const secondImage = { type: 'image', data: 'c2Vjb25k', mimeType: 'image/webp' };
  const first = rt.send('first prompt', { source: 'dm', attachments: [firstImage] });
  const second = rt.send('second prompt', { source: 'dm', attachments: [secondImage] });

  procs[0].say({ type: 'system', subtype: 'init', session_id: 'attachment-session' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(userWrites(procs[0])[0].message.content, [
    { type: 'text', text: 'first prompt' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Zmlyc3Q=' } },
  ]);

  procs[0].say({ type: 'result', result: 'first answer', session_id: 'attachment-session' });
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(userWrites(procs[0])[1].message.content, [
    { type: 'text', text: 'second prompt' },
    { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'c2Vjb25k' } },
  ]);

  procs[0].say({ type: 'result', result: 'second answer', session_id: 'attachment-session' });
  await second;
  rt.destroy();
});

test('reply files stay on their owning DM or visible background turn', async () => {
  const { rt, procs, dir } = makeRuntime();
  const firstPath = path.join(dir, 'first.png');
  const secondPath = path.join(dir, 'second.png');
  fs.writeFileSync(firstPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]));
  fs.writeFileSync(secondPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 2]));
  const done = [];
  rt.on('done', event => done.push(event));

  const direct = rt.send('human question', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  const first = rt.attachReplyFiles([firstPath]);
  procs[0].say({ type: 'result', result: '', session_id: 'reply-attachment-session' });
  assert.deepEqual((await direct).attachments, first);

  const hidden = rt.send('hidden work', { source: 'background', showReply: false });
  assert.throws(() => rt.attachReplyFiles([secondPath]), /reply does not go to her/);
  procs[0].say({ type: 'result', result: '', session_id: 'reply-attachment-session' });
  assert.equal(Object.hasOwn(await hidden, 'attachments'), false);

  const visible = rt.send('visible work', { source: 'background', showReply: true });
  const second = rt.attachReplyFiles([secondPath]);
  procs[0].say({ type: 'result', result: '', session_id: 'reply-attachment-session' });
  assert.deepEqual((await visible).attachments, second);
  assert.deepEqual(done.map(event => event.attachments), [first, undefined, second]);
  assert.notEqual(first[0].path, second[0].path);
  rt.destroy();
});

test('reply files reject home group destinations and unknown destinations, but not external or home DM', async () => {
  const { rt, procs, dir } = makeRuntime();
  const file = path.join(dir, 'reply.txt'); fs.writeFileSync(file, 'reply');
  for (const [homeReply, allowed] of [['group', false], [undefined, true], ['dm', true], ['unexpected', false]]) {
    const work = rt.send('question', { source: 'background', showReply: true, caller: 'group:bridge', homeReply });
    await new Promise(resolve => setImmediate(resolve));
    if (allowed) assert.equal(rt.attachReplyFiles([file]).length, 1);
    else assert.throws(() => rt.attachReplyFiles([file]), homeReply === 'group' ? /only in a direct-message turn/ : /unknown home reply destination/);
    procs[0].say({ type: 'result', result: 'answer', session_id: 'reply-policy-session' });
    await work;
  }
  rt._backgroundTurn = { opts: { source: 'dm', homeReply: 'group' } };
  assert.throws(() => rt.attachReplyFiles([file]), /only in a direct-message turn/);
  rt._backgroundTurn = null;
  const policy = require('../src/lib/interjection-policy'), original = policy.replyFilesAllowed;
  let observed;
  policy.replyFilesAllowed = opts => { observed = opts; return false; };
  try {
    const work = rt.send('question', { source: 'background', showReply: true, homeReply: 'dm' });
    await new Promise(resolve => setImmediate(resolve));
    assert.throws(() => rt.attachReplyFiles([file]), /only in a direct-message turn/);
    assert.equal(observed.homeReply, 'dm');
    procs[0].say({ type: 'result', result: 'answer', session_id: 'reply-policy-session' });
    await work;
  } finally { policy.replyFilesAllowed = original; rt.destroy(); }
});

test('a Pi background-completion turn can own an image-only reply', async () => {
  const { rt, procs, dir } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const picture = path.join(dir, 'proactive.gif');
  fs.writeFileSync(picture, Buffer.from('GIF89a!'));
  const done = [];
  rt.on('done', event => done.push(event));
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-reply-attachment', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  wakeQueuesBackground(rt);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.currentJob.opts.source, 'background');
  const attachments = rt.attachReplyFiles([picture]);
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done.length, 1);
  assert.equal(done[0].text, '');
  assert.equal(done[0].background, true);
  assert.equal(done[0].showReply, true);
  assert.equal(typeof done[0].turnId, 'string');
  assert.deepEqual(done[0].attachments, attachments);
  rt.destroy();
});

test('a configured Pi command prefix and environment reach the child process', () => {
  const { rt, spawns } = makeRuntime({
    runner: 'pi',
    pi: {
      command: ['/opt/electron', '/opt/pi/dist/bundle/cli.js'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  rt.start();
  assert.equal(spawns[0].command, '/opt/electron');
  assert.deepEqual(spawns[0].args.slice(0, 3), [
    '/opt/pi/dist/bundle/cli.js', '--mode', 'rpc',
  ]);
  assert.equal(spawns[0].options.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(spawns[0].options.env.PATH.split(path.delimiter)[0], path.join(__dirname, '..', 'bin'));
  assert.equal(spawns[0].options.env.PATH.split(path.delimiter).slice(1).join(path.delimiter), process.env.PATH);
  rt.destroy();
});

test('the first message starts the process and delivers the turn', async () => {
  const { rt, procs } = makeRuntime();
  const p = rt.send('hello');
  assert.equal(procs.length, 1, 'lazy start fired');

  await new Promise((r) => setImmediate(r));
  procs[0].say({ type: 'result', result: 'hi back', session_id: 'sess-1' });

  const result = await p;
  assert.equal(result.text, 'hi back');
  assert.equal(rt.state, 'idle');
  assert.equal(rt.sessionId, 'sess-1');
  rt.destroy();
});

test('a message arriving mid-turn waits instead of interrupting', async () => {
  const { rt, procs } = makeRuntime();
  const first = rt.send('one');
  await new Promise((r) => setImmediate(r));
  const second = rt.send('two');

  assert.equal(rt.state, 'busy');
  assert.equal(rt.queue.length, 1, 'the second message is queued, not written');

  procs[0].say({ type: 'result', result: 'answer one' });
  assert.equal(await first, (await first));       // settle
  await new Promise((r) => setImmediate(r));
  procs[0].say({ type: 'result', result: 'answer two' });

  assert.equal((await second).text, 'answer two');
  rt.destroy();
});

test('a busy Pi turn accepts a direct-message interjection and settles it only on user delivery', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const queues = [];
  const statuses = [];
  rt.on('queue:update', event => queues.push(event));
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-interjection', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });

  assert.equal(rt.currentTurnIsAppGroup(), false);
  const interjected = rt.interject('second', {
    source: 'dm', caller: 'dm', clientMessageId: 'second-id',
    onInterjectionStart: session => statuses.push(['pending', session]),
    onInterjectionStatus: (status, session) => statuses.push([status, session]),
  });
  assert.ok(interjected);
  assert.equal(rt.queue.length, 0);
  const written = JSON.parse(procs[0].written.at(-1));
  assert.equal(typeof written.id, 'string', 'the ordinary interjection carries its own request id');
  delete written.id;
  assert.deepEqual(written, {
    type: 'prompt', message: 'second', streamingBehavior: 'steer',
  });
  assert.deepEqual(queues.at(-1).conversation, [{ id: 'second-id', interjection: true }]);
  let settled = false;
  interjected.then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);

  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'second' }] },
  });
  assert.deepEqual(await interjected, {
    text: '', interjected: true, delivered: true, localSessionId: rt.localSessionId,
    followup: false, turnId: rt.currentJob._turn.id,
  });
  assert.deepEqual(statuses, [
    ['pending', rt.localSessionId], ['delivered', rt.localSessionId],
  ]);
  assert.deepEqual(queues.at(-1).conversation, []);
  assert.ok(rt.currentJob, 'the original turn still owns the eventual reply');

  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await first;
  rt.destroy();
});

test('a visible home-group message uses the existing interjection port', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-home-group', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const interjected = rt.interject('home group', { source: 'home-group', caller: 'group:bridge' });
  assert.ok(interjected);
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'home group' }] },
  });
  assert.equal((await interjected).delivered, true);
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await first;
  rt.destroy();
});

test('only the App-group caller can interject into an App-group turn', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const first = rt.send('group turn', { source: 'group', caller: 'group' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-app-group', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'group turn' }] },
  });

  assert.equal(rt.currentTurnIsAppGroup(), true);
  assert.equal(rt.canInterject({ source: 'home-group', caller: 'group:bridge' }), false);
  const interjected = rt.interject('App group', { source: 'app-group', caller: 'group:app' });
  assert.ok(interjected);
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'App group' }] },
  });
  assert.equal((await interjected).delivered, true);
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await first;
  rt.destroy();
});

test('Pi steers and Claude writes an App-group stop message into the active turn', async () => {
  const reason = '理由-挂起-7Q3';
  for (const config of [
    { runner: 'pi', pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] } },
    { runner: 'claude' },
  ]) {
    const { rt, procs } = makeRuntime(config);
    const first = rt.send('正在做原来的工作', { source: 'dm', caller: 'dm' });
    const proc = procs[0];
    if (config.runner === 'pi') {
      proc.say({
        type: 'response', command: 'get_state', success: true,
        data: { sessionId: 'pi-stop-now', isStreaming: false },
      });
      await new Promise(resolve => setImmediate(resolve));
      proc.say({
        type: 'message_start',
        message: { role: 'user', content: [{ type: 'text', text: '正在做原来的工作' }] },
      });
    } else {
      await new Promise(resolve => setImmediate(resolve));
      proc.say({
        type: 'user', isReplay: true,
        message: { role: 'user', content: [{ type: 'text', text: '正在做原来的工作' }] },
      });
    }

    const interjected = rt.interject(`这张单先停手：${reason}`, {
      source: 'app-group', caller: 'group:app',
    });
    assert.ok(interjected, config.runner);
    if (config.runner === 'pi') {
      const prompt = JSON.parse(proc.written.at(-1));
      assert.equal(prompt.streamingBehavior, 'steer');
      assert.match(prompt.message, new RegExp(reason));
      proc.say({
        type: 'message_start',
        message: { role: 'user', content: [{ type: 'text', text: `这张单先停手：${reason}` }] },
      });
      assert.equal((await interjected).delivered, true);
      proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} } });
      proc.say({ type: 'agent_settled' });
    } else {
      assert.match(userWrites(proc).at(-1).message.content, new RegExp(reason));
      proc.say({
        type: 'user', isReplay: true,
        message: { role: 'user', content: [{ type: 'text', text: `这张单先停手：${reason}` }] },
      });
      assert.equal((await interjected).delivered, true);
      proc.say({ type: 'result', result: '原来的工作结束', session_id: 'claude-stop-now' });
    }
    await first;
    rt.destroy();
  }
});

test('a wash lock keeps a human Pi interjection and rejects the same group interjection', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-locked-interjection', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  assert.equal(rt.markWashFailure({
    reason: 'prewrite_failed', detail: null, at: '2026-10-23T00:00:00.000Z',
    current: 10, limit: 20, by: 'tokens',
  }), true);
  assert.equal(rt.canInterject({ source: 'dm', caller: 'dm' }), true);
  assert.equal(rt.canInterject({ source: 'home-group', caller: 'group:bridge' }), false);
  assert.equal(rt.canInterject({ source: 'app-group', caller: 'group:app' }), false);
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await first;
  rt.destroy();
});

test('a hidden background turn rejects home-group interjection', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const hidden = rt.send('hidden work', { source: 'background', caller: 'wash', showReply: false });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-hidden-home-group', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'hidden work' }] },
  });
  assert.equal(rt.interject('home group', { source: 'home-group', caller: 'group:bridge' }), null);
  assert.equal(rt.interject('App group', { source: 'app-group', caller: 'group:app' }), null);
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await hidden;
  rt.destroy();
});

test('a visible background turn accepts an App-group interjection', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const visible = rt.send('visible work', { source: 'background', caller: 'order:wake', showReply: true });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-visible-background', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'visible work' }] },
  });

  assert.equal(rt.canInterject({ source: 'app-group', caller: 'group:app' }), true);
  const interjected = rt.interject('App group', { source: 'app-group', caller: 'group:app' });
  assert.ok(interjected);
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'App group' }] },
  });
  assert.equal((await interjected).delivered, true);
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await visible;
  rt.destroy();
});

test('a pending approval, a login lock, and an unreplayable opener each reject an App-group interjection', async () => {
  const appGroup = { source: 'app-group', caller: 'group:app' };

  const pending = makeRuntime();
  const waiting = pending.rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));
  pending.procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'use tools' }] },
  });
  requestClaudeApproval(pending.procs[0], 'approval-1');
  assert.equal(pending.rt.canInterject(appGroup), false);
  assert.equal(pending.rt.interject('App group', appGroup), null);
  pending.rt.answerApproval('approval-1', 'allow');
  assert.equal(pending.rt.canInterject(appGroup), true);
  pending.procs[0].say({ type: 'result', result: 'done', session_id: 'approval-gate' });
  await waiting;
  pending.rt.destroy();

  const lockOwner = loginExpiry();
  const locked = makeRuntime({}, { loginExpiry: lockOwner });
  const expiring = locked.rt.send('expiring');
  await new Promise(resolve => setImmediate(resolve));
  expireClaude(locked.procs[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(locked.rt.status().login.needed, true);
  assert.equal(locked.rt.canInterject(appGroup), false);
  assert.equal(locked.rt.interject('App group', appGroup), null);
  lockOwner.complete(null);
  locked.procs[0].say({ type: 'result', result: 'after login' });
  assert.equal((await expiring).text, 'after login');
  locked.rt.destroy();

  const notReady = makeRuntime();
  const opener = notReady.rt.send('not replayed yet');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notReady.rt.canInterject(appGroup), false);
  assert.equal(notReady.rt.interject('App group', appGroup), null);
  notReady.procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'not replayed yet' }] },
  });
  assert.equal(notReady.rt.canInterject(appGroup), true);
  notReady.procs[0].say({ type: 'result', result: 'done', session_id: 'not-ready' });
  await opener;
  notReady.rt.destroy();
});

test('Pi and Claude queue a same-text direct message until the active turn opener is replayed', async () => {
  const cases = [{ runner: 'claude' }, {
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  }];

  for (const config of cases) {
    const { rt, procs } = makeRuntime(config);
    const first = rt.send('same words', { source: 'dm', caller: 'dm' });
    await new Promise(resolve => setImmediate(resolve));
    const proc = procs[0];
    if (config.runner === 'pi') {
      proc.say({
        type: 'response', command: 'get_state', success: true,
        data: { sessionId: 'pi-opener-gate', isStreaming: false },
      });
      await new Promise(resolve => setImmediate(resolve));
    }

    assert.equal(rt.interject('same words', { source: 'dm', caller: 'dm' }), null);
    const queued = rt.send('same words', { source: 'dm', caller: 'dm' });
    assert.deepEqual(rt.queue.map(job => job.message), ['same words']);

    if (config.runner === 'pi') {
      proc.say({
        type: 'message_start',
        message: { role: 'user', content: [{ type: 'text', text: 'same words' }] },
      });
      proc.say({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
      });
      proc.say({ type: 'agent_settled' });
    } else {
      proc.say({
        type: 'user', isReplay: true,
        message: { role: 'user', content: [{ type: 'text', text: 'same words' }] },
      });
      proc.say({ type: 'result', result: 'first reply', session_id: 'claude-opener-gate' });
    }
    await first;
    assert.equal(rt.queue.length, 0);
    const prompts = config.runner === 'pi'
      ? proc.written.filter(message => JSON.parse(message).type === 'prompt')
        .map(message => JSON.parse(message))
      : userWrites(proc);
    assert.equal(prompts.length, 2);
    assert.equal(
      config.runner === 'pi' ? prompts[1].streamingBehavior : undefined,
      config.runner === 'pi' ? 'followUp' : undefined,
    );

    if (config.runner === 'pi') {
      proc.say({
        type: 'message_start',
        message: { role: 'user', content: [{ type: 'text', text: 'same words' }] },
      });
      proc.say({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
      });
      proc.say({ type: 'agent_settled' });
    } else {
      proc.say({
        type: 'user', isReplay: true,
        message: { role: 'user', content: [{ type: 'text', text: 'same words' }] },
      });
      proc.say({ type: 'result', result: 'queued reply', session_id: 'claude-opener-gate' });
    }
    await queued;
    rt.destroy();
  }
});

test('a rejected Pi command interjection settles only its request id and logs no command body', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const logs = [];
  rt.on('log', event => logs.push(event));
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-command-rejection', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });

  const statuses = [];
  const commandText = '/skill:private-command-body';
  const command = rt.interject(commandText, {
    source: 'dm', caller: 'dm:command', command: 'skill:private-command-body',
    onInterjectionStatus: status => statuses.push(status),
  });
  const request = JSON.parse(procs[0].written.at(-1));
  assert.equal(typeof request.id, 'string');
  let settled = false;
  command.then(() => { settled = true; });
  procs[0].say({
    type: 'response', command: 'prompt', id: 'another-request', success: true,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);

  procs[0].say({
    type: 'response', command: 'prompt', id: request.id, success: false,
    error: 'prompt rejected\nby fixture',
  });
  assert.deepEqual(await command, {
    text: '', interjected: true, delivered: false, status: 'undelivered',
    localSessionId: rt.localSessionId,
  });
  assert.deepEqual(statuses, ['undelivered']);
  const rejectionLogs = logs.filter(event => /rejected an interjection/.test(event.message));
  assert.equal(rejectionLogs.length, 1);
  assert.match(rejectionLogs[0].message, /prompt rejected by fixture/);
  assert.equal(rejectionLogs[0].message.includes('\n'), false);
  assert.equal(rejectionLogs[0].message.includes(commandText), false);

  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await first;
  rt.destroy();
});

test('a process loss replays the opener before its requeued ordinary direct-message interjection', async () => {
  const { rt, procs } = makeRuntime();
  const statuses = [];
  const queues = [];
  rt.on('queue:update', event => queues.push(event));
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const interjected = rt.interject('recover me', {
    source: 'dm', caller: 'dm', clientMessageId: 'recover-id',
    onInterjectionStart: session => statuses.push(['pending', session]),
    onInterjectionStatus: (status, session) => statuses.push([status, session]),
  });
  rt.restart();
  assert.equal(rt.queue[0].message, 'first');
  assert.equal(rt.queue[1].message, 'recover me');
  assert.equal(rt.queue[1].opts.clientMessageId, 'recover-id');
  assert.equal(statuses.at(-1)[0], 'requeued');
  assert.deepEqual(queues.at(-1).conversation, [{ id: 'recover-id', ahead: 1 }]);
  procs[0].emit('close', 143, 'SIGTERM');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(userWrites(procs[1]).at(-1).message.content, 'first');
  procs[1].say({ type: 'result', result: 'first replay reply', session_id: 'claude-session' });
  assert.equal((await first).text, 'first replay reply');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(userWrites(procs[1]).at(-1).message.content, 'recover me');
  procs[1].say({ type: 'result', result: 'recovered reply', session_id: 'claude-session' });
  assert.equal((await interjected).text, 'recovered reply');
  rt.destroy();
});

test('Claude starts an undelivered end-of-turn interjection as a DM follow-up, not self-wake', async () => {
  const { rt, procs } = makeRuntime();
  const done = [];
  rt.on('done', event => done.push(event));
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const interjected = rt.interject('next turn', { source: 'dm', caller: 'dm' });
  procs[0].say({ type: 'result', result: 'first reply', session_id: 'claude-session' });
  await first;
  assert.equal(rt.state, 'busy');
  assert.equal(rt._sessionChangeBlocked(), true);

  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  assert.equal(rt._claudeFollowupWaitTimer, null);
  assert.equal(rt._backgroundTurn.opts.source, 'dm');
  assert.equal(rt._backgroundTurn.opts.caller, 'dm');
  assert.equal(rt._backgroundTurn.opts.interjectionFollowup, true);
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'next turn' }] },
  });
  await interjected;
  procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'second reply' }] },
  });
  procs[0].say({ type: 'result', result: 'second reply', session_id: 'claude-session' });
  assert.equal(done.at(-1).caller, 'dm');
  assert.equal(done.at(-1).interjectionFollowup, true);
  rt.destroy();
});

test('Claude follow-up keeps the interjection ticket caller (group:bridge rides home)', async () => {
  const { rt, procs } = makeRuntime();
  const done = [];
  rt.on('done', event => done.push(event));
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  // 从家桥插进来的群那批：票上带 group:bridge，续轮照票走（写死 dm 的话回话送不回家）
  const interjected = rt.interject('group batch while busy', { source: 'home-group', caller: 'group:bridge' });
  assert.notEqual(interjected, null, 'home-group/group:bridge 过插话闸');
  procs[0].say({ type: 'result', result: 'first reply', session_id: 'claude-session' });
  await first;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  assert.equal(rt._backgroundTurn.opts.caller, 'group:bridge');
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'group batch while busy' }] },
  });
  await interjected;
  procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'group reply' }] },
  });
  procs[0].say({ type: 'result', result: 'group reply', session_id: 'claude-session' });
  assert.equal(done.at(-1).caller, 'group:bridge');
  assert.equal(done.at(-1).interjectionFollowup, true);
  rt.destroy();
});

test('an interjection delivery carries the followup flag only when its ticket waited for the turn', async () => {
  const { rt, procs } = makeRuntime();
  const seen = [];
  const watch = (status, session, followup) => seen.push([status, followup]);
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  // 中途收下：票没等过轮 ⇒ followup false（这批不起续轮，不许留下记号）
  const midTurn = rt.interject('absorbed mid-turn', { source: 'home-group', caller: 'group:bridge',
    onInterjectionStatus: watch });
  assert.notEqual(midTurn, null, 'home-group/group:bridge 过插话闸');
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'absorbed mid-turn' }] },
  });
  assert.deepEqual(seen, [['delivered', false]], '中途收下不带续轮旗');
  assert.equal((await midTurn).followup, false);
  // 票留下、起了续轮、在续轮里收下 ⇒ followup true
  const held = rt.interject('answered in its followup', { source: 'home-group', caller: 'group:bridge',
    onInterjectionStatus: watch });
  procs[0].say({ type: 'result', result: 'first reply', session_id: 'claude-session' });
  await first;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  assert.equal(rt._backgroundTurn.opts.interjectionFollowup, true, '票等来了自己的续轮');
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'answered in its followup' }] },
  });
  assert.deepEqual(seen.at(-1), ['delivered', true], '续轮里收下带续轮旗');
  assert.equal((await held).followup, true);
  rt.destroy();
});

test('an interjection delivery names the turn that took it: the running one mid-turn, its own followup otherwise', async () => {
  const { rt, procs } = makeRuntime();
  const seen = [];
  const watch = (status, session, followup, turnId) => seen.push([status, followup, turnId]);
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const firstTurn = rt.currentJob._turn.id;
  const midTurn = rt.interject('absorbed mid-turn', { source: 'home-group', caller: 'group:bridge',
    onInterjectionStatus: watch });
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'absorbed mid-turn' }] },
  });
  assert.deepEqual(seen, [['delivered', false, firstTurn]]);
  assert.equal((await midTurn).turnId, firstTurn);
  const held = rt.interject('answered in its followup', { source: 'home-group', caller: 'group:bridge',
    onInterjectionStatus: watch });
  procs[0].say({ type: 'result', result: 'first reply', session_id: 'claude-session' });
  await first;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  const followupTurn = rt._backgroundTurn._turn.id;
  assert.notEqual(followupTurn, firstTurn);
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'answered in its followup' }] },
  });
  assert.deepEqual(seen.at(-1), ['delivered', true, followupTurn]);
  assert.equal((await held).turnId, followupTurn);
  rt.destroy();
});

function piSettledWithPendingInterjection(caller = 'dm') {
  const made = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const { rt, procs } = made;
  const say = event => procs[0].say(event);
  const reply = text => say({ type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }], usage: {} } });
  const user = text => say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });
  const prompts = () => procs[0].written.map(line => JSON.parse(line)).filter(row => row.type === 'prompt');
  const dones = [];
  const logs = [];
  rt.on('done', event => dones.push(event));
  rt.on('log', event => logs.push(event.message));
  async function begin() {
    const first = rt.send('first', { source: 'dm', caller: 'dm' });
    say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-pending', isStreaming: false } });
    await new Promise(resolve => setImmediate(resolve));
    user('first');
    const pending = rt.interject('still pending', { source: 'dm', caller });
    reply('first-reply');
    say({ type: 'agent_settled' });
    assert.equal((await first).text, 'first-reply');
    await new Promise(resolve => setImmediate(resolve));
    return { pending };
  }
  return { ...made, say, reply, user, prompts, dones, logs, begin };
}

test('a Pi interjection still pending when its turn settles is answered in a turn of its own; the next message waits and nothing is resent', async () => {
  const h = piSettledWithPendingInterjection();
  const { pending } = await h.begin();
  assert.equal(h.rt._interjections.length, 1);
  assert.equal(h.rt.state, 'busy');
  assert.equal(h.rt._sessionChangeBlocked(), true);
  assert.equal(h.logs.some(message => /Pi turn settled/.test(message)), false);

  const next = h.rt.send('next prompt', { source: 'dm', caller: 'dm' });
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'still pending'], 'the next message waits');

  h.user('still pending');
  const landed = await pending;
  assert.equal(landed.delivered, true);
  assert.equal(landed.followup, true);
  assert.ok(landed.turnId, 'the interjection names the turn that answers it');
  h.reply('interjection-reply');
  h.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.dones.map(event => event.text), ['first-reply', 'interjection-reply']);
  assert.equal(h.dones[1].turn.id, landed.turnId);
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'still pending', 'next prompt']);

  h.user('next prompt');
  h.reply('next-reply');
  h.say({ type: 'agent_settled' });
  assert.equal((await next).text, 'next-reply');
  assert.equal(h.prompts().filter(row => row.message === 'still pending').length, 1, 'never resent');
  assert.equal(h.logs.some(message => /unsolicited/.test(message)), false);
  h.rt.destroy();
});

test('a Pi interjection pending at the settle and then rejected frees the window at once', async () => {
  const h = piSettledWithPendingInterjection();
  const { pending } = await h.begin();
  const next = h.rt.send('next prompt', { source: 'dm', caller: 'dm' });
  const id = h.prompts().find(row => row.message === 'still pending').id;
  h.say({ type: 'response', command: 'prompt', id, success: true, data: { disposition: 'handled' } });
  assert.equal((await pending).delivered, false);
  assert.equal(h.prompts().at(-1).message, 'next prompt', 'the waiting message goes once the interjection is settled');
  h.user('next prompt');
  h.reply('next-reply');
  h.say({ type: 'agent_settled' });
  assert.equal((await next).text, 'next-reply');
  assert.equal(h.rt.state, 'idle');
  assert.equal(h.rt._claudeFollowupWaitTimer, null);
  h.rt.destroy();
});

test('a Pi interjection rejected after the settle with nothing queued leaves the window idle, not busy for 30 seconds', async () => {
  const h = piSettledWithPendingInterjection();
  const { pending } = await h.begin();
  const id = h.prompts().find(row => row.message === 'still pending').id;
  h.say({ type: 'response', command: 'prompt', id, success: false, error: 'rejected' });
  assert.equal((await pending).delivered, false);
  assert.equal(h.rt.state, 'idle');
  assert.equal(h.rt._claudeFollowupWaitTimer, null);
  h.rt.destroy();
});

test('a Pi interjection pi has not answered yet holds the next message past 30 seconds; once pi runs it, it is a turn of its own and the next message gets only its own reply', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const h = piSettledWithPendingInterjection();
  const { pending } = await h.begin();
  const next = h.rt.send('next prompt', { source: 'dm', caller: 'dm' });
  t.mock.timers.tick(90_000);
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'still pending'],
    'no clock runs while the interjection is still inside its input hook');
  assert.equal(h.logs.some(message => /got no turn of their own/.test(message)), false);

  const late = h.prompts().find(row => row.message === 'still pending').id;
  h.say({ type: 'response', command: 'prompt', id: late, success: true, data: { disposition: 'started' } });
  h.say({ type: 'agent_start' });
  h.user('still pending');
  const landed = await pending;
  assert.equal(landed.delivered, true);
  assert.equal(landed.followup, true);
  h.reply('late-reply');
  h.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.dones.map(event => event.text), ['first-reply', 'late-reply']);
  assert.equal(h.dones[1].turn.id, landed.turnId);
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'still pending', 'next prompt']);

  const own = h.prompts().find(row => row.message === 'next prompt').id;
  h.say({ type: 'response', command: 'prompt', id: own, success: true, data: { disposition: 'started' } });
  h.say({ type: 'agent_start' });
  h.user('next prompt');
  h.reply('next-reply');
  h.say({ type: 'agent_settled' });
  assert.equal((await next).text, 'next-reply');
  h.rt.destroy();
  t.mock.timers.reset();
});

test('a Pi interjection pi answered but never ran is released 30 seconds after the answer; a run it starts later neither ends nor feeds the message sent meanwhile, and its model calls count outside any turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const h = piSettledWithPendingInterjection();
  const usage = [];
  h.rt.on('usage', row => usage.push(row));
  const { pending } = await h.begin();
  const late = h.prompts().find(row => row.message === 'still pending').id;
  t.mock.timers.tick(10_000);
  h.say({ type: 'response', command: 'prompt', id: late, success: true, data: { disposition: 'started' } });
  const next = h.rt.send('next prompt', { source: 'dm', caller: 'dm' });
  t.mock.timers.tick(29_999);
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'still pending'], 'the 30 seconds count from the answer');
  t.mock.timers.tick(1);
  assert.equal((await pending).delivered, false);
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'still pending', 'next prompt']);
  let ended = false;
  next.then(() => { ended = true; }, () => { ended = true; });

  const own = h.prompts().find(row => row.message === 'next prompt').id;
  h.say({ type: 'agent_start' });
  h.user('still pending');
  h.reply('late-reply');
  h.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended, false, 'the late run does not end the message waiting for its own run');
  assert.equal(usage.at(-1).turnId, null, 'the late run\'s model call is counted outside any turn');

  h.say({ type: 'response', command: 'prompt', id: own, success: true, data: { disposition: 'started' } });
  h.say({ type: 'agent_start' });
  h.user('next prompt');
  h.reply('next-reply');
  h.say({ type: 'agent_settled' });
  const result = await next;
  assert.equal(result.text, 'next-reply');
  assert.equal(usage.at(-1).turnId, result.turn.id);
  assert.equal(h.logs.filter(message => /did not start/.test(message)).length, 1);
  h.rt.destroy();
  t.mock.timers.reset();
});

test('a message pi queued into a late run owns that run only from its own words on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const h = piSettledWithPendingInterjection();
  await h.begin();
  const late = h.prompts().find(row => row.message === 'still pending').id;
  h.say({ type: 'response', command: 'prompt', id: late, success: true, data: { disposition: 'started' } });
  const next = h.rt.send('next prompt', { source: 'dm', caller: 'dm' });
  t.mock.timers.tick(30_000);
  const own = h.prompts().find(row => row.message === 'next prompt').id;
  h.say({ type: 'response', command: 'prompt', id: own, success: true, data: { disposition: 'queued' } });
  h.say({ type: 'agent_start' });
  h.user('still pending');
  h.reply('late-reply');
  h.user('next prompt');
  h.reply('next-reply');
  h.say({ type: 'agent_settled' });
  const result = await next;
  assert.equal(result.text, 'next-reply');
  assert.equal(JSON.stringify(result.turn).includes('late-reply'), false);
  h.rt.destroy();
  t.mock.timers.reset();
});

test('a run pi starts on its own while a message is still unanswered neither ends nor feeds that message', async () => {
  const h = piSettledWithPendingInterjection();
  const usage = [];
  h.rt.on('usage', row => usage.push(row));
  const first = h.rt.send('first', { source: 'dm', caller: 'dm' });
  h.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-own-run', isStreaming: false } });
  await new Promise(resolve => setImmediate(resolve));
  const id = h.prompts().find(row => row.message === 'first').id;
  let ended = false;
  first.then(() => { ended = true; }, () => { ended = true; });

  h.say({ type: 'agent_start' });
  h.user('a background task finished');
  h.reply('wake-reply');
  h.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended, false, 'a run pi never said was this message\'s does not end it');
  assert.equal(usage.at(-1).turnId, null);

  h.say({ type: 'response', command: 'prompt', id, success: true, data: { disposition: 'started' } });
  h.say({ type: 'agent_start' });
  h.user('first');
  h.reply('first-reply');
  h.say({ type: 'agent_settled' });
  const result = await first;
  assert.equal(result.text, 'first-reply');
  assert.equal(JSON.stringify(result.turn).includes('wake-reply'), false);
  h.rt.destroy();
});

test('a run pi starts on its own while the handoff round waits gets none of that round\'s free answers, and its compaction is not that round\'s', async t => {
  const held = setInterval(() => {}, 1000);
  t.after(() => clearInterval(held));
  const h = piSettledWithPendingInterjection();
  const cards = [];
  const compactions = [];
  h.rt.on('approval', value => cards.push(value.requestId));
  h.rt.on('compaction', value => compactions.push(value));
  const recall = async id => {
    h.say({ type: 'extension_ui_request', id, method: 'select', options: ['Allow once', 'Allow for session', 'Deny'],
      title: JSON.stringify({ type: 'mousecrew_approval', source: 'builtin', tool: 'bash', title: 'Run shell command',
        input: JSON.stringify({ command: 'mousecrew-recall 口令 .mousecrew/handoff' }), washRecall: true }) });
    await new Promise(resolve => setImmediate(resolve));
  };
  const wash = h.rt.send('write the handoff', {
    source: 'background', showReply: false, caller: 'wash', handoffSkill: '/app/skills/SKILL.md',
  });
  wash.catch(() => {});
  h.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-wash-foreign', isStreaming: false } });
  await new Promise(resolve => setImmediate(resolve));
  const id = h.prompts().find(row => row.message === 'write the handoff').id;

  h.say({ type: 'agent_start' });
  h.say({ type: 'compaction_start', reason: 'threshold' });
  h.say({ type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
    result: { tokensBefore: 250_000, estimatedTokensAfter: 42_000 } });
  assert.deepEqual(compactions.map(value => value.turnId), [undefined, undefined],
    'a compaction in a run the round did not start is not recorded on that round');
  await recall('p-foreign');
  assert.deepEqual(cards, ['p-foreign'], 'the waiting round\'s free answer is not lent to a run it did not start');
  h.rt.answerApproval('p-foreign', 'deny');
  h.say({ type: 'agent_settled' });

  h.say({ type: 'response', command: 'prompt', id, success: true, data: { disposition: 'started' } });
  h.say({ type: 'agent_start' });
  await recall('p-own');
  assert.deepEqual(cards, ['p-foreign'], 'the round\'s own run still gets its free answer');
  h.rt.destroy();
});

test('a Pi interjection run that starts before its turn\'s settle comes out is answered in a turn of its own, after that turn and without lending it words', async () => {
  const h = piSettledWithPendingInterjection();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const first = h.rt.send('first', { source: 'dm', caller: 'dm' });
  h.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-overlap', isStreaming: false } });
  await tick();
  piAnswersAndStarts(h.procs[0]);
  h.user('first');
  const pending = h.rt.interject('late words', { source: 'dm', caller: 'dm' });
  h.reply('first-reply');
  const late = h.prompts().find(row => row.message === 'late words').id;
  h.say({ type: 'response', command: 'prompt', id: late, success: true, data: { disposition: 'started' } });
  h.say({ type: 'agent_start' });
  h.user('late words');
  h.reply('late-reply');
  let firstResult = null;
  first.then(result => { firstResult = result; }, error => { firstResult = { error: error.message }; });
  await tick();
  assert.equal(firstResult, null, 'the interjection run lends the turn neither its words nor an end');
  h.say({ type: 'agent_settled' });
  await tick();
  assert.equal(firstResult.text, 'first-reply', 'the first settle ends the turn with its own run\'s words alone');
  const answered = await pending;
  assert.equal(answered.delivered, true);
  assert.equal(answered.followup, true, 'the interjection is answered in a turn of its own');

  const next = h.rt.send('next prompt', { source: 'dm', caller: 'dm' });
  await tick();
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'late words'], 'the next message waits for that turn');
  h.say({ type: 'agent_settled' });
  await tick();
  assert.deepEqual(h.dones.map(event => event.text), ['first-reply', 'late-reply']);
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'late words', 'next prompt']);

  piAnswersAndStarts(h.procs[0]);
  h.user('next prompt');
  h.reply('next-reply');
  h.say({ type: 'agent_settled' });
  assert.equal((await next).text, 'next-reply');
  h.rt.destroy();
});

test('a Pi turn whose interjection run has ended before either settle comes out ends on a settle only once both are out, with its own words', async () => {
  const h = piSettledWithPendingInterjection();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const first = h.rt.send('first', { source: 'dm', caller: 'dm' });
  h.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-overlap', isStreaming: false } });
  await tick();
  piAnswersAndStarts(h.procs[0]);
  h.user('first');
  const pending = h.rt.interject('late words', { source: 'dm', caller: 'dm' });
  h.reply('first-reply');
  h.say({ type: 'agent_end', messages: [] });
  const late = h.prompts().find(row => row.message === 'late words').id;
  h.say({ type: 'response', command: 'prompt', id: late, success: true, data: { disposition: 'started' } });
  h.say({ type: 'agent_start' });
  h.user('late words');
  h.reply('late-reply');
  h.say({ type: 'agent_end', messages: [] });
  let firstResult = null;
  first.then(result => { firstResult = result; }, error => { firstResult = { error: error.message }; });
  h.say({ type: 'agent_settled' });
  await tick();
  assert.equal(firstResult, null, 'the first settle may be the interjection run\'s, so the turn does not end on it');
  h.say({ type: 'agent_settled' });
  await tick();
  assert.equal(firstResult.text, 'first-reply', 'the turn ends with its own run\'s words alone');
  const answered = await pending;
  assert.equal(answered.delivered, true);
  assert.equal(answered.followup, true, 'the interjection is answered in a turn of its own');
  await tick();
  assert.deepEqual(h.dones.map(event => event.text), ['first-reply', 'late-reply']);
  h.rt.destroy();
});

test('a Pi turn whose settle waited ends once its interjection run goes on, and that run is answered in a turn of its own', async () => {
  const h = piSettledWithPendingInterjection();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const first = h.rt.send('first', { source: 'dm', caller: 'dm' });
  h.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-goes-on', isStreaming: false } });
  await tick();
  piAnswersAndStarts(h.procs[0]);
  h.user('first');
  const pending = h.rt.interject('late words', { source: 'dm', caller: 'dm' });
  h.reply('first-reply');
  h.say({ type: 'agent_end', messages: [] });
  const late = h.prompts().find(row => row.message === 'late words').id;
  h.say({ type: 'response', command: 'prompt', id: late, success: true, data: { disposition: 'started' } });
  h.say({ type: 'agent_start' });
  h.user('late words');
  h.reply('late-reply');
  h.say({ type: 'agent_end', messages: [] });
  let firstResult = null;
  first.then(result => { firstResult = result; }, error => { firstResult = { error: error.message }; });
  h.say({ type: 'agent_settled' });
  await tick();
  assert.equal(firstResult, null, 'the first settle may be the interjection run\'s, so the turn does not end on it');
  h.say({ type: 'agent_start' });
  await tick();
  assert.equal(firstResult?.text, 'first-reply', 'the interjection run going on shows the settle was the turn\'s');
  const answered = await pending;
  assert.equal(answered.delivered, true);
  assert.equal(answered.followup, true, 'the interjection is answered in a turn of its own');
  h.reply('late-more');
  h.say({ type: 'agent_end', messages: [] });
  h.say({ type: 'agent_settled' });
  await tick();
  assert.deepEqual(h.dones.map(event => event.text), ['first-reply', 'late-replylate-more']);
  h.rt.destroy();
});

test('a Pi turn with two interjection runs open and all three past their end ends only on the third settle; each interjection gets a turn of its own', async () => {
  const h = piSettledWithPendingInterjection();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const first = h.rt.send('first', { source: 'dm', caller: 'dm' });
  h.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-three', isStreaming: false } });
  await tick();
  piAnswersAndStarts(h.procs[0]);
  h.user('first');
  const one = h.rt.interject('one words', { source: 'dm', caller: 'dm' });
  const two = h.rt.interject('two words', { source: 'dm', caller: 'dm' });
  h.reply('first-reply');
  h.say({ type: 'agent_end', messages: [] });
  const started = message => h.say({ type: 'response', command: 'prompt', success: true, data: { disposition: 'started' },
    id: h.prompts().find(row => row.message === message).id });
  started('one words');
  h.say({ type: 'agent_start' });
  h.user('one words');
  h.reply('one-reply');
  h.say({ type: 'agent_end', messages: [] });
  started('two words');
  h.say({ type: 'agent_start' });
  h.user('two words');
  h.reply('two-reply');
  h.say({ type: 'agent_end', messages: [] });
  let firstResult = null;
  first.then(result => { firstResult = result; }, error => { firstResult = { error: error.message }; });
  h.say({ type: 'agent_settled' });
  await tick();
  assert.equal(firstResult, null, 'one settle out of three runs past their end could be any of them');
  h.say({ type: 'agent_settled' });
  await tick();
  assert.equal(firstResult, null, 'two settles out of three runs past their end could be any two of them');
  h.say({ type: 'agent_settled' });
  await tick();
  assert.equal(firstResult?.text, 'first-reply', 'the third settle shows all three settled, the turn first');
  const [answeredOne, answeredTwo] = await Promise.all([one, two]);
  assert.equal(answeredOne.followup, true);
  assert.equal(answeredTwo.followup, true);
  assert.deepEqual(h.dones.map(event => event.text), ['first-reply', 'one-reply', 'two-reply']);
  h.rt.destroy();
});

test('a Pi message whose own run starts before an older run\'s settle comes out is answered with its own words alone', async () => {
  const h = piSettledWithPendingInterjection();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const first = h.rt.send('first', { source: 'dm', caller: 'dm' });
  h.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-overlap-own', isStreaming: false } });
  await tick();
  piAnswersAndStarts(h.procs[0]);
  h.user('first');
  h.reply('first-reply');
  h.say({ type: 'agent_settled' });
  assert.equal((await first).text, 'first-reply');
  h.say({ type: 'agent_start' });
  h.reply('woke');

  const next = h.rt.send('next prompt', { source: 'dm', caller: 'dm' });
  await tick();
  assert.deepEqual(h.prompts().map(row => row.message), ['first', 'next prompt']);
  piAnswersAndStarts(h.procs[0]);
  h.user('next prompt');
  h.reply('next-reply');
  let ended = false;
  next.then(() => { ended = true; }, () => { ended = true; });
  h.say({ type: 'agent_settled' });
  await tick();
  assert.equal(ended, false, 'the older run\'s late settle does not end the next message');
  h.say({ type: 'agent_settled' });
  assert.equal((await next).text, 'next-reply');
  h.rt.destroy();
});

test('forced rotation is not held by a Pi interjection its settled turn never took; the message goes to the new session', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-stuck', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const statuses = [];
  const pending = rt.interject('left behind', {
    source: 'dm', caller: 'dm', onInterjectionStatus: status => statuses.push(status),
  });
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt._interjections.length, 1);
  assert.equal(rt.state, 'busy', 'waiting for the run pi owes the interjection');

  assert.deepEqual(rt.rotate({ force: true }), { queued: false, rotating: true });
  assert.equal(rt.status().lastRotate.forced, true);
  assert.equal(rt._interjections.length, 0);
  assert.deepEqual(statuses, ['requeued']);
  for (let waited = 0; procs.length < 2 && waited < 5000; waited += 50) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(procs.length, 2, 'the old process is retired and a fresh one starts');
  procs[1].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-fresh', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  const sent = procs[1].written.map(line => JSON.parse(line)).filter(command => command.message === 'left behind');
  assert.equal(sent.length, 1, 'the left-behind message reaches the new session once');
  assert.equal(procs[0].written.map(line => JSON.parse(line))
    .filter(command => command.message === 'left behind').length, 1, 'the old process only ever got it as the interjection');
  procs[1].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'left behind' }] },
  });
  procs[1].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[1].say({ type: 'agent_settled' });
  await pending;
  rt.destroy();
});

test('forced rotation is not held by a Claude interjection waiting for its followup either; the message goes to the new session', async () => {
  const { rt, procs } = makeRuntime();
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const statuses = [];
  const pending = rt.interject('left behind', {
    source: 'dm', caller: 'dm', onInterjectionStatus: status => statuses.push(status),
  });
  procs[0].say({ type: 'result', result: 'first reply', session_id: 'claude-stuck' });
  await first;
  assert.equal(rt.state, 'busy', 'waiting for the followup Claude owes the interjection');

  assert.deepEqual(rt.rotate({ force: true }), { queued: false, rotating: true });
  assert.deepEqual(statuses, ['requeued']);
  assert.equal(rt._claudeFollowupWaitTimer, null, 'no 30-second release left to fire into the new session');
  for (let waited = 0; procs.length < 2 && waited < 5000; waited += 50) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(procs.length, 2, 'the old process is retired and a fresh one starts');
  for (let waited = 0; !userWrites(procs[1]).length && waited < 5000; waited += 50) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual(userWrites(procs[1]).map(row => row.message.content), ['left behind'],
    'the left-behind message reaches the new session once');
  procs[1].say({ type: 'result', result: 'answered fresh', session_id: 'claude-fresh' });
  assert.equal((await pending).text, 'answered fresh');
  rt.destroy();
});

test('a pending Pi interjection holds queued work until its own run settles; then its correlated copy is skipped and unrelated work starts', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  let delivered = false;
  const first = rt.send('first', { source: 'group', caller: 'group' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-correlated-hold', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const ordinary = rt.send('correlated copy', {
    source: 'group', caller: 'group', groupTurn: 'same-message',
    freshness: () => (delivered ? { skip: true, reason: 'interjected' } : null),
  });
  const unrelated = rt.send('unrelated next', {
    source: 'dm', caller: 'dm', groupTurn: 'another-message',
  });
  const interjected = rt.interject('correlated copy', {
    source: 'app-group', caller: 'group:app', groupTurn: 'same-message',
    onInterjectionStatus: status => { if (status === 'delivered') delivered = true; },
  });

  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await first;
  const prompts = () => procs[0].written.map(JSON.parse).filter(row => row.type === 'prompt').map(row => row.message);
  assert.deepEqual(prompts(), ['first', 'correlated copy'], 'nothing is sent into the run pi owes the interjection');

  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'correlated copy' }] },
  });
  assert.equal((await interjected).delivered, true);
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  assert.equal((await ordinary).skipped, 'stale');
  assert.equal(JSON.parse(procs[0].written.at(-1)).message, 'unrelated next');

  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'unrelated next' }] },
  });
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await unrelated;
  assert.equal(rt.currentJob, null);
  const copies = procs[0].written.map(JSON.parse)
    .filter(row => row.type === 'prompt' && row.message === 'correlated copy');
  assert.deepEqual(copies.map(row => row.streamingBehavior), ['steer']);
  rt.destroy();
});

test('a correlated Pi copy waits with the queue for the interjection\'s own run; 30 seconds after pi took it without one release it once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const logs = [];
  rt.on('log', event => logs.push(event));
  const first = rt.send('first', { source: 'group', caller: 'group' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-correlated-timeout', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  rt.send('held copy', { source: 'group', caller: 'group', groupTurn: 'same-message' }).catch(() => {});
  const statuses = [];
  rt.interject('held copy', {
    source: 'app-group', caller: 'group:app', groupTurn: 'same-message',
    onInterjectionStatus: status => statuses.push(status),
  }).catch(() => {});
  const steer = procs[0].written.map(JSON.parse).find(row => row.type === 'prompt' && row.streamingBehavior === 'steer');
  procs[0].say({ type: 'response', command: 'prompt', id: steer.id, success: true, data: { disposition: 'queued' } });
  procs[0].say({
    type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await first;

  t.mock.timers.tick(29_999);
  let copies = procs[0].written.map(JSON.parse)
    .filter(row => row.type === 'prompt' && row.message === 'held copy');
  assert.deepEqual(copies.map(row => row.streamingBehavior), ['steer']);
  t.mock.timers.tick(1);
  copies = procs[0].written.map(JSON.parse)
    .filter(row => row.type === 'prompt' && row.message === 'held copy');
  assert.deepEqual(copies.map(row => row.streamingBehavior), ['steer', 'followUp']);
  assert.equal(logs.filter(event => /got no turn of their own within 30000ms/.test(event.message)).length, 1);
  assert.deepEqual(statuses, ['undelivered']);
  rt.destroy();
  t.mock.timers.reset();
});

test('Claude marks a pending interjection undelivered after 30 seconds and releases queued work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  const statuses = [];
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const interjected = rt.interject('never replayed', {
    source: 'dm', caller: 'dm',
    onInterjectionStatus: status => statuses.push(status),
  });
  const queued = rt.send('ordinary queue', { source: 'dm', caller: 'dm' });
  procs[0].say({ type: 'result', result: 'first reply', session_id: 'claude-timeout' });
  await first;
  t.mock.timers.tick(29_999);
  assert.equal(userWrites(procs[0]).length, 2, 'initial write plus the stdin interjection only');
  t.mock.timers.tick(1);
  assert.deepEqual(await interjected, {
    text: '', interjected: true, delivered: false,
    status: 'undelivered', localSessionId: rt.localSessionId,
  });
  assert.deepEqual(statuses, ['undelivered']);
  assert.equal(userWrites(procs[0]).at(-1).message.content, 'ordinary queue');
  assert.equal(rt.state, 'busy', 'the released job is running');
  assert.equal(rt._idleTimer, null, 'no idle shutdown while that job runs');
  procs[0].say({ type: 'result', result: 'queued reply', session_id: 'claude-timeout' });
  await queued;
  rt.destroy();
  t.mock.timers.reset();
});

for (const [opts, turn] of [
  [{ source: 'home-group', caller: 'group:bridge' }, { source: 'dm', caller: 'dm' }],
  [{ source: 'app-group', caller: 'group:app' }, { source: 'group', caller: 'group' }],
]) {
  test(`a timed-out ${opts.source} interjection leaves the released job busy without an idle timer`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const { rt, procs } = makeRuntime();
    const first = rt.send('first', turn);
    procs[0].say({
      type: 'user', isReplay: true,
      message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
    });
    const interjected = rt.interject('never replayed', opts);
    const queued = rt.send('ordinary queue', { source: 'dm', caller: 'dm' });
    procs[0].say({ type: 'result', result: 'first reply', session_id: 'claude-timeout' });
    await first;
    t.mock.timers.tick(30_000);
    assert.equal((await interjected).delivered, false);
    assert.equal(rt.state, 'busy', 'the released job is running');
    assert.equal(rt._idleTimer, null, 'no idle shutdown while that job runs');
    assert.equal(userWrites(procs[0]).at(-1).message.content, 'ordinary queue');
    procs[0].say({ type: 'result', result: 'queued reply', session_id: 'claude-timeout' });
    await queued;
    rt.destroy();
    t.mock.timers.reset();
  });
}

test('Claude timeout clears the runner queue before a later interjection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  const statuses = [];
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  const expired = rt.interject('expired text', {
    source: 'dm', caller: 'dm',
    onInterjectionStatus: status => statuses.push(['expired', status]),
  });
  procs[0].say({ type: 'result', result: 'first reply', session_id: 'claude-timeout' });
  await first;
  t.mock.timers.tick(30_000);
  await expired;

  const next = rt.send('next prompt', { source: 'dm', caller: 'dm' });
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'next prompt' }] },
  });
  let nextSettled = false;
  const fresh = rt.interject('fresh text', {
    source: 'dm', caller: 'dm',
    onInterjectionStatus: status => statuses.push(['fresh', status]),
  });
  fresh.then(() => { nextSettled = true; });
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'fresh text' }] },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nextSettled, true);
  assert.deepEqual(statuses, [['expired', 'undelivered'], ['fresh', 'delivered']]);

  procs[0].say({ type: 'result', result: 'next reply', session_id: 'claude-timeout' });
  await next;
  rt.destroy();
  t.mock.timers.reset();
});

test('interjection eligibility keeps Telegram and Claude commands on the ordinary queue', async () => {
  const { rt, procs } = makeRuntime();
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
  });
  assert.equal(rt.interject('phone', { source: 'dm', caller: 'dm:telegram' }), null);
  assert.equal(rt.interject('/usage', { source: 'dm', caller: 'dm:command' }), null);
  const phone = rt.send('phone', { source: 'dm', caller: 'dm:telegram' });
  const command = rt.send('/usage', { source: 'dm', caller: 'dm:command', command: 'usage', verbatim: true });
  assert.deepEqual(rt.queue.map(job => job.message), ['phone', '/usage']);
  procs[0].say({ type: 'result', result: 'first reply' });
  await first;
  procs[0].say({ type: 'result', result: 'phone reply' });
  await phone;
  procs[0].say({
    type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'usage' }] },
    local_command_run: { command: 'usage', args: '' },
  });
  procs[0].say({ type: 'result', num_turns: 0, local_command: 'usage', result: 'usage' });
  await command;
  rt.destroy();
});

test('direct messages queue behind turns whose replies are hidden or sent to a group', async () => {
  const activeTurns = [
    { source: 'background', caller: 'wash', showReply: false },
    { source: 'group', caller: 'group' },
  ];

  for (const opts of activeTurns) {
    const { rt, procs } = makeRuntime();
    const active = rt.send('active turn', opts);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(rt.interject('her question', { source: 'dm', caller: 'dm' }), null);
    const queued = rt.send('her question', { source: 'dm', caller: 'dm' });
    assert.deepEqual(rt.queue.map(job => job.message), ['her question']);

    procs[0].say({ type: 'result', result: 'active reply' });
    await active;
    procs[0].say({ type: 'result', result: 'private reply' });
    assert.equal((await queued).text, 'private reply');
    rt.destroy();
  }
});

test('a stale queued message is dropped at dequeue, not at enqueue', async () => {
  const { rt, procs } = makeRuntime();
  const busy = rt.send('keep me busy');
  await new Promise((r) => setImmediate(r));

  // Fresh when queued; settled by the time it reaches the front. Checking at enqueue
  // would find nothing wrong, which is exactly why the check lives at dequeue.
  let settled = false;
  const queued = rt.send('you have new work', { freshness: () => ({ skip: settled, reason: 'order already closed' }) });
  settled = true;

  procs[0].say({ type: 'result', result: 'done with the first' });
  await busy;

  const r = await queued;
  assert.equal(r.skipped, 'stale');
  assert.equal(r.text, '');
  assert.match(r.reason, /already closed/);
  rt.destroy();
});

test('a freshness check that throws still delivers — fail open', async () => {
  const { rt, procs } = makeRuntime();
  const p = rt.send('work', { freshness: () => { throw new Error('db locked'); } });
  await new Promise((r) => setImmediate(r));
  procs[0].say({ type: 'result', result: 'delivered anyway' });
  assert.equal((await p).text, 'delivered anyway');
  rt.destroy();
});

test('context is measured from per-call usage, not an end-of-turn roll-up', async () => {
  const { rt, procs } = makeRuntime({ contextLimit: 200_000 });
  const contexts = [];
  rt.on('context', (event) => contexts.push(event));
  const p = rt.send('hi');
  await new Promise((r) => setImmediate(r));

  procs[0].say({
    type: 'assistant',
    message: { usage: { input_tokens: 1000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 2000 }, content: [] },
  });
  assert.equal(rt.contextTokens, 53_000);

  // A later call in the same turn reports the window as it now stands — the level tracks
  // the window, not the number of tool rounds.
  procs[0].say({
    type: 'assistant',
    message: { usage: { input_tokens: 1200, cache_read_input_tokens: 54_000, cache_creation_input_tokens: 0 }, content: [] },
  });
  assert.equal(rt.contextTokens, 55_200);

  procs[0].say({ type: 'result', result: 'ok' });
  await p;
  assert.deepEqual(contexts, [
    { agent: 'tester', tokens: 53_000, window: 200_000, sessionBytes: null },
    { agent: 'tester', tokens: 55_200, window: 200_000, sessionBytes: null },
    { agent: 'tester', tokens: 55_200, window: 200_000, sessionBytes: null },
  ]);
  assert.deepEqual(rt.status().context, {
    tokens: 55_200, limit: 200_000, window: 200_000, sessionBytes: null,
  });
  rt.destroy();
});

test('exiting is not amnesia: the session id is persisted for the next wake', async () => {
  const { rt, procs, dir } = makeRuntime();
  const p = rt.send('remember me');
  await new Promise((r) => setImmediate(r));
  procs[0].say({ type: 'result', result: 'ok', session_id: 'sess-abc' });
  await p;

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'session_tester.json'), 'utf8'));
  assert.equal(saved.sessionId, 'sess-abc');

  // Next start resumes that session — rotating a window is the same code path with the
  // resume deliberately skipped.
  rt.stop();
  const args = rt.buildSpawnArgs().args;
  assert.ok(args.includes('--resume'));
  assert.ok(args.includes('sess-abc'));
  rt.destroy();
});

test('rotating to a new session drops the resume', async () => {
  const { rt, procs } = makeRuntime();
  const p = rt.send('x');
  await new Promise((r) => setImmediate(r));
  procs[0].say({ type: 'result', result: 'ok', session_id: 'sess-old' });
  await p;

  const { previous } = rt.newSession();
  assert.equal(previous, 'sess-old');
  assert.equal(rt.sessionId, null);
  assert.equal(rt.contextTokens, null);
  assert.ok(!rt.buildSpawnArgs().args.includes('--resume'));
  rt.destroy();
});

test('a new-session event is numbered once before and after a runtime restart', async () => {
  const first = makeRuntime();
  const firstEvents = [];
  first.rt.on('session', event => firstEvents.push(event));
  first.rt.newSession();
  assert.equal(firstEvents[0].sessionNumber, 1);
  assert.equal(JSON.parse(fs.readFileSync(first.rt.sessionFile, 'utf8')).sessionNumber, 1);
  const cfg = first.rt.cfg;
  first.rt.destroy();

  const processes = [];
  const resumed = new AgentRuntime(cfg, {
    dataDir: first.dir,
    spawn: () => {
      const proc = fakeProcess();
      processes.push(proc);
      return proc;
    },
  });
  const resumedEvents = [];
  resumed.on('session', event => resumedEvents.push(event));
  resumed.start();
  processes[0].say({ type: 'system', subtype: 'init', session_id: 'new-session' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resumedEvents.length, 1);
  assert.equal(resumedEvents[0].sessionNumber, undefined);
  assert.equal(JSON.parse(fs.readFileSync(resumed.sessionFile, 'utf8')).sessionNumber, 1);
  resumed.destroy();
});

test('old stdout after a tokened new-session change cannot corrupt the replacement init', async () => {
  const { rt, procs, spawns, dir } = makeRuntime();
  const first = rt.send('current work');
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  procs[0].say({ type: 'result', result: 'done', session_id: 'old-session' });
  await first;

  const oldProcess = procs[0];
  const token = rt.beginSessionChange();
  assert.ok(token);
  rt.newSession(token);
  rt.endSessionChange(token);
  oldProcess.stdout.write('{"type":"system","subtype":"init","session_id":"stale-session"');
  oldProcess.emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].args.includes('--resume'), false);
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'replacement-session' });
  assert.equal(rt.sessionId, 'replacement-session');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, 'session_tester.json'), 'utf8')).sessionId,
    'replacement-session',
  );
  assert.equal(rt.buildSpawnArgs().args.includes('replacement-session'), true);
  rt.destroy();
});

test('direct-message jobs keep their execution session while queued rotation drains the queue', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-rotation-owner-'));
  const processes = [];
  let runtime;
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    spawn: () => {
      const proc = fakeProcess();
      processes.push(proc);
      return proc;
    },
    washSession: async () => {
      const token = runtime.beginSessionChange();
      assert.ok(token);
      runtime.newSession(token);
      runtime.endSessionChange(token);
      return { status: 'done' };
    },
  });
  t.after(() => {
    manager.destroyAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  runtime = manager.runtime('tester');
  const started = [];
  const options = name => ({
    source: 'dm',
    onStart: localSessionId => started.push({ name, localSessionId }),
  });

  const current = runtime.send('current work', options('current'));
  await new Promise(resolve => setImmediate(resolve));
  processes[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  const oldLocalSessionId = runtime.localSessionId;
  const before = runtime.send('queued before rotate', options('before'));
  assert.deepEqual(runtime.rotate(), { queued: true });
  const after = runtime.send('queued after rotate', options('after'));

  processes[0].say({ type: 'result', result: 'current answer', session_id: 'old-session' });
  assert.equal((await current).localSessionId, oldLocalSessionId);
  processes[0].say({ type: 'result', result: 'before answer', session_id: 'old-session' });
  assert.equal((await before).localSessionId, oldLocalSessionId);
  processes[0].say({ type: 'result', result: 'after answer', session_id: 'old-session' });
  assert.equal((await after).localSessionId, oldLocalSessionId);

  for (let pass = 0; pass < 20 && !runtime.status().lastRotate; pass++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const newLocalSessionId = runtime.localSessionId;
  assert.notEqual(newLocalSessionId, oldLocalSessionId);
  assert.equal(runtime.status().lastRotate.ok, true);

  const fresh = runtime.send('after wash', options('fresh'));
  await new Promise(resolve => setImmediate(resolve));
  processes.at(-1).say({ type: 'result', result: 'fresh answer', session_id: 'new-session' });
  assert.equal((await fresh).localSessionId, newLocalSessionId);
  assert.deepEqual(started, [
    { name: 'current', localSessionId: oldLocalSessionId },
    { name: 'before', localSessionId: oldLocalSessionId },
    { name: 'after', localSessionId: oldLocalSessionId },
    { name: 'fresh', localSessionId: newLocalSessionId },
  ]);
});

test('session history captures one title, deduplicates signals, and adopts without switching', async () => {
  const { rt, procs, dir } = makeRuntime();
  const sessionEvents = [];
  rt.on('session', (event) => sessionEvents.push(event));
  assert.equal(rt.adoptSession('imported-session', 'Imported conversation', 'claude'), true);
  assert.equal(rt.adoptSession('imported-session', 'Ignored duplicate', 'claude'), false);
  assert.throws(
    () => rt.adoptSession('pi-session', 'Wrong runner', 'pi'),
    /session runner "pi" does not match "claude"/,
  );
  assert.equal(rt.sessionId, null);
  rt._sessionLedger.sessions[0].lastActiveAt = '2026-01-01T00:00:00.000Z';

  const message = `First line\n${'x'.repeat(50)}`;
  const work = rt.send(message);
  await new Promise((resolve) => setImmediate(resolve));
  const beforeCli = JSON.parse(fs.readFileSync(path.join(dir, 'session_tester.json'), 'utf8'));
  assert.ok(beforeCli.localSessionId);
  assert.equal(beforeCli.sessionId, null);
  assert.equal(beforeCli.sessions.find((entry) => (
    entry.localSessionId === beforeCli.localSessionId
  )).sessionId, null);
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'active-session' });
  procs[0].say({ type: 'system', subtype: 'hook_started', session_id: 'active-session' });
  procs[0].say({ type: 'result', result: 'done', session_id: 'active-session' });
  await work;

  const history = rt.listSessions();
  assert.equal(history.current, 'active-session');
  assert.deepEqual(history.sessions.map((entry) => entry.sessionId), [
    'active-session', 'imported-session',
  ]);
  assert.equal(history.sessions[0].title, 'First line ' + 'x'.repeat(29));
  assert.equal(history.sessions[1].title, 'Imported conversation');
  assert.deepEqual(history.sessions.map((entry) => entry.runner), ['claude', 'claude']);
  assert.equal(sessionEvents.length, 1);
  assert.deepEqual(
    { ...sessionEvents[0], localSessionId: '<local>' },
    {
      agent: 'tester', sessionId: 'active-session', localSessionId: '<local>',
      sessionNumber: 1, reason: 'new',
    },
  );
  assert.equal(sessionEvents[0].localSessionId, history.currentLocalSessionId);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'session_tester.json'), 'utf8'));
  assert.equal(saved.sessions.length, 2);
  assert.equal(saved.sessionNumber, 1);
  rt.destroy();
});

test('a background message cannot name a new session but a later direct message can', async () => {
  const { rt, procs, dir } = makeRuntime();
  const hidden = rt.send('HIDDEN_TITLE_MARKER_104', {
    source: 'background', showReply: false,
  });
  await new Promise((resolve) => setImmediate(resolve));
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'background-first-session' });
  assert.equal(
    rt.listSessions().sessions.find((entry) => entry.sessionId === 'background-first-session').title,
    null,
  );
  procs[0].say({ type: 'result', result: 'hidden done', session_id: 'background-first-session' });
  await hidden;

  const visible = rt.send('First visible request', { source: 'dm' });
  assert.equal(
    rt.listSessions().sessions.find((entry) => entry.sessionId === 'background-first-session').title,
    'First visible request',
  );
  procs[0].say({ type: 'result', result: 'visible done', session_id: 'background-first-session' });
  await visible;
  await rt._sessionLedger.flush();
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, 'session_tester.json'), 'utf8')).sessions
      .find((entry) => entry.sessionId === 'background-first-session').title,
    'First visible request',
  );
  rt.destroy();
});

test('a group message never titles a session; her own first words still do', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const groupWork = rt.send('[group] human: GROUP_TITLE_MARKER_SHOULD_NOT_APPEAR', { source: 'group', caller: 'group' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'group-woken-session', isStreaming: false },
  });
  assert.ok(rt.readTurnSnapshot(), 'the group-woken turn has a catch-up snapshot');
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'group done' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await groupWork;
  assert.equal(rt.listSessions().sessions.find((entry) => entry.sessionId === 'group-woken-session').title, null);

  const herWork = rt.send('她自己说的第一句');
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await herWork;
  assert.equal(rt.listSessions().sessions.find((entry) => entry.sessionId === 'group-woken-session').title, '她自己说的第一句');
});

test('a group turn that dies mid-turn hands its partial to the window through one done', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const doneEvents = [];
  rt.on('done', (event) => doneEvents.push(event));
  const work = rt.send('[group] human: @tester look at this', { source: 'group', caller: 'order:wake' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'group-partial-session', isStreaming: false },
  });
  procs[0].say({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'half a group answer' },
  });
  procs[0].emit('close', 1);

  const result = await work;
  assert.equal(result.text, 'half a group answer');
  assert.equal(result.partial, true);
  assert.equal(result.turn.incomplete, true);
  assert.ok(result.localSessionId, 'group partial results carry the executing session');
  assert.equal(doneEvents.length, 1, 'the partial completes through exactly one done');
  const [done] = doneEvents;
  assert.equal(done.group, true);
  assert.equal(done.partial, true);
  assert.equal(done.text, 'half a group answer');
  assert.equal(done.caller, 'order:wake');
  assert.equal(done.turn.incomplete, true);
  assert.equal(done.localSessionId, result.localSessionId);
  rt.destroy();
});

test('a group turn interrupted by a requested restart hands its partial through the same done', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const doneEvents = [];
  rt.on('done', (event) => doneEvents.push(event));
  const work = rt.send('[group] human: @tester look at this', { source: 'group', caller: 'group' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'group-restart-session', isStreaming: false },
  });
  procs[0].say({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'restart partial' },
  });
  assert.deepEqual(rt.restart(), { ok: true, interrupted: true });

  const result = await work;
  assert.equal(result.text, 'restart partial');
  assert.equal(result.partial, true);
  assert.equal(result.turn.incomplete, true);
  assert.ok(result.localSessionId, 'group partial results carry the executing session');
  assert.equal(doneEvents.length, 1, 'the partial completes through exactly one done');
  const [done] = doneEvents;
  assert.equal(done.group, true);
  assert.equal(done.partial, true);
  assert.equal(done.text, 'restart partial');
  assert.equal(done.caller, 'group');
  assert.equal(done.turn.incomplete, true);
  assert.equal(done.localSessionId, result.localSessionId);
  procs[0].emit('close', 0);
  rt.destroy();
});

test('a direct message that dies mid-turn emits no done — its own chain files the partial', async () => {
  const { rt, procs } = makeRuntime();
  const doneEvents = [];
  rt.on('done', (event) => doneEvents.push(event));
  const work = rt.send('x', { source: 'dm' });
  await new Promise((r) => setImmediate(r));
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'half an ans' } },
  });
  procs[0].emit('close', 1);

  const result = await work;
  assert.equal(result.partial, true);
  assert.equal(doneEvents.length, 0, 'dm partials stay with the enqueue chain, no second writer');
  rt.destroy();
});

test('a new Pi session ignores background input before its first titled message', async () => {
  const { rt, procs, dir } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const oldWork = rt.send('First old request');
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'old-session', isStreaming: false },
  });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'old done' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await oldWork;

  rt.newSession();
  await new Promise((resolve) => setTimeout(resolve, 2100));
  procs[1].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'new-session', isStreaming: false },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rt.listSessions().sessions.find((entry) => entry.sessionId === 'new-session').title, null);

  const hidden = rt.send('ANOTHER_HIDDEN_TITLE_MARKER_104', {
    source: 'background', showReply: true,
  });
  procs[1].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hidden done' }], usage: {} },
  });
  procs[1].say({ type: 'agent_settled' });
  await hidden;
  assert.equal(rt.listSessions().sessions.find((entry) => entry.sessionId === 'new-session').title, null);

  const work = rt.send('First new request');
  procs[1].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: {} },
  });
  procs[1].say({ type: 'agent_settled' });
  await work;

  const history = rt.listSessions().sessions;
  assert.equal(history.find((entry) => entry.sessionId === 'old-session').title, 'First old request');
  assert.equal(history.find((entry) => entry.sessionId === 'new-session').title, 'First new request');
  await rt._sessionLedger.flush();
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, 'session_tester.json'), 'utf8')).sessions
      .find((entry) => entry.sessionId === 'new-session').title,
    'First new request',
  );
  rt.destroy();
});

test('an old session file is seeded into history and continuation does not invent its title', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-rt-legacy-'));
  fs.writeFileSync(path.join(dir, 'session_tester.json'), JSON.stringify({
    sessionId: 'legacy-session',
    contextTokens: 100,
    contextWindow: 200_000,
    sessionBytes: 1234,
    sessionMessages: 3,
    updatedAt: '2026-01-02T03:04:05.000Z',
  }));
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const rt = new AgentRuntime(cfg, { dataDir: dir, spawn: () => fakeProcess() });

  assert.deepEqual(rt.listSessions(), {
    current: 'legacy-session',
    currentLocalSessionId: null,
    sessions: [{
      sessionId: 'legacy-session', title: null,
      startedAt: '2026-01-02T03:04:05.000Z', lastActiveAt: '2026-01-02T03:04:05.000Z',
      runner: 'claude',
    }],
  });
  const migrated = JSON.parse(fs.readFileSync(rt.sessionFile, 'utf8')).sessions[0];
  assert.equal(migrated.sessionId, 'legacy-session');
  assert.equal(migrated.runner, 'claude');
  assert.deepEqual(rt.switchSession(undefined), { ok: false, reason: 'not_found' });
  assert.deepEqual(
    rt.adoptImportedSession('legacy-session', 'Legacy', 'claude'),
    { ok: false, reason: 'not_found' },
  );

  const work = rt.send('Continuation, not the first request');
  const proc = rt.proc;
  proc.say({ type: 'system', subtype: 'init', session_id: 'legacy-session' });
  proc.say({ type: 'result', result: 'continued', session_id: 'legacy-session' });
  await work;
  assert.equal(rt.listSessions().sessions[0].title, null);
  assert.equal(JSON.parse(fs.readFileSync(rt.sessionFile, 'utf8')).sessions[0].title, null);
  rt.destroy();
});

test('switching an idle session clears context and resumes that id on the next start', async () => {
  const { rt, procs, spawns, dir } = makeRuntime();
  const sessionEvents = [];
  rt.on('session', (event) => sessionEvents.push(event));
  rt.adoptSession('first-session', 'First', 'claude');
  rt.adoptSession('second-session', 'Second', 'claude');
  const firstLocal = rt.sessions.find((entry) => entry.sessionId === 'first-session').localSessionId;
  const secondLocal = rt.sessions.find((entry) => entry.sessionId === 'second-session').localSessionId;
  rt._sessionLedger.sessionId = 'first-session';
  rt._sessionLedger.localSessionId = firstLocal;
  rt._sessionLedger.setContext({ tokens: 42, final: true, window: 200_000, sessionBytes: 900 });

  assert.deepEqual(rt.switchSession('missing'), { ok: false, reason: 'not_found' });
  assert.deepEqual(rt.switchSession(secondLocal), {
    ok: true, localSessionId: secondLocal, sessionId: 'second-session', previous: firstLocal,
  });
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'session_tester.json'), 'utf8'));
  assert.equal(stored.sessionId, 'second-session');
  assert.equal(stored.contextTokens, null);
  assert.equal(stored.contextWindow, null);
  assert.equal(stored.sessionBytes, null);
  assert.deepEqual(sessionEvents, [{
    agent: 'tester', sessionId: 'second-session', localSessionId: secondLocal,
    sessionNumber: 1, reason: 'switch',
  }]);

  const work = rt.send('continue');
  assert.equal(procs.length, 1);
  assert.deepEqual(spawns[0].args.slice(-2), ['--resume', 'second-session']);
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'second-session' });
  procs[0].say({ type: 'result', result: 'continued', session_id: 'second-session' });
  assert.equal((await work).text, 'continued');
  rt.destroy();
});

test('switching back to a session restores whether that session has content', async () => {
  const { rt, procs } = makeRuntime();
  const first = rt.send('remember this', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'content-session' });
  procs[0].say({ type: 'result', result: 'remembered', session_id: 'content-session' });
  await first;
  const originalLocalSessionId = rt.localSessionId;

  rt.stop();
  rt.newSession();
  assert.equal(rt.currentSessionHasContent(), false);
  assert.equal(rt.sessionMessages, 0);

  assert.equal(rt.switchSession(originalLocalSessionId).ok, true);
  assert.equal(rt.currentSessionHasContent(), true);
  assert.equal(rt.sessionMessages, 1);
  rt.destroy();
});

test('session content distinguishes explicit empty, imported content, and legacy unknown records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-rt-content-state-'));
  fs.writeFileSync(path.join(dir, 'session_tester.json'), JSON.stringify({
    sessionId: 'empty-session',
    localSessionId: 'empty-local',
    sessionMessages: 0,
    sessions: [
      {
        localSessionId: 'empty-local', sessionId: 'empty-session', title: 'Empty',
        startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:00.000Z',
        runner: 'pi', sessionMessages: 0,
      },
      {
        localSessionId: 'legacy-local', sessionId: 'legacy-session', title: 'Legacy',
        startedAt: '2026-01-02T00:00:00.000Z', lastActiveAt: '2026-01-02T00:00:00.000Z',
        runner: 'pi',
      },
    ],
  }));
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'pi', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: path.join(dir, 'sessions'), extensions: [], args: [] },
  });
  const rt = new AgentRuntime(cfg, { dataDir: dir, spawn: () => fakeProcess() });

  assert.equal(rt.sessions.find(entry => entry.localSessionId === 'empty-local').sessionMessages, 0);
  assert.equal(rt.sessionMessages, 0);
  assert.equal(rt.currentSessionHasContent(), false);
  assert.equal(rt.switchSession('legacy-local').ok, true);
  assert.equal(rt.sessions.find(entry => entry.localSessionId === 'legacy-local').sessionMessages, null);
  assert.equal(rt.currentSessionHasContent(), true);

  rt.adoptSession('imported-session', 'Imported', 'pi');
  const imported = rt.sessions.find(entry => entry.sessionId === 'imported-session');
  assert.equal(rt.switchSession(imported.localSessionId).ok, true);
  assert.equal(rt.currentSessionHasContent(), true);
  rt.destroy();
});

test('a legacy switched session keeps its native content unknown despite a stale top-level zero', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-rt-legacy-content-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(
    path.join(__dirname, 'fixtures', 'legacy-switched-session-with-content.json'),
    path.join(dir, 'session_tester.json'),
  );
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const rt = new AgentRuntime(cfg, { dataDir: dir, spawn: () => fakeProcess() });

  const current = rt.sessions.find(entry => entry.sessionId === 'known-nonempty-session');
  assert.equal(current.sessionMessages, null);
  assert.equal(rt.sessionMessages, 0);
  assert.equal(rt.currentSessionHasContent(), true);
  rt.destroy();
});

test('a forged session switch reports a wash segment', () => {
  const { rt } = makeRuntime();
  const events = [];
  rt.on('session', (event) => events.push(event));
  rt.adoptSession('forged-session', null, 'claude');
  const forged = rt.listSessions().sessions.find((entry) => entry.sessionId === 'forged-session');

  const result = rt.switchSession(forged.localSessionId, 'wash');

  assert.equal(result.ok, true);
  assert.equal(events.at(-1).reason, 'wash');
  assert.equal(events.at(-1).localSessionId, forged.localSessionId);
  rt.destroy();
});

test('the handoff that opened a washed session stays with that session across restart', () => {
  const first = makeRuntime();
  const handoff = path.join(first.dir, '.mousecrew', 'handoff', 'tester', 'opening.md');
  first.rt.adoptSession('washed-session', null, 'claude', handoff);
  const washed = first.rt.sessions.find(entry => entry.sessionId === 'washed-session');

  assert.equal(first.rt.switchSession(washed.localSessionId, 'wash').ok, true);
  assert.equal(first.rt.currentOpeningHandoffFile(), handoff);
  assert.equal(
    JSON.parse(fs.readFileSync(first.rt.sessionFile, 'utf8')).sessions
      .find(entry => entry.sessionId === 'washed-session').openingHandoffFile,
    handoff,
  );
  const cfg = first.rt.cfg;
  first.rt.destroy();

  const resumed = new AgentRuntime(cfg, { dataDir: first.dir, spawn: () => fakeProcess() });
  assert.equal(resumed.currentOpeningHandoffFile(), handoff);
  resumed.destroy();
});

test('a Pi process receives the current session opening handoff path', () => {
  const { rt, dir } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const handoff = path.join(dir, '.mousecrew', 'handoff', 'tester', 'opening.md');
  rt.adoptSession('washed-pi-session', null, 'pi', handoff);
  const adopted = rt.sessions.find(entry => entry.sessionId === 'washed-pi-session');
  assert.equal(rt.switchSession(adopted.localSessionId, 'wash').ok, true);
  const args = rt.buildSpawnArgs().args;
  const flag = args.indexOf('--mousecrew-self-compaction');
  assert.equal(JSON.parse(args[flag + 1]).openingHandoffFile, handoff);
  rt.destroy();
});

test('session segment numbers continue from the persisted window counter', () => {
  const first = makeRuntime();
  first.rt.adoptSession('first-session', 'First', 'claude');
  first.rt.adoptSession('second-session', 'Second', 'claude');
  const firstLocal = first.rt.sessions.find(entry => entry.sessionId === 'first-session').localSessionId;
  const secondLocal = first.rt.sessions.find(entry => entry.sessionId === 'second-session').localSessionId;
  first.rt._sessionLedger.localSessionId = firstLocal;
  first.rt._sessionLedger.sessionId = 'first-session';
  assert.equal(first.rt.switchSession(secondLocal).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(first.rt.sessionFile, 'utf8')).sessionNumber, 1);
  const cfg = first.rt.cfg;
  first.rt.destroy();

  const resumed = new AgentRuntime(cfg, { dataDir: first.dir, spawn: () => fakeProcess() });
  resumed.adoptSession('third-session', 'Third', 'claude');
  const thirdLocal = resumed.sessions.find(entry => entry.sessionId === 'third-session').localSessionId;
  const events = [];
  resumed.on('session', event => events.push(event));
  assert.equal(resumed.switchSession(thirdLocal).ok, true);
  assert.equal(events[0].sessionNumber, 2);
  assert.equal(JSON.parse(fs.readFileSync(resumed.sessionFile, 'utf8')).sessionNumber, 2);
  resumed.destroy();
});

test('switching treats a running turn and a starting process as busy', async () => {
  const running = makeRuntime();
  running.rt.adoptSession('other-session', 'Other', 'claude');
  const runningLocal = running.rt.sessions.find((entry) => entry.sessionId === 'other-session').localSessionId;
  const work = running.rt.send('work');
  assert.deepEqual(running.rt.switchSession(runningLocal), { ok: false, reason: 'busy' });
  running.procs[0].say({ type: 'result', result: 'done', session_id: 'current-session' });
  await work;
  running.rt.destroy();

  const starting = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  starting.rt.adoptSession('other-session', 'Other', 'pi');
  const startingLocal = starting.rt.sessions.find((entry) => entry.sessionId === 'other-session').localSessionId;
  starting.rt.start();
  assert.equal(starting.rt.state, 'starting');
  assert.deepEqual(starting.rt.switchSession(startingLocal), { ok: false, reason: 'busy' });
  starting.rt.destroy();
});

test('two crashes in a row drop the session instead of crash-looping on it', async () => {
  const { rt, procs } = makeRuntime();
  const first = rt.send('x').catch(() => {});
  await new Promise((r) => setImmediate(r));
  procs[0].say({ type: 'result', result: 'ok', session_id: 'poison' });
  await first;

  const events = [];
  const sessionEvents = [];
  rt.on('session:reset', (e) => events.push(e));
  rt.on('session', (e) => sessionEvents.push(e));

  rt._restartCount = 2;             // as if two restarts already failed
  rt.state = 'idle';
  rt._onExit(1);

  assert.equal(rt.sessionId, null, 'a suspect session is dropped');
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, 'repeated-crash');
  assert.deepEqual(sessionEvents.at(-1), { agent: 'tester', sessionId: null, reason: 'reset' });
  rt.destroy();
});

test('stderr preserves a UTF-8 character split across process chunks', () => {
  const { rt, procs } = makeRuntime();
  const flows = [];
  rt.on('flow', event => flows.push(event));
  rt.start();

  const raw = Buffer.from('Error: 中🙂\n');
  const cut = 8;
  procs[0].stderr.write(raw.subarray(0, cut));
  procs[0].stderr.write(raw.subarray(cut));

  assert.equal(
    flows.filter(event => event.text.startsWith('stderr · '))
      .map(event => event.text.slice('stderr · '.length))
      .join(''),
    raw.toString(),
  );
  rt.destroy();
});

test('process failures already shown as flow reject the turn as reported', async () => {
  const timeout = makeRuntime();
  const timedOut = timeout.rt.send('work');
  await new Promise(resolve => setImmediate(resolve));
  timeout.rt._killAndRestart('no output for 10min');
  await assert.rejects(timedOut, error => error.reported === true);
  timeout.rt.destroy();

  const crashed = makeRuntime();
  const exited = crashed.rt.send('work');
  await new Promise(resolve => setImmediate(resolve));
  crashed.procs[0].emit('close', 1);
  assert.equal(crashed.rt.queue.length, 1);
  crashed.rt.wake();
  await new Promise(resolve => setImmediate(resolve));
  crashed.procs[1].emit('close', 1);
  await assert.rejects(exited, error => error.reported === true);
  crashed.rt.destroy();
});

test('a result with nobody waiting is discarded, not handed to the next caller', async () => {
  const { rt, procs } = makeRuntime();
  const p = rt.send('x');
  await new Promise((r) => setImmediate(r));
  procs[0].say({ type: 'result', result: 'first' });
  await p;

  // Late output from a turn that already ended. Attaching it to whoever asks next would
  // answer one question with another question's answer.
  procs[0].say({ type: 'result', result: 'ghost' });
  assert.equal(rt.currentJob, null);
  assert.equal(rt.state, 'idle');
  rt.destroy();
});

test('a direct-message process that dies mid-turn returns what it managed to say', async () => {
  const { rt, procs } = makeRuntime();
  const p = rt.send('x', { source: 'dm' });
  await new Promise((r) => setImmediate(r));
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'half an ans' } },
  });
  procs[0].emit('close', 1);

  const r = await p;
  assert.equal(r.text, 'half an ans');
  assert.equal(r.partial, true);
  assert.equal(r.turn.incomplete, true);
  assert.equal(r.turn.items.map(item => item.type).join(','), 'text,flow');
  assert.equal(r.turn.items[0].text, 'half an ans');
  assert.match(r.turn.items[1].text, /process exited \(code 1\)/);
  rt.destroy();
});

test('an unfinished tool excludes live update output from the persisted turn record', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const work = rt.send('run it', { source: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-incomplete-tool', isStreaming: false },
  });
  procs[0].say({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash', args: { command: 'fixture' } });
  procs[0].say({ type: 'tool_execution_update', toolCallId: 'tool-1', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'X'.repeat(5000) }] } });
  procs[0].emit('close', 1);

  await assert.rejects(work, error => {
    const tool = error.turn.items.find(item => item.type === 'tool');
    assert.equal(tool.status, 'incomplete');
    assert.equal(tool.output, undefined);
    return true;
  });
  rt.destroy();
});

test('a direct Pi turn owns one ordered record for text, thought, tool, retry and final text', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi', effort: 'high',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const liveTurnIds = [];
  for (const event of ['delta', 'text:end', 'thinking', 'tool', 'flow']) {
    rt.on(event, value => liveTurnIds.push(value.turnId));
  }
  const work = rt.send('show the steps', { source: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-record', isStreaming: false },
  });
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'First.' } });
  procs[0].say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'First.' }], usage: {} } });
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'reasoning' } });
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } });
  procs[0].say({
    type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash',
    args: { command: 'printf file', description: 'Print the file marker' },
  });
  procs[0].say({ type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash', result: { content: [{ type: 'text', text: 'file' }] } });
  procs[0].say({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: 'busy' });
  procs[0].say({ type: 'auto_retry_end', success: true, attempt: 1 });
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Second.' } });
  procs[0].say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Second.' }], usage: {} } });
  procs[0].say({ type: 'agent_settled' });

  const result = await work;
  assert.equal(result.text, 'First.Second.');
  assert.equal(result.turn.incomplete, false);
  assert.equal(typeof result.turn.id, 'string');
  assert.deepEqual(result.turn.items.map(item => item.type), ['text', 'thought', 'tool', 'flow', 'text']);
  assert.deepEqual(result.turn.items.filter(item => item.type === 'text').map(item => item.text), ['First.', 'Second.']);
  assert.equal(result.turn.items[1].text, 'reasoning');
  assert.equal(result.turn.items[1].effort, 'high');
  assert.equal(result.turn.items[2].output, 'file');
  assert.deepEqual(result.turn.items[2].display, { note: 'Print the file marker' });
  assert.equal(result.turn.items[3].kind, 'recovered');
  assert.ok(Number.isFinite(result.turn.durationMs));
  assert.ok(liveTurnIds.length > 0);
  assert.deepEqual([...new Set(liveTurnIds)], [result.turn.id]);
  rt.destroy();
});

for (const lateDelta of [false, true]) test(`late Pi thinking ${lateDelta ? 'delta and end' : 'end'} keeps one recorded text block`, async t => {
  const { rt, procs } = makeRuntime({ runner: 'pi', effort: 'high',
    pi: { provider: 'provider-a', model: 'model-a', extensions: [], args: [] } });
  t.after(() => rt.destroy());
  const work = rt.send('one answer', { source: 'dm' });
  procs[0].say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-late-thought', isStreaming: false } });
  const update = event => procs[0].say({ type: 'message_update', assistantMessageEvent: event });
  update({ type: 'thinking_start', contentIndex: 0 });
  update({ type: 'thinking_delta', contentIndex: 0, delta: 'Reason' });
  update({ type: 'text_delta', delta: 'One ' });
  if (lateDelta) update({ type: 'thinking_delta', contentIndex: 0, delta: ' more' });
  update({ type: 'text_delta', delta: 'answer.' });
  update({ type: 'thinking_end', contentIndex: 0 });
  procs[0].say({ type: 'message_end', message: { role: 'assistant',
    content: [{ type: 'text', text: 'One answer.' }], usage: {} } });
  const live = rt.readTurnSnapshot();
  procs[0].say({ type: 'agent_settled' });
  const result = await work;
  for (const turn of [live, result.turn]) {
    assert.deepEqual(turn.items.map(item => item.type), ['thought', 'text']);
    assert.equal(turn.items[1].text, 'One answer.');
    assert.equal(turn.items[0].text, lateDelta ? 'Reason more' : 'Reason');
    assert.equal(turn.items[0].status, 'done');
    assert.ok(Number.isFinite(turn.items[0].durationMs));
    assert.equal(turn.items[0].effort, 'high');
  }
  assert.equal(result.text, 'One answer.');
});

test('a new Pi thought still splits streaming text into distinct blocks', async t => {
  const { rt, procs } = makeRuntime({ runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', extensions: [], args: [] } });
  t.after(() => rt.destroy());
  const work = rt.send('two stages', { source: 'dm' });
  procs[0].say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-new-thought', isStreaming: false } });
  const update = event => procs[0].say({ type: 'message_update', assistantMessageEvent: event });
  update({ type: 'thinking_start', contentIndex: 0 });
  update({ type: 'thinking_delta', contentIndex: 0, delta: 'First thought' });
  update({ type: 'thinking_end', contentIndex: 0 });
  update({ type: 'text_delta', delta: 'First.' });
  update({ type: 'thinking_start', contentIndex: 2 });
  update({ type: 'thinking_delta', contentIndex: 2, delta: 'New thought' });
  update({ type: 'thinking_end', contentIndex: 2 });
  update({ type: 'text_delta', delta: 'Second.' });
  procs[0].say({ type: 'agent_settled' });
  const result = await work;
  assert.deepEqual(result.turn.items.map(item => item.type), ['thought', 'text', 'thought', 'text']);
  assert.deepEqual(result.turn.items.map(item => item.text), ['First thought', 'First.', 'New thought', 'Second.']);
});

test('turn snapshots are read-only and preserve the unfinished record until the final reply', async () => {
  const run = async (readSnapshots) => {
    const { rt, procs } = makeRuntime({
      runner: 'pi', effort: 'high',
      pi: {
        provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
        extensions: [], args: [],
      },
    });
    const work = rt.send('show the steps', { source: 'dm' });
    procs[0].say({
      type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'pi-snapshot', isStreaming: false },
    });
    procs[0].say({
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'A' },
    });
    const snapshots = [];
    if (readSnapshots) {
      for (let index = 0; index < 100; index++) snapshots.push(rt.readTurnSnapshot());
      snapshots[0].items[0].text = 'mutated caller copy';
      assert.equal(rt.readTurnSnapshot().items[0].text, 'A');
    }
    procs[0].say({
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'B' },
    });
    procs[0].say({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'AB' }], usage: {} },
    });
    procs[0].say({
      type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'a.txt' },
    });
    procs[0].say({
      type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read',
      result: { content: [{ type: 'text', text: 'file' }] },
    });
    procs[0].say({ type: 'agent_settled' });
    const result = await work;
    assert.equal(rt.readTurnSnapshot(), null);
    rt.destroy();
    return { result, snapshots };
  };
  const normalize = (turn) => ({
    version: turn.version,
    incomplete: turn.incomplete,
    items: turn.items.map(({ startedAt: _startedAt, durationMs: _durationMs, ...item }) => item),
  });

  const read = await run(true);
  const unread = await run(false);

  assert.equal(Object.hasOwn(read.snapshots[1], 'durationMs'), false);
  assert.equal(Object.hasOwn(read.snapshots[1], 'incomplete'), false);
  assert.equal(Object.hasOwn(read.snapshots[1].items[0], 'durationMs'), false);
  assert.deepEqual(normalize(read.result.turn), normalize(unread.result.turn));
});

test('a background relay keeps its own recipient on the active and final turn only', async () => {
  const { rt, procs } = makeRuntime({ runner: 'pi', pi: {
    provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [],
  } });
  try {
    const manager = { get: () => ({ transport: 'local' }), runtime: () => rt };
    const recipient = { id: 'relay-id', side: 'side' };
    let started;
    const relay = sendBackgroundMessage(manager, 'tester', 'reply to the side window', {
      showReply: true, delivery: null, caller: 'main-window-message', mainWindowReplyTo: recipient,
      onStart: () => { started = rt.readTurnSnapshot(); },
    });
    const direct = rt.send('reply to the human', { source: 'dm' });
    procs[0].say({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'pi-relay-snapshot', isStreaming: false } });
    assert.deepStrictEqual(started.mainWindowReplyTo, recipient);
    const say = text => procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
    say('side window reply');
    const streamed = rt.readTurnSnapshot();
    assert.equal(streamed.items[0].text, 'side window reply');
    assert.deepStrictEqual(streamed.mainWindowReplyTo, recipient);
    procs[0].say({ type: 'agent_settled' });
    const result = await relay;
    assert.equal(result.turn.id, started.id);
    assert.deepStrictEqual(result.turn.mainWindowReplyTo, recipient);
    say('human reply');
    assert.equal(rt.readTurnSnapshot().items[0].text, 'human reply');
    assert.equal(rt.readTurnSnapshot().mainWindowReplyTo, undefined);
    procs[0].say({ type: 'agent_settled' });
    assert.equal((await direct).turn.mainWindowReplyTo, undefined);
  } finally { rt.destroy(); }
});

test('turn snapshots follow conversation visibility and omit a held background prefix', () => {
  const { rt } = makeRuntime();
  const turn = {
    version: 1, id: 'turn-id', startedAt: '2026-10-14T00:00:00.000Z',
    items: [
      { type: 'text', id: 'text-1', text: '  ', startedAt: '2026-10-14T00:00:00.000Z' },
      { type: 'thought', id: 'thought-1', text: 'work', status: 'running', startedAt: '2026-10-14T00:00:01.000Z' },
    ],
  };
  const job = (source, showReply) => ({
    _startedAt: Date.now(), _turn: structuredClone(turn), opts: { source, showReply },
  });

  assert.equal(rt.readTurnSnapshot(), null);
  rt.queue.push(job('dm'));
  assert.equal(rt.readTurnSnapshot(), null, 'queued work has no active record');
  rt.queue.length = 0;

  rt.currentJob = job('dm');
  assert.equal(rt.readTurnSnapshot().items.length, 2);
  rt.currentJob = job('group');
  assert.equal(rt.readTurnSnapshot().items.length, 2, 'a group-woken turn has a catch-up snapshot');
  rt.currentJob = job('meeting:room');
  assert.equal(rt.readTurnSnapshot().items.length, 2);
  rt.currentJob = job('background', false);
  assert.equal(rt.readTurnSnapshot().items.length, 2, 'a background turn whose reply is not hers is visible too');
  rt.currentJob = job('background', true);
  assert.deepEqual(rt.readTurnSnapshot({ hiddenText: '  ' }).items, [turn.items[1]]);
  assert.equal(rt.currentJob._turn.items.length, 2, 'filtering the snapshot does not edit the record');

  rt.currentJob = null;
  rt._backgroundTurn = job('background', true);
  assert.equal(rt.readTurnSnapshot().items.length, 2, 'a Pi background-completion turn is visible');
  rt._backgroundTurn = null;
  assert.equal(rt.readTurnSnapshot(), null, 'a finished or interrupted turn is no longer current');
  rt.destroy();
});

test('turn snapshots clear after abort, requested restart, and process exit settle the reply', async () => {
  const aborted = makeRuntime();
  const abortedWork = aborted.rt.send('slow', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  aborted.procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial abort' } },
  });
  assert.equal(aborted.rt.readTurnSnapshot().items[0].text, 'partial abort');
  assert.deepEqual(aborted.rt.abort(), { ok: true });
  aborted.procs[0].say({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    terminal_reason: 'aborted_streaming', result: 'partial abort',
  });
  await abortedWork;
  assert.equal(aborted.rt.readTurnSnapshot(), null);
  aborted.rt.destroy();

  const restarted = makeRuntime();
  const restartedWork = restarted.rt.send('restart me', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  restarted.procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial restart' } },
  });
  assert.equal(restarted.rt.readTurnSnapshot().items[0].text, 'partial restart');
  assert.deepEqual(restarted.rt.restart(), { ok: true, interrupted: true });
  assert.equal((await restartedWork).turn.incomplete, true);
  assert.equal(restarted.rt.readTurnSnapshot(), null);
  restarted.procs[0].emit('close', 0);
  restarted.rt.destroy();

  const exited = makeRuntime();
  const exitedWork = exited.rt.send('crash', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  exited.procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial exit' } },
  });
  assert.equal(exited.rt.readTurnSnapshot().items[0].text, 'partial exit');
  exited.procs[0].emit('close', 1);
  assert.equal((await exitedWork).turn.incomplete, true);
  assert.equal(exited.rt.readTurnSnapshot(), null);
  exited.rt.destroy();
});

test('a one-shot exec turn exposes the same visible current turn snapshot', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'exec', exec: { command: 'controlled-child', args: [] },
  });
  const work = rt.send('work', { source: 'dm' });
  assert.deepEqual(rt.readTurnSnapshot().items, []);
  procs[0].stdout.write('one-shot output');
  assert.equal(rt.readTurnSnapshot().items[0].text, 'one-shot output');
  procs[0].emit('close', 0);
  const result = await work;
  assert.equal(result.turn.items[0].text, 'one-shot output');
  assert.equal(rt.readTurnSnapshot(), null);
  rt.destroy();
});

test('a recovered Claude retry keeps two retry rows and the upstream reply', async () => {
  const { rt, procs } = makeRuntime();
  const flows = [];
  rt.on('flow', event => flows.push(event));
  const work = rt.send('hello', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3,
    retry_delay_ms: 552, error_status: 529, error: 'overloaded',
  });
  procs[0].say({
    type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 3,
    retry_delay_ms: 1206, error_status: 529, error: 'overloaded',
  });
  procs[0].say({
    type: 'stream_event', event: { type: 'message_start', message: { role: 'assistant' } },
  });
  procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'Hello from fake.' }] },
  });
  procs[0].say({
    type: 'result', subtype: 'success', is_error: false,
    terminal_reason: 'completed', result: 'Hello from fake.',
  });

  const result = await work;
  assert.equal(result.text, 'Hello from fake.');
  assert.equal(result.turn.incomplete, false);
  assert.deepEqual(result.turn.items.map(item => item.type), ['flow', 'flow', 'text']);
  assert.deepEqual(result.turn.items.filter(item => item.type === 'flow').map(item => item.kind), [
    'retry', 'recovered',
  ]);
  assert.equal(flows.filter(event => event.kind === 'recovered').length, 1);
  rt.destroy();
});

test('a Claude API failure keeps text, tool and retries but never records the synthetic reply', async () => {
  const { rt, procs } = makeRuntime();
  const work = rt.send('inspect', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial before failure.' } },
  });
  procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'Partial before failure.' }] },
  });
  procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'toolu_fake1', name: 'Read', input: { file_path: 'a.txt' } }] },
  });
  procs[0].say({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fake1', content: 'contents', is_error: false }] },
  });
  for (const [attempt, retry_delay_ms] of [[1, 546], [2, 1180], [3, 2462]]) {
    procs[0].say({
      type: 'system', subtype: 'api_retry', attempt, max_retries: 3,
      retry_delay_ms, error_status: 529, error: 'overloaded',
    });
  }
  const exact = 'API Error: 529 Overloaded. This is a server-side issue.';
  procs[0].say({
    type: 'assistant', is_api_error_message: true, error: 'server_error',
    message: { model: '<synthetic>', content: [{ type: 'text', text: exact }] },
  });
  procs[0].say({
    type: 'result', subtype: 'success', is_error: true,
    terminal_reason: 'api_error', api_error_status: 529, result: exact,
  });

  await assert.rejects(work, error => {
    assert.equal(error.message, exact);
    assert.equal(error.text, 'Partial before failure.');
    assert.equal(error.turn.incomplete, true);
    assert.deepEqual(error.turn.items.map(item => item.type), [
      'text', 'tool', 'flow', 'flow', 'flow', 'flow',
    ]);
    assert.deepEqual(error.turn.items.filter(item => item.type === 'flow').map(item => item.kind), [
      'retry', 'retry', 'retry', 'error',
    ]);
    assert.equal(error.turn.items.some(item => item.type === 'text' && item.text.includes('API Error')), false);
    return true;
  });
  rt.destroy();
});

test('Claude whole text without deltas survives a later API failure', async () => {
  const { rt, procs } = makeRuntime();
  const work = rt.send('inspect', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'Whole text before failure.' }] },
  });
  procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a.txt' } }] },
  });
  procs[0].say({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'contents', is_error: false }] },
  });
  const exact = 'API Error: 400 fixture';
  procs[0].say({
    type: 'assistant', is_api_error_message: true,
    message: { model: '<synthetic>', content: [{ type: 'text', text: exact }] },
  });
  procs[0].say({
    type: 'result', subtype: 'success', is_error: true,
    terminal_reason: 'api_error', api_error_status: 400, result: exact,
  });

  await assert.rejects(work, error => {
    assert.equal(error.text, 'Whole text before failure.');
    assert.equal(error.turn.incomplete, true);
    assert.deepEqual(error.turn.items.filter(item => item.type === 'text').map(item => item.text), [
      'Whole text before failure.',
    ]);
    return true;
  });
  rt.destroy();
});

test('Claude thinking and assistant boundaries persist in event order', async () => {
  const { rt, procs } = makeRuntime({ effort: 'high' });
  const work = rt.send('reason and inspect', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'stream_event',
    event: {
      type: 'content_block_start', index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
  });
  procs[0].say({
    type: 'stream_event',
    event: {
      type: 'content_block_delta', index: 0,
      delta: { type: 'thinking_delta', thinking: 'Checking.', estimated_tokens: null },
    },
  });
  procs[0].say({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'First.' }] },
  });
  procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a.txt' } }] },
  });
  procs[0].say({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'file', is_error: false }] },
  });
  procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'Second.' }] },
  });
  procs[0].say({
    type: 'result', subtype: 'success', is_error: false,
    terminal_reason: 'completed', result: 'Second.',
  });

  const result = await work;
  assert.equal(result.text, 'Second.');
  assert.deepEqual(result.turn.items.map(item => item.type), ['thought', 'text', 'tool', 'text']);
  assert.equal(result.turn.items[0].text, 'Checking.');
  assert.equal(result.turn.items[0].status, 'done');
  assert.deepEqual(result.turn.items.filter(item => item.type === 'text').map(item => item.text), [
    'First.', 'Second.',
  ]);
  rt.destroy();
});

test('a Pi abort marks only the caller result as interrupted', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const done = [];
  rt.on('done', event => done.push(event));

  const interruptedWork = rt.send('write until stopped', { source: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-interrupted-result', isStreaming: false },
  });
  procs[0].say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'half answer' },
  });
  assert.deepEqual(rt.abort(), { ok: true });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'half answer' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  const interrupted = await interruptedWork;
  assert.equal(interrupted.text, 'half answer');
  assert.equal(interrupted.interrupted, true);
  assert.equal(Object.hasOwn(done[0], 'interrupted'), false, 'the public done event keeps its existing shape');

  const normalWork = rt.send('finish normally', { source: 'dm' });
  procs[0].say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'whole answer' },
  });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'whole answer' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  const normal = await normalWork;
  assert.equal(normal.text, 'whole answer');
  assert.equal(Object.hasOwn(normal, 'interrupted'), false);
  assert.equal(Object.hasOwn(done[1], 'interrupted'), false);
  rt.destroy();
});

test('Claude non-streamed text is recorded and a real abort keeps partial output successful', async () => {
  const whole = makeRuntime();
  const wholeWork = whole.rt.send('whole', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  whole.procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'One complete reply.' }] },
  });
  whole.procs[0].say({
    type: 'result', subtype: 'success', is_error: false,
    terminal_reason: 'completed', result: 'One complete reply.',
  });
  const wholeResult = await wholeWork;
  assert.equal(wholeResult.text, 'One complete reply.');
  assert.deepEqual(wholeResult.turn.items.map(item => item.text), ['One complete reply.']);
  whole.rt.destroy();

  const aborted = makeRuntime();
  const abortedWork = aborted.rt.send('slow', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  aborted.procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'word0 word1 ' } },
  });
  aborted.procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'word0 word1 ' }] },
  });
  assert.deepEqual(aborted.rt.abort(), { ok: true });
  aborted.procs[0].say({ type: 'system', subtype: 'init' });
  aborted.procs[0].say({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    terminal_reason: 'aborted_streaming', num_turns: 2,
    errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
  });
  const abortedResult = await abortedWork;
  assert.equal(abortedResult.text, 'word0 word1 ');
  assert.equal(abortedResult.turn.incomplete, false);
  assert.deepEqual(abortedResult.turn.items.map(item => item.type), ['text']);
  aborted.rt.destroy();
});

test('a Claude tool abort keeps completed output and closes the interrupted tool successfully', async () => {
  const { rt, procs } = makeRuntime();
  const work = rt.send('run the slow tool', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'Running it now.' }] },
  });
  procs[0].say({
    type: 'assistant',
    message: { content: [{
      type: 'tool_use', id: 'toolu_slow1', name: 'Bash', input: { command: 'sleep 30' },
    }] },
  });
  assert.deepEqual(rt.abort(), { ok: true });
  procs[0].say({
    type: 'user',
    message: { content: [{
      type: 'tool_result', tool_use_id: 'toolu_slow1', is_error: true,
      content: "The user doesn't want to proceed with this tool use.",
    }] },
  });
  procs[0].say({
    type: 'user',
    message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
  });
  procs[0].say({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    terminal_reason: 'aborted_tools', stop_reason: 'tool_use', num_turns: 3,
    errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'],
  });

  const result = await work;
  assert.equal(result.text, 'Running it now.');
  assert.equal(result.turn.incomplete, false);
  assert.deepEqual(result.turn.items.map(item => item.type), ['text', 'tool']);
  assert.deepEqual({
    status: result.turn.items[1].status,
    output: result.turn.items[1].output,
  }, {
    status: 'error',
    output: "The user doesn't want to proceed with this tool use.",
  });
  rt.destroy();
});

test('a background process that dies mid-turn rejects its partial output', async () => {
  const { rt, procs } = makeRuntime();
  const p = rt.send('hidden work', { source: 'background', showReply: false });
  await new Promise((r) => setImmediate(r));
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'unfinished' } },
  });
  procs[0].emit('close', 7);

  await assert.rejects(p, /process exited \(code 7\) mid-turn after incomplete output/);
  rt.destroy();
});

test('destroy leaves no live timer behind', async () => {
  // Cleanup code can be the leak: stop() arms fallback kill timers, and in a test process
  // those are the only live handles — the run would sit there for their full duration.
  const { rt, procs } = makeRuntime();
  const p = rt.send('x').catch(() => {});
  await new Promise((r) => setImmediate(r));
  procs[0].say({ type: 'result', result: 'ok' });
  await p;
  rt.destroy();

  const live = process.getActiveResourcesInfo().filter((r) => r === 'Timeout');
  assert.equal(live.length, 0, `expected no live timers, found ${live.length}`);
});

test('status reports enough to act on without opening the database', () => {
  const { rt } = makeRuntime();
  const s = rt.status();
  for (const key of ['id', 'state', 'queueLength', 'processAlive', 'sessionId', 'context', 'sessionMessages', 'compactions']) {
    assert.ok(key in s, `status is missing ${key}`);
  }
  assert.equal(s.compactions, 0);
  assert.deepEqual(s.context, {
    tokens: null, limit: 200_000, window: 200_000, sessionBytes: null,
  });
  rt.destroy();
});

test('runtime alone counts successful compactions and restores each session count', () => {
  const { rt, dir } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  rt.ensureLocalSession();
  const firstLocalSessionId = rt.localSessionId;
  const events = [];
  rt.on('compaction', event => events.push(event));

  rt._handleSignal({ type: 'compaction', phase: 'start', reason: 'manual' });
  rt._handleSignal({
    type: 'compaction', phase: 'end', reason: 'manual', ok: false,
    tokensBefore: null, tokensAfter: null,
  });
  rt._handleSignal({ type: 'compaction', phase: 'start', reason: 'overflow' });
  rt._handleSignal({
    type: 'compaction', phase: 'end', reason: 'overflow', ok: true,
    tokensBefore: 250_000, tokensAfter: 42_000,
  });
  rt._handleSignal({ type: 'compaction', phase: 'start', reason: 'threshold', hidden: true });
  rt._handleSignal({
    type: 'compaction', phase: 'end', reason: 'threshold', hidden: true, ok: false,
    tokensBefore: null, tokensAfter: null,
  });

  assert.equal(rt.status().compactions, 1);
  assert.deepEqual(events, [
    { agent: 'tester', phase: 'start', reason: 'manual' },
    {
      agent: 'tester', phase: 'end', reason: 'manual', ok: false, count: 0,
      tokensBefore: null, tokensAfter: null,
    },
    { agent: 'tester', phase: 'start', reason: 'overflow' },
    {
      agent: 'tester', phase: 'end', reason: 'overflow', ok: true, count: 1,
      tokensBefore: 250_000, tokensAfter: 42_000,
    },
  ]);
  rt.destroy();

  const resumed = new AgentRuntime(rt.cfg, { dataDir: dir, spawn: () => fakeProcess() });
  assert.equal(resumed.status().compactions, 1);
  resumed.newSession();
  assert.equal(resumed.status().compactions, 0);
  assert.equal(resumed.switchSession(firstLocalSessionId).ok, true);
  assert.equal(resumed.status().compactions, 1);
  resumed.destroy();
});

test('the manager forwards runtime compaction events without changing them', () => {
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'pi', workDir: '/tmp/manager-compaction',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const manager = new AgentManager([cfg]);
  const events = [];
  manager.on('compaction', event => events.push(event));
  manager.runtime('tester').emit('compaction', {
    agent: 'tester', phase: 'end', reason: 'manual', ok: true, count: 1,
    tokensBefore: 250_000, tokensAfter: 42_000,
  });
  assert.deepEqual(events, [{
    agent: 'tester', phase: 'end', reason: 'manual', ok: true, count: 1,
    tokensBefore: 250_000, tokensAfter: 42_000,
  }]);
  manager.destroyAll();
});

test('runtime and manager forward self-compaction progress codes without UI text', () => {
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'pi', workDir: '/tmp/manager-self-compaction',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const manager = new AgentManager([cfg]);
  const events = [];
  manager.on('self-compaction', event => events.push(event));
  manager.runtime('tester')._handleSignal({
    type: 'self-compaction', phase: 'rewrite', reason: 'missing_details',
  });
  assert.deepEqual(events, [{
    agent: 'tester', phase: 'rewrite', reason: 'missing_details',
  }]);
  manager.destroyAll();
});

test('the manager forwards runtime context events without changing them', () => {
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: '/tmp/manager-context',
  });
  const manager = new AgentManager([cfg]);
  const events = [];
  manager.on('context', (event) => events.push(event));
  manager.runtime('tester').emit('context', {
    agent: 'tester', tokens: 12_000, window: 200_000, sessionBytes: 3456,
  });
  assert.deepEqual(events, [{
    agent: 'tester', tokens: 12_000, window: 200_000, sessionBytes: 3456,
  }]);
  manager.destroyAll();
});

test('a runner handshake runs once and settled Pi stats update context', async () => {
  const { rt, procs, dir } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const contexts = [];
  rt.on('context', (event) => contexts.push(event));

  const work = rt.send('hello');
  assert.equal(rt.state, 'starting');
  assert.deepEqual(procs[0].written.map((line) => JSON.parse(line)), [{ type: 'get_state' }]);
  rt.start();
  assert.equal(procs.length, 1);
  assert.equal(procs[0].written.length, 1);

  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-session', isStreaming: false },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rt.sessionId, 'pi-session');
  assert.equal(rt.state, 'busy');
  const opener = JSON.parse(procs[0].written[1]);
  assert.equal(typeof opener.id, 'string', 'the turn prompt carries a request id');
  delete opener.id;
  assert.deepEqual(opener, {
    type: 'prompt', message: 'hello', streamingBehavior: 'followUp',
  });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  assert.equal((await work).text, 'hi');
  assert.deepEqual(JSON.parse(procs[0].written[2]), { type: 'get_session_stats' });
  const sessionFile = path.join(dir, 'pi-session.jsonl');
  fs.writeFileSync(sessionFile, '123456');
  procs[0].say({
    type: 'response', command: 'get_session_stats', success: true,
    data: {
      contextUsage: { tokens: 42_000, contextWindow: 1_048_576 },
      sessionFile,
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(contexts, [{
    agent: 'tester', tokens: 42_000, window: 1_048_576, sessionBytes: 6,
  }]);
  assert.deepEqual(rt.status().context, {
    tokens: 42_000, limit: 1_048_576, window: 1_048_576, sessionBytes: 6,
  });
  assert.equal(rt.currentSessionFile(), sessionFile);
  rt.destroy();
});

test('Pi context follows every model call within a turn, not just the end', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const contexts = [];
  rt.on('context', (event) => contexts.push(event));

  const work = rt.send('hello');
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-session', isStreaming: false },
  });
  await new Promise((resolve) => setImmediate(resolve));

  const statsRequests = () => procs[0].written
    .filter((line) => JSON.parse(line).type === 'get_session_stats').length;
  const answerStats = (tokens) => procs[0].say({
    type: 'response', command: 'get_session_stats', success: true,
    data: { contextUsage: { tokens, contextWindow: 272_000 }, sessionFile: null },
  });

  // 第一次模型调用结束：不等轮末就问了一次，数跟上
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'one' }], usage: {} },
  });
  assert.equal(statsRequests(), 1, 'first model call asks immediately');
  answerStats(1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rt.status().context.tokens, 1000);

  // 第二次模型调用结束：又问一次——两次调用之间数动了
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'two' }], usage: {} },
  });
  assert.equal(statsRequests(), 2);
  answerStats(1800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rt.status().context.tokens, 1800);

  // 轮末照旧再问；同一把尺子，中间没有别的变化时轮末不再跳
  procs[0].say({ type: 'agent_settled' });
  assert.equal(statsRequests(), 3);
  answerStats(1800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rt.status().context.tokens, 1800);
  assert.deepEqual(contexts.map((event) => event.tokens), [1000, 1800, 1800]);
  await work;
  rt.destroy();
});

test('a Pi turn failure rejects its job and the same process handles the queued turn', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'deepseek', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const deltas = [];
  const flows = [];
  rt.on('delta', ({ text }) => deltas.push(text));
  rt.on('flow', event => flows.push(event));

  const failed = rt.send('first');
  const next = rt.send('second');
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-session', isStreaming: false },
  });
  procs[0].say({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'visible partial' },
  });
  procs[0].say({
    type: 'message_end',
    message: {
      role: 'assistant', provider: 'deepseek', stopReason: 'error',
      rawStopReason: 'authentication_error', errorMessage: '401 Authentication Fails',
      content: [{ type: 'text', text: 'visible partial' }], usage: {},
    },
  });
  procs[0].say({ type: 'agent_settled' });

  await assert.rejects(failed, /401 Authentication Fails/);
  assert.deepEqual(deltas, ['visible partial']);
  assert.equal(flows.length, 1);
  assert.equal(flows[0].text, '401 Authentication Fails');
  assert.equal(flows[0].showInConversation, true);
  assert.equal(flows[0].turn, true);
  assert.equal(procs.length, 1);
  assert.equal(rt.state, 'busy');
  const queued = JSON.parse(procs[0].written.at(-1));
  assert.equal(typeof queued.id, 'string', 'the queued turn prompt carries a request id');
  delete queued.id;
  assert.deepEqual(queued, {
    type: 'prompt', message: 'second', streamingBehavior: 'followUp',
  });

  procs[0].say({
    type: 'message_end',
    message: {
      role: 'assistant', stopReason: 'stop',
      content: [{ type: 'text', text: 'second answer' }], usage: {},
    },
  });
  procs[0].say({ type: 'agent_settled' });
  assert.equal((await next).text, 'second answer');
  assert.equal(rt.state, 'idle');
  assert.equal(procs.length, 1);
  rt.destroy();
});

test('a settled Kimi turn refreshes quota without delaying its reply', async () => {
  const source = {
    calls: [],
    get(command) {
      this.calls.push(command);
      return Promise.resolve({
        type: 'quota', provider: 'kimi', windows: [{
          minutes: 300, usedPercent: 2, resetsAt: '2026-09-24T09:30:00.000Z',
        }],
      });
    },
  };
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'kimi-coding', model: 'k3', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  }, { kimiQuota: source });
  const events = [];
  rt.on('quota', (event) => events.push(event));

  const work = rt.send('hello');
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-session', isStreaming: false },
  });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  assert.equal((await work).text, 'hi');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(source.calls, ['pi']);
  assert.deepEqual(events, [{
    agent: 'tester', provider: 'kimi', windows: [{
      minutes: 300, usedPercent: 2, resetsAt: '2026-09-24T09:30:00.000Z',
    }],
  }]);
  rt.destroy();
});

test('a settled ChatGPT-login OpenAI turn refreshes Codex quota through the same runtime path', async () => {
  const source = {
    calls: 0,
    get() {
      this.calls++;
      return Promise.resolve({
        type: 'quota', provider: 'codex', windows: [{
          minutes: 10080, usedPercent: 3, resetsAt: '2026-11-02T08:01:08.000Z',
        }],
      });
    },
  };
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'openai', model: 'gpt-6-astra', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  }, { codexQuota: source });
  const events = [];
  rt.on('quota', event => events.push(event));
  const work = rt.send('hello');
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-session', isStreaming: false },
  });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: {} },
  });
  rt.runner.billing = 'subscription';
  procs[0].say({ type: 'agent_settled' });
  assert.equal((await work).text, 'hi');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(source.calls, 1);
  assert.deepEqual(events, [{
    agent: 'tester', provider: 'codex', windows: [{
      minutes: 10080, usedPercent: 3, resetsAt: '2026-11-02T08:01:08.000Z',
    }],
  }]);
  rt.destroy();
});

test('settled legacy and new Codex windows refresh through one cached app-server read and emit cards', async t => {
  const QuotaStore = require('../src/lib/QuotaStore');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-codex-cards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const quotaStore = new QuotaStore(root);
  let spawns = 0;
  const source = new CodexQuota({ locator: { locate: async () => 'fake-codex' }, spawnImpl: () => {
    spawns++;
    const proc = fakeProcess();
    proc.stdin.on('data', chunk => {
      const message = JSON.parse(chunk.toString());
      if (message.id === 1) process.nextTick(() => proc.say({ id: 1, result: {} }));
      if (message.id === 2) process.nextTick(() => proc.say({ id: 2, result: {
        rateLimits: { primary: { windowDurationMins: 300, usedPercent: 10, resetsAt: 1796083200 } },
        rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'fake-runtime-card', status: 'available', expiresAt: null }] },
      } }));
    });
    return proc;
  } });
  for (const provider of ['openai-codex', 'openai']) {
    const { rt, procs } = makeRuntime({ runner: 'pi', pi: {
      provider, model: 'fixture-model', sessionDir: '/tmp/pi-sessions', extensions: [], args: [],
    } }, { codexQuota: source, quotaStore });
    t.after(() => rt.destroy());
    const events = [];
    rt.on('quota', event => events.push(event));
    const work = rt.send('hello');
    procs[0].say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'fixture', isStreaming: false } });
    procs[0].say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: {} } });
    rt.runner.billing = 'subscription';
    procs[0].say({ type: 'agent_settled' });
    assert.equal((await work).text, 'hi');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.at(-1).resetCredits.availableCount, 1);
    assert.equal(events.at(-1).resetCredits.cards[0].id, 'fake-runtime-card');
  }
  assert.equal(spawns, 1, 'a second window within sixty seconds does not launch another app-server');
});

test('concurrent runtimes report a missing Codex installation only once', async t => {
  let locates = 0;
  const source = new CodexQuota({
    locator: { locate: async () => { locates++; return null; } },
  });
  const pi = {
    provider: 'openai', model: 'gpt-6-astra', sessionDir: '/tmp/pi-sessions',
    extensions: [], args: [],
  };
  const first = makeRuntime({ id: 'one', runner: 'pi', pi }, { codexQuota: source }).rt;
  const second = makeRuntime({ id: 'two', runner: 'pi', pi }, { codexQuota: source }).rt;
  t.after(() => { first.destroy(); second.destroy(); });
  first.runner.billing = 'subscription';
  second.runner.billing = 'subscription';
  const logs = [];
  first.on('log', event => logs.push({ agent: 'one', message: event.message }));
  second.on('log', event => logs.push({ agent: 'two', message: event.message }));

  await Promise.all([first._refreshQuota(), second._refreshQuota()]);
  assert.equal(locates, 1);
  assert.deepEqual(logs, [{ agent: 'one', message: 'Codex is not installed' }]);
});

const RATE_RESET = 1790186400;
const rateLimits = percent => ({ type: 'rate_limit_event',
  rate_limit_info: { unifiedWindows: { seven_day: { utilization: percent / 100, resetsAt: RATE_RESET } } } });

test('two Claude windows each file their own quota: two samples on disk, each status shows its own numbers', async t => {
  const QuotaStore = require('../src/lib/QuotaStore');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-claude-accounts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'claude-accounts', 'account-x');
  fs.mkdirSync(home, { recursive: true });
  const quotaStore = new QuotaStore(root);
  const plain = makeRuntime({}, { quotaStore });
  const named = makeRuntime({ id: 'named', claudeHome: home }, { quotaStore });
  t.after(() => { plain.rt.destroy(); named.rt.destroy(); });
  const events = [];
  plain.rt.on('quota', event => events.push({ id: 'plain', ...event }));
  named.rt.on('quota', event => events.push({ id: 'named', ...event }));
  const work = [plain.rt.send('hello'), named.rt.send('hello')];
  plain.procs[0].say(rateLimits(96));
  named.procs[0].say(rateLimits(3));
  plain.procs[0].say({ type: 'result', result: 'ok', session_id: 'plain-session' });
  named.procs[0].say({ type: 'result', result: 'ok', session_id: 'named-session' });
  await Promise.all(work);
  assert.deepEqual(events.map(event => [event.id, event.account || null, event.windows[0].usedPercent]),
    [['plain', null, 96], ['named', 'account-x', 3]]);
  const status = rt => rt.status().quota;
  assert.equal('account' in status(plain.rt), false, 'the default account reads exactly as before');
  assert.equal(status(plain.rt).windows[0].usedPercent, 96);
  assert.equal(status(named.rt).account, 'account-x');
  assert.equal(status(named.rt).windows[0].usedPercent, 3);
  const disk = JSON.parse(fs.readFileSync(path.join(root, 'quota-snapshots.json'), 'utf8'));
  assert.deepEqual(disk.samples.map(sample => sample.account || null).sort(), [null, 'account-x'].sort());
});

test('a Claude process files under the account it started with until it really restarts on the new one', async t => {
  const QuotaStore = require('../src/lib/QuotaStore');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-claude-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'claude-accounts', 'account-x');
  fs.mkdirSync(home, { recursive: true });
  const quotaStore = new QuotaStore(root);
  const { rt, procs } = makeRuntime({}, { quotaStore });
  t.after(() => rt.destroy());
  const events = [];
  rt.on('quota', event => events.push(event));
  const work = rt.send('hello');
  procs[0].say(rateLimits(96));
  assert.equal('account' in events.at(-1), false);
  rt.updateConfig({ ...rt.cfg, claudeHome: home, claudeHomeExplicit: true });
  await new Promise(resolve => setTimeout(resolve, 5));
  procs[0].say(rateLimits(100));
  assert.equal('account' in events.at(-1), false, 'the running process still belongs to the account it started with');
  assert.equal(events.at(-1).windows[0].usedPercent, 100);
  procs[0].say({ type: 'result', result: 'ok', session_id: 'claude-session' });
  await work;
  for (let i = 0; i < 50 && procs.length < 2; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(procs.length, 2, 'the window restarts on its new account once the turn is over');
  procs[1].say(rateLimits(3));
  assert.equal(events.at(-1).account, 'account-x');
  assert.equal(events.at(-1).windows[0].usedPercent, 3);
  assert.equal(rt.status().quota.account, 'account-x');
  const fresh = new QuotaStore(root);
  assert.equal(fresh.forWindow({ identity: 'claude', billing: 'subscription' }).windows[0].usedPercent, 100);
  assert.equal(fresh.forWindow({ identity: 'claude', billing: 'subscription', account: 'account-x' }).windows[0].usedPercent, 3);
});

test('the manager forwards runtime quota events without changing them', () => {
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: '/tmp/manager-quota',
  });
  const manager = new AgentManager([cfg]);
  const events = [];
  manager.on('quota', (event) => events.push(event));
  manager.runtime('tester').emit('quota', {
    agent: 'tester', provider: 'claude', windows: [],
  });
  assert.deepEqual(events, [{ agent: 'tester', provider: 'claude', windows: [] }]);
  manager.destroyAll();
});

test('the manager forwards runtime session events without changing them', () => {
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: '/tmp/manager-session',
  });
  const manager = new AgentManager([cfg]);
  const events = [];
  manager.on('session', (event) => events.push(event));
  manager.runtime('tester').emit('session', {
    agent: 'tester', sessionId: 'session-2', reason: 'switch',
  });
  assert.deepEqual(events, [{ agent: 'tester', sessionId: 'session-2', reason: 'switch' }]);
  manager.destroyAll();
});

test('the manager forwards approval lifecycle events without changing them', () => {
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: '/tmp/manager-approval',
  });
  const manager = new AgentManager([cfg]);
  const events = [];
  manager.on('approval', event => events.push(event));
  manager.on('approval:resolved', event => events.push(event));
  manager.runtime('tester').emit('approval', {
    agent: 'tester', type: 'approval', requestId: 'request-1', tool: 'Bash',
    title: 'Run command', input: '{}', source: 'builtin',
  });
  manager.runtime('tester').emit('approval:resolved', {
    agent: 'tester', requestId: 'request-1', decision: 'allow',
  });
  assert.deepEqual(events, [
    {
      agent: 'tester', type: 'approval', requestId: 'request-1', tool: 'Bash',
      title: 'Run command', input: '{}', source: 'builtin',
    },
    { agent: 'tester', requestId: 'request-1', decision: 'allow' },
  ]);
  manager.destroyAll();
});

test('a runner extension error becomes a visible flow event', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const flows = [];
  rt.on('flow', (entry) => flows.push(entry));
  rt.start();
  procs[0].say({
    type: 'extension_error', extensionPath: '/tmp/example.js', event: 'tool_call', error: 'failed',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(flows.length, 1);
  assert.equal(flows[0].kind, 'process');
  assert.equal(flows[0].text, 'extension error · /tmp/example.js during tool_call: failed');
  assert.equal(flows[0].showInConversation, true);
  rt.destroy();
});

test('stderr and process restart keep exact text and the owning turn visibility', async () => {
  const { rt, procs } = makeRuntime();
  const flows = [];
  rt.on('flow', event => flows.push(event));
  const work = rt.send('fail visibly', { source: 'dm' });
  const stderr = `Error: first line\n  at exact \"quoted\" line\n`;
  procs[0].stderr.write(stderr);
  procs[0].emit('close', 1);
  assert.equal(rt.queue[0].message, 'fail visibly');
  assert.equal(flows[0].text, `stderr · ${stderr}`);
  assert.equal(flows[0].kind, 'process');
  assert.equal(flows[1].text, 'process exited (code 1) · restarting in 2s (attempt 1)');
  assert.equal(flows[1].kind, 'process-error');
  assert.equal(flows[1].turn, true);
  assert.equal(flows[1].showInConversation, true);
  rt.wake();
  await new Promise(resolve => setImmediate(resolve));
  procs[1].say({ type: 'result', result: 'replayed reply' });
  assert.equal((await work).text, 'replayed reply');
  rt.destroy();
});

test('stderr visibility keeps 8192 Unicode characters and reports the omitted count', () => {
  const { rt, procs } = makeRuntime();
  const flows = [];
  rt.on('flow', event => flows.push(event));
  rt.start();

  const exact = '🙂'.repeat(8192);
  procs[0].stderr.write(exact);
  assert.equal(flows[0].text, `stderr · ${exact}`);

  const oversized = `${exact}🙃🙃🙃`;
  procs[0].stderr.write(oversized);
  assert.equal(
    flows[1].text,
    `stderr · ${exact}… [stderr truncated: 3 characters omitted]`,
  );
  rt.destroy();
});

test('an automatic wash exception emits its diagnostic log and a standalone visible error', async () => {
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: '/tmp/manager-wash-error',
    autoWash: { enabled: true, by: 'tokens', limit: 200_000 },
  });
  const manager = new AgentManager([cfg]);
  const runtime = {
    cfg, state: 'idle', sessions: [],
    canArchive: () => true,
    currentSessionHasContent: () => true,
    status: () => ({ context: { tokens: 200_000 } }),
    beginSessionChange: () => { throw new Error('exact wash failure'); },
  };
  manager.instances.set('tester', runtime);
  const logs = [];
  const flows = [];
  manager.on('log', event => logs.push(event));
  manager.on('flow', event => flows.push(event));

  manager._scheduleAutoWash('tester', runtime);
  await new Promise(resolve => setImmediate(resolve));

  const text = 'automatic wash failed: exact wash failure';
  assert.deepEqual(logs, [{ agent: 'tester', kind: 'log', message: text, pairedWithFlow: true }]);
  assert.equal(flows.length, 1);
  assert.equal(flows[0].agent, 'tester');
  assert.equal(flows[0].kind, 'process-error');
  assert.equal(flows[0].text, text);
  assert.equal(flows[0].turn, false);
  assert.equal(flows[0].showInConversation, true);
});

test('the manager arms only active busy Pi windows at the selected wash boundary and revokes a dropped line', async () => {
  const tokenCfg = normalizeAgent({
    id: 'token-pi', transport: 'local', runner: 'pi', workDir: '/tmp/token-pi',
    autoWash: { enabled: true, by: 'tokens', limit: 200_000 },
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi', extensions: [], args: [] },
  });
  const manager = new AgentManager([tokenCfg]);
  const armed = [];
  const lined = [];
  const runtime = {
    cfg: tokenCfg, state: 'busy', currentSessionHasContent: () => true,
    status: () => ({ context: { tokens: 200_000 }, compactions: 0 }),
    armWashStop: mode => armed.push(mode), armWashLine: tokens => lined.push(tokens),
    canArchive: () => false,
  };
  manager.instances.set(tokenCfg.id, runtime);
  manager._handoffPrewrites.set(tokenCfg.id, { reconcile() {}, start() {}, isReady: () => false });
  manager._scheduleAutoWash(tokenCfg.id, runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(armed, ['step']);
  assert.deepEqual(lined, [200_000]);

  runtime.status = () => ({ context: { tokens: 120_000, window: 1_000_000 }, compactions: 0 });
  manager._scheduleAutoWash(tokenCfg.id, runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(armed, ['step']);
  assert.deepEqual(lined, [200_000, 200_000]);

  runtime.cfg = { ...tokenCfg, autoWash: { ...tokenCfg.autoWash, enabled: false } };
  manager._scheduleAutoWash(tokenCfg.id, runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(armed, ['step']);
  assert.deepEqual(lined, [200_000, 200_000, null]);

  runtime.cfg = { ...tokenCfg, autoWash: { enabled: true, by: 'compactions', limit: 2 } };
  runtime.status = () => ({ context: { tokens: 1 }, compactions: 1 });
  manager._scheduleAutoWash(tokenCfg.id, runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(armed, ['step', 'compaction']);
  assert.deepEqual(lined, [200_000, 200_000, null, null]);
});

test('a session that already claimed auto-wash cannot arm another stop gate', async () => {
  const { rt, procs, dir } = makeRuntime({
    runner: 'pi', pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const first = rt.send('first turn');
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'session-a', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.armWashStop('step'), true);
  procs[0].say({ type: 'agent_settled' });
  await first;
  assert.equal(fs.existsSync(path.join(dir, '.mousecrew', 'wash-stop', 'tester', 'gate.json')), false);

  const token = rt.beginSessionChange();
  assert.ok(token);
  assert.deepEqual(rt.claimAutoWash(token), { ok: true });
  assert.equal(rt.endSessionChange(token), true);

  const second = rt.send('second turn');
  assert.equal(rt.armWashStop('step'), false);
  procs[0].say({ type: 'agent_settled' });
  await second;
  rt.destroy();
});

test('a locked Pi stop still starts session change before queued human input and both exits release', () => {
  for (const switched of [true, false]) {
    const { rt } = makeRuntime({
      runner: 'pi', pi: {
        provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
        extensions: [], args: [],
      },
    });
    const writes = [];
    rt.ensureLocalSession();
    rt._sessionLedger.registerCliSession('old-session', { firstMessage: 'work', hasFirstMessage: true });
    assert.equal(rt.markWashFailure({
      reason: 'prewrite_failed', detail: null, at: '2026-10-23T00:00:00.000Z',
      current: 10, limit: 20, by: 'tokens',
    }), true);
    rt.proc = {};
    rt._writeMessage = message => writes.push(message);
    rt.state = 'busy';
    rt.currentJob = { opts: {}, _chunks: [], resolve() {}, reject() {} };
    assert.equal(rt.armWashStop('step'), true);
    rt._handleSignal({ type: 'wash-stop', phase: 'stop', turnIndex: 3 });
    rt.send('ALREADY-QUEUED', { source: 'dm', caller: 'dm' }).catch(() => {});
    rt.currentJob = null;
    rt._handleSignal({ type: 'background:started', taskId: 'task-a', taskType: 'pi' });
    rt._finishTurnState();
    rt.send('ARRIVES-WHILE-WAITING', { source: 'dm', caller: 'dm' }).catch(() => {});
    assert.deepEqual(writes, []);

    rt._handleSignal({ type: 'background:finished', taskId: 'task-a', status: 'completed' });
    const token = rt.beginSessionChange();
    assert.ok(token);
    rt.send('SESSION-CHANGE-WORK', {
      source: 'background', sessionChangeToken: token,
    }).catch(() => {});
    assert.deepEqual(writes, ['SESSION-CHANGE-WORK']);
    rt.currentJob.resolve({ text: '' });
    rt.currentJob = null;
    rt.state = 'idle';
    if (switched) rt._sessionLedger.startNewSession(null);
    assert.equal(rt.endSessionChange(token, { opening: true }), true);

    if (switched) {
      assert.deepEqual(writes, ['SESSION-CHANGE-WORK']);
      rt.send('OPENING', { source: 'background', caller: 'wash' }).catch(() => {});
      assert.deepEqual(writes, ['SESSION-CHANGE-WORK', 'OPENING']);
      rt.currentJob.resolve({ text: '' });
      rt.currentJob = null;
      rt._finishTurnState();
    }
    assert.deepEqual(writes, [
      'SESSION-CHANGE-WORK', ...(switched ? ['OPENING'] : []), 'ALREADY-QUEUED',
    ]);
    assert.deepEqual(rt.queue.map(job => job.opts.source), ['dm', 'background']);
    assert.equal(writes.some(text => text.includes('Background tasks finished:')), false,
      'the wake waits behind the session change instead of cutting in');
    rt.currentJob = null;
    rt.queue = [];
    rt.proc = null;
    rt.destroy();
  }
});

test('a killed process names its signal instead of reporting a null exit code', () => {
  const { rt, procs } = makeRuntime();
  const flows = [];
  rt.on('flow', event => flows.push(event));
  rt.start();
  procs[0].emit('close', null, 'SIGKILL');
  assert.equal(flows.length, 1);
  assert.equal(flows[0].text, 'process exited (signal SIGKILL) · restarting in 2s (attempt 1)');
  assert.equal(flows[0].turn, false);
  assert.equal(flows[0].showInConversation, true);
  rt.destroy();
});

test('group turns and background turns whose reply is not hers both reach the conversation', async () => {
  for (const [source, options, visible] of [
    ['group', { source: 'group' }, true],
    ['background', { source: 'background', showReply: false }, true],
  ]) {
    const { rt, procs } = makeRuntime({
      runner: 'pi',
      pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
    });
    const flows = [], activities = [], thoughts = [], tools = [];
    rt.on('flow', event => flows.push(event));
    rt.on('activity', event => activities.push(event));
    rt.on('thinking', event => thoughts.push(event));
    rt.on('tool', event => tools.push(event));
    const work = rt.send(source, options);
    procs[0].say({
      type: 'response', command: 'get_state', success: true,
      data: { sessionId: `pi-${source}`, isStreaming: false },
    });
    procs[0].say({
      type: 'extension_error', extensionPath: '/tmp/ext.js', event: 'tool_call', error: 'hidden',
    });
    procs[0].say({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
    });
    procs[0].say({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'private process' },
    });
    procs[0].say({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 },
    });
    procs[0].say({
      type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: {},
    });
    procs[0].say({
      type: 'tool_execution_update', toolCallId: 'tool-1', toolName: 'read',
      partialResult: { content: [{ type: 'text', text: 'private output' }] },
    });
    procs[0].say({
      type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read', result: { content: [] },
    });
    procs[0].say({
      type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} },
    });
    procs[0].say({ type: 'agent_settled' });
    await work;
    assert.equal(flows.length, 1);
    assert.equal(flows[0].showInConversation, visible);
    assert.ok(activities.every(event => event.showInConversation === visible));
    assert.ok(thoughts.every(event => event.showInConversation === visible));
    assert.ok(tools.every(event => source === 'group'
      ? event.group === true : event.background === true && event.showReply === false));
    rt.destroy();
  }
});

test('direct runtime exposes waking, waiting, Pi thought/tool phases and queue turns ahead', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const activities = [], thoughts = [], tools = [], queues = [];
  rt.on('activity', event => activities.push(event));
  rt.on('thinking', event => thoughts.push(event));
  rt.on('tool', event => tools.push(event));
  rt.on('queue:update', event => queues.push(event));

  const first = rt.send('first', { source: 'dm', clientMessageId: 'first-id' });
  assert.equal(activities[0].phase, 'waking_up');
  assert.deepEqual(queues.at(-1).conversation, [{ id: 'first-id', ahead: 0 }]);
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-direct', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activities.at(-1).phase, 'waiting_model');

  const second = rt.send('second', { source: 'dm', clientMessageId: 'second-id' });
  const third = rt.send('third', { source: 'dm', clientMessageId: 'third-id' });
  assert.deepEqual(queues.slice(-2).map(event => event.conversation), [
    [{ id: 'second-id', ahead: 1 }],
    [{ id: 'second-id', ahead: 1 }, { id: 'third-id', ahead: 2 }],
  ]);
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'think' } });
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } });
  procs[0].say({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash', args: {} });
  procs[0].say({ type: 'tool_execution_update', toolCallId: 'tool-1', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'one' }] } });
  procs[0].say({ type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash', result: { content: [] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(thoughts.map(event => event.phase), ['start', 'delta', 'end']);
  assert.deepEqual(tools.map(event => event.phase), ['start', 'update', 'end']);
  assert.ok([...activities, ...thoughts].every(event => event.showInConversation === true));
  assert.ok(tools.every(event => event.group === undefined && event.background === undefined));

  procs[0].say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'one' }], usage: {} } });
  procs[0].say({ type: 'agent_settled' });
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(queues.at(-1).conversation, [{ id: 'third-id', ahead: 1 }]);
  for (const [promise, text] of [[second, 'two'], [third, 'three']]) {
    procs[0].say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }], usage: {} } });
    procs[0].say({ type: 'agent_settled' });
    await promise;
  }
  assert.deepEqual(queues.at(-1).conversation, []);
  rt.destroy();
});

test('a restarted Pi process cannot carry a partial turn into the recovered job', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });

  const ready = (proc) => proc.say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-session', isStreaming: false },
  });
  const answer = (proc, text, cost) => {
    proc.say({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: text },
    });
    proc.say({
      type: 'message_end',
      message: {
        role: 'assistant', content: [{ type: 'text', text }],
        usage: { input: 10, cost: { total: cost } },
      },
    });
  };

  try {
    const first = rt.send('A');
    ready(procs[0]);
    piAnswersAndStarts(procs[0]);
    answer(procs[0], 'A-partial', 1);
    procs[0].emit('close', 1);
    const partial = await first;
    assert.deepEqual(
      { text: partial.text, partial: partial.partial, sessionId: partial.sessionId },
      { text: 'A-partial', partial: true, sessionId: 'pi-session' },
    );
    assert.equal(partial.turn.incomplete, true);
    assert.equal(partial.turn.items.filter(item => item.type === 'text').map(item => item.text).join(''), 'A-partial');

    let secondSettled = false;
    const second = rt.send('B').then((result) => {
      secondSettled = true;
      return result;
    });
    assert.equal(procs.length, 2);
    ready(procs[1]);
    piAnswersAndStarts(procs[1]);
    answer(procs[1], 'B-only', 2);
    procs[1].say({ type: 'agent_end' });
    await Promise.resolve();
    assert.equal(secondSettled, false);

    procs[1].say({ type: 'agent_settled' });
    const result = await second;
    assert.equal(result.text, 'B-only');
    assert.equal(result.cost, 2);
  } finally {
    rt.destroy();
  }
});

test('Claude background work keeps the process alive after its foreground turn goes idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({ idleTimeoutMs: 1000 });
  const turn = rt.send('work', { source: 'dm' });
  const proc = procs[0];
  proc.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', task_type: 'local_agent' }] });
  proc.say({ type: 'result', result: 'done' });
  await turn;
  assert.equal(rt.state, 'idle');
  assert.equal(rt._idleTimer, null);
  t.mock.timers.tick(1100);
  assert.equal(rt.proc, proc);
  assert.notEqual(proc.killed, true);
  proc.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.ok(rt._idleTimer);
  rt.destroy();
  t.mock.timers.reset();
});

test('Claude canceled status stays cancelled in the ledger and finished event', () => {
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/A.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const { rt, procs } = makeRuntime();
  const events = [];
  rt.on('background-task', event => events.push(event));
  rt.start();
  procs[0].say(lines[13]);
  procs[0].say(lines[14]);
  const updated = structuredClone(lines[82]);
  updated.patch.status = 'canceled';
  procs[0].say(updated);
  const id = updated.task_id;
  assert.equal(rt.backgroundLedger.getEntry(rt.localSessionId, id).status, 'cancelled');
  const notification = structuredClone(lines[83]);
  notification.status = 'canceled';
  procs[0].say(notification);
  assert.equal(events.find(event => event.action === 'finished' && event.taskId === id).status, 'cancelled');
  assert.equal(rt.backgroundLedger.getEntry(rt.localSessionId, id).status, 'cancelled');
  rt.destroy();
});

test('active Pi background tasks defer idle shutdown, settings restart, and graceful rotation', () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi', idleTimeoutMs: 10,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-background', isStreaming: false },
  });
  rt._handleSignal({ type: 'background:started', taskId: 'task-a', taskType: 'pi' });
  assert.equal(rt._idleTimer, null);
  const oldProcess = rt.proc;
  assert.deepEqual(rt.rotate(), { queued: true });
  assert.deepEqual(rt.updateConfig(rt.cfg), { queued: true });
  assert.equal(rt.proc, oldProcess);
  assert.equal(rt._pendingConfigRestart, true);
  assert.equal(rt.status().rotateQueued, true);
  assert.equal(rt.canArchive(), false);
  rt.destroy();
});

test('idle shutdown waits the configured hour and live toggles re-arm the same idle process', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });

  const hourly = makeRuntime({ idleTimeoutMs: 60 * 60 * 1000 });
  hourly.rt.proc = hourly.procs[0] || fakeProcess();
  const hourlyProcess = hourly.rt.proc;
  hourly.rt._setState('idle');
  t.mock.timers.tick(60 * 60 * 1000 - 1000);
  assert.equal(hourlyProcess.killed, undefined);
  assert.equal(hourly.rt.state, 'idle');
  t.mock.timers.tick(1000);
  assert.equal(hourly.rt.state, 'stopped');
  t.mock.timers.tick(200);
  assert.equal(hourlyProcess.killed, true);
  hourly.rt.destroy();

  const cfg = normalizeAgent({
    id: 'live-idle-setting', transport: 'local', runner: 'claude',
    workDir: '/tmp/live-idle-setting', idleTimeoutMs: 1000,
  });
  const manager = new AgentManager([cfg]);
  const rt = manager.runtime(cfg.id);
  const proc = fakeProcess();
  rt.proc = proc;
  rt._setState('idle');
  t.mock.timers.tick(500);

  assert.deepEqual(manager.updateConfig(cfg.id, { ...cfg, idleShutdown: false }, false), { queued: false });
  assert.equal(rt.proc, proc);
  assert.equal(rt._idleTimer, null);
  t.mock.timers.tick(2000);
  assert.equal(proc.killed, undefined);

  assert.deepEqual(manager.updateConfig(cfg.id, { ...cfg, idleShutdown: true }, false), { queued: false });
  assert.equal(rt.proc, proc);
  t.mock.timers.tick(999);
  assert.equal(proc.killed, undefined);
  t.mock.timers.tick(1);
  assert.equal(rt.state, 'stopped');
  t.mock.timers.tick(200);
  assert.equal(proc.killed, true);
  manager.destroyAll();
  t.mock.timers.reset();
});

test('changing idle shutdown during a turn neither restarts nor stops that process', () => {
  const cfg = normalizeAgent({
    id: 'busy-idle-setting', transport: 'local', runner: 'claude',
    workDir: '/tmp/busy-idle-setting', idleTimeoutMs: 1000,
  });
  const manager = new AgentManager([cfg]);
  const rt = manager.runtime(cfg.id);
  const proc = fakeProcess();
  rt.proc = proc;
  rt.state = 'busy';
  rt.currentJob = { message: 'working', _chunks: [], resolve() {}, reject() {} };

  assert.deepEqual(manager.updateConfig(cfg.id, { ...cfg, idleShutdown: false }, false), { queued: false });
  assert.equal(rt.proc, proc);
  assert.equal(proc.killed, undefined);
  assert.equal(rt.currentJob.message, 'working');
  assert.equal(rt._idleTimer, null);
  manager.destroyAll();
});

test('a Claude task notification opens one visible self-wake turn and holds queued input', async () => {
  const { rt, procs } = makeRuntime();
  const initial = rt.send('initial turn', { source: 'dm', caller: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-followup' });
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: 'ready' }] } });
  procs[0].say({ type: 'result', result: 'ready', session_id: 'claude-followup' });
  await initial;
  procs[0].written.length = 0;
  const done = [];
  const events = [];
  rt.on('done', event => done.push(event));
  for (const type of ['delta', 'text:end', 'tool', 'usage']) {
    rt.on(type, event => events.push({ type, ...event }));
  }
  assert.equal(rt.markWashFailure({
    reason: 'prewrite_failed', detail: null, at: '2026-10-23T00:00:00.000Z',
    current: 10, limit: 20, by: 'tokens',
  }), true);
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', run_id: 'run-a', task_type: 'local_agent' }] });
  procs[0].say({
    type: 'system', subtype: 'task_notification', session_id: 'claude-followup',
    task_id: 'task-a', run_id: 'run-a', status: 'completed', summary: 'done',
  });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });

  const queued = rt.send('human question', { source: 'dm', caller: 'dm' });
  assert.equal(userWrites(procs[0]).length, 0);
  assert.deepEqual(rt.abort(), { ok: false, reason: 'idle' });

  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-followup' });
  const turnId = rt.readTurnSnapshot().id;
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Follow-up.' } },
  });
  procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tool-a', name: 'Read', input: { path: 'a' } }] },
  });
  procs[0].say({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-a', content: 'file' }] },
  });
  procs[0].say({
    type: 'result', result: 'Follow-up.', session_id: 'claude-followup',
    origin: { kind: 'task-notification', producer: 'session-task', runId: 'run-a' },
  });

  assert.equal(done.length, 1);
  assert.equal(done[0].text, 'Follow-up.');
  assert.equal(done[0].caller, 'self-wake');
  assert.equal(done[0].background, true);
  assert.equal(done[0].showReply, true);
  assert.equal(done[0].turnId, turnId);
  assert.equal(done[0].turn.items.some(item => item.type === 'tool'), true);
  for (const event of events) assert.equal(event.turnId, turnId);
  assert.equal(userWrites(procs[0])[0].message.content, 'human question');

  procs[0].say({ type: 'result', result: 'human answer', session_id: 'claude-followup' });
  assert.equal((await queued).text, 'human answer');
  rt.destroy();
});

test('Claude completions during another turn wait for later init and preserve every follow-up', async () => {
  const { rt, procs } = makeRuntime();
  const done = [];
  rt.on('done', event => done.push(event));
  const foreground = rt.send('foreground', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', run_id: 'run-a', task_type: 'local_agent' }] });
  procs[0].say({
    type: 'system', subtype: 'task_notification', task_id: 'task-a', run_id: 'run-a',
    status: 'completed', summary: 'first',
  });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.equal(rt._backgroundTurn, null, 'the notification cannot merge into the busy turn');
  procs[0].say({ type: 'result', result: 'foreground done' });
  await foreground;
  assert.equal(done.length, 1);
  assert.equal(done[0].background, undefined);

  procs[0].say({ type: 'system', subtype: 'init' });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-b', run_id: 'run-b', task_type: 'local_agent' }] });
  procs[0].say({
    type: 'system', subtype: 'task_notification', task_id: 'task-b', run_id: 'run-b',
    status: 'completed', summary: 'second',
  });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  procs[0].say({
    type: 'result', result: 'first follow-up',
    origin: { kind: 'task-notification', producer: 'session-task', runId: 'run-a' },
  });
  assert.equal(done.length, 2);
  assert.equal(done[1].caller, 'self-wake');
  assert.equal(rt._claudeFollowupsPending.length, 1);

  procs[0].say({ type: 'system', subtype: 'init' });
  procs[0].say({
    type: 'result', result: 'second follow-up',
    origin: { kind: 'task-notification', producer: 'session-task', runId: 'run-b' },
  });
  assert.deepEqual(done.slice(1).map(event => event.text), ['first follow-up', 'second follow-up']);
  assert.ok(done.slice(1).every(event => event.caller === 'self-wake'));
  rt.destroy();
});

test('a Claude follow-up with missing origin still finishes and records one diagnostic', () => {
  const { rt, procs } = makeRuntime();
  const done = [];
  const logs = [];
  rt.on('done', event => done.push(event));
  rt.on('log', event => logs.push(event));
  rt.start();
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', run_id: 'run-a', task_type: 'local_agent' }] });
  procs[0].say({
    type: 'system', subtype: 'task_notification', task_id: 'task-a', run_id: 'run-a',
    status: 'completed', summary: 'done',
  });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  procs[0].say({ type: 'system', subtype: 'init' });
  procs[0].say({ type: 'result', result: 'kept without origin' });

  assert.equal(done.length, 1);
  assert.equal(done[0].text, 'kept without origin');
  assert.equal(done[0].caller, 'self-wake');
  assert.equal(logs.filter(event => /origin did not match/.test(event.message)).length, 1);
  rt.destroy();
});

test('Claude follow-up waiting releases queued input at 30 seconds and teardown cancels the wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  const logs = [];
  rt.on('log', event => logs.push(event));
  rt.start();
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', run_id: 'run-a', task_type: 'local_agent' }] });
  procs[0].say({
    type: 'system', subtype: 'task_notification', task_id: 'task-a', run_id: 'run-a',
    status: 'completed', summary: 'done',
  });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  const queued = rt.send('released question', { source: 'dm' });
  t.mock.timers.tick(29_999);
  assert.equal(userWrites(procs[0]).length, 0);
  t.mock.timers.tick(1);
  assert.equal(userWrites(procs[0])[0].message.content, 'released question');
  assert.equal(logs.filter(event => /did not start within 30000ms/.test(event.message)).length, 1);
  procs[0].say({ type: 'result', result: 'released answer' });
  await queued;

  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-b', run_id: 'run-b', task_type: 'local_agent' }] });
  procs[0].say({
    type: 'system', subtype: 'task_notification', task_id: 'task-b', run_id: 'run-b',
    status: 'completed', summary: 'done',
  });
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.ok(rt._claudeFollowupWaitTimer);
  rt.stop();
  assert.equal(rt._claudeFollowupWaitTimer, null);
  assert.deepEqual(rt._claudeFollowupsPending, []);
  rt.destroy();
  t.mock.timers.reset();
});

test('only a marked background completion opens a visible Pi turn and queued DM work waits', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const done = [];
  const turnEvents = [];
  rt.on('done', value => done.push({ ...value, eventCount: turnEvents.length }));
  for (const type of ['delta', 'text:end', 'thinking', 'tool', 'activity', 'flow', 'compaction']) {
    rt.on(type, value => turnEvents.push({ type, ...value }));
  }
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-proactive', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));

  wakeQueuesBackground(rt);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rt.readTurnSnapshot().items, []);
  const queued = rt.send('human question', { source: 'dm' });
  assert.equal(rt.queue.length, 1);
  procs[0].say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'First.' },
  });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'First.' }], usage: {} },
  });
  procs[0].say({
    type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
  });
  procs[0].say({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'reasoning' },
  });
  procs[0].say({
    type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 },
  });
  procs[0].say({
    type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'a.txt' },
  });
  procs[0].say({
    type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read',
    result: { content: [{ type: 'text', text: 'file' }] },
  });
  rt._handleSignal({ type: 'flow', id: 'flow-1', kind: 'progress', text: 'one step' });
  rt._handleSignal({ type: 'compaction', phase: 'start', reason: 'manual' });
  rt._handleSignal({
    type: 'compaction', phase: 'end', reason: 'manual', ok: true,
    tokensBefore: 100, tokensAfter: 50,
  });
  procs[0].say({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Second.' },
  });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Second.' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done.length, 1);
  assert.equal(done[0].text, 'First.Second.');
  assert.equal(done[0].background, true);
  assert.equal(done[0].showReply, true);
  assert.equal(typeof done[0].turnId, 'string');
  const completionEvents = turnEvents.slice(0, done[0].eventCount);
  for (const event of completionEvents) {
    assert.equal(event.turnId, done[0].turnId, `${event.type} uses the completion turn id`);
  }
  for (const type of ['delta', 'text:end', 'thinking', 'tool', 'activity', 'flow', 'compaction']) {
    assert.ok(completionEvents.some(event => event.type === type), `${type} is emitted for the visible turn`);
  }
  assert.deepEqual(done[0].turn.items.map(item => item.type), [
    'text', 'thought', 'tool', 'flow', 'text',
  ]);
  assert.equal(rt._backgroundTurn, null);
  assert.notEqual(rt.readTurnSnapshot().id, done[0].turnId);
  assert.equal(done[0].localSessionId, rt.localSessionId);
  assert.equal(rt.currentJob.message, 'human question');

  piAnswersAndStarts(procs[0]);
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'human answer' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  assert.equal((await queued).text, 'human answer');

  procs[0].say({ type: 'agent_start' });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'late result' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done.length, 2);
  rt.destroy();
});

test('a proactive Pi turn reuses approval, abort, timers, and queue recovery', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const approvals = [];
  const resolved = [];
  rt.on('approval', value => approvals.push(value));
  rt.on('approval:resolved', value => resolved.push(value));
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-proactive-approval', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));

  wakeQueuesBackground(rt);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(rt.turnWatchdogs.idle.timer);
  assert.ok(rt.turnWatchdogs.hard.timer);

  procs[0].say({
    type: 'extension_ui_request', id: 'proactive-approval', method: 'select',
    title: JSON.stringify({
      type: 'mousecrew_approval', source: 'builtin', tool: 'bash',
      title: 'Run shell command', input: '{"command":"true"}',
    }),
    options: ['Allow once', 'Allow for session', 'Deny'],
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.state, 'waiting_approval');
  assert.equal(rt.pendingApprovals.size, 1);
  assert.equal(approvals.length, 1);
  assert.equal(rt.turnWatchdogs.idle.timer, null);
  assert.equal(rt.turnWatchdogs.hard.timer, null);

  assert.deepEqual(rt.answerApproval('proactive-approval', 'allow'), {
    ok: true, requestId: 'proactive-approval', decision: 'allow',
  });
  assert.equal(rt.state, 'busy');
  assert.ok(rt.turnWatchdogs.idle.timer);
  assert.ok(rt.turnWatchdogs.hard.timer);

  const queued = rt.send('after abort', { source: 'dm' });
  assert.deepEqual(rt.abort(), { ok: true });
  assert.equal(JSON.parse(procs[0].written.at(-1)).type, 'abort');
  procs[0].say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.currentJob.message, 'after abort');
  assert.equal(rt._backgroundTurn, null);
  assert.deepEqual(resolved, [{
    agent: 'tester', requestId: 'proactive-approval', decision: 'allow',
  }]);

  piAnswersAndStarts(procs[0]);
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'recovered' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  assert.equal((await queued).text, 'recovered');
  rt.destroy();
});

test('a silent proactive Pi turn times out and the restarted process drains queued work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({
    runner: 'pi', turnIdleMs: 1000, turnHardMs: 2000,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-silent-wake', isStreaming: false },
  });
  wakeQueuesBackground(rt);
  const queued = rt.send('after timeout', { source: 'dm' });

  t.mock.timers.tick(1000);
  assert.equal(procs[0].killed, true);
  assert.equal(rt._backgroundTurn, null);
  assert.equal(rt.state, 'error');

  t.mock.timers.tick(2000);
  assert.equal(procs.length, 2);
  procs[1].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-after-timeout', isStreaming: false },
  });
  assert.equal(rt.currentJob.message, 'after timeout');
  piAnswersAndStarts(procs[1]);
  procs[1].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'recovered' }], usage: {} },
  });
  procs[1].say({ type: 'agent_settled' });
  assert.equal((await queued).text, 'recovered');
  rt.destroy();
  t.mock.timers.reset();
});

test('Pi compaction suspends only the idle deadline and process exit clears the hold', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const options = {
    runner: 'pi', turnIdleMs: 1000, turnHardMs: 5000,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  };
  const { rt, procs } = makeRuntime(options);
  const events = [];
  const contexts = [];
  rt.on('compaction', event => events.push(event));
  rt.on('context', event => contexts.push(event));
  const work = rt.send('compact me', { source: 'background', showReply: false });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-compaction', isStreaming: false },
  });
  procs[0].say({ type: 'compaction_start', reason: 'threshold' });
  const { turnId: compactionTurnId, ...compactionStart } = events[0];
  assert.deepEqual(compactionStart, {
    agent: 'tester', phase: 'start', reason: 'threshold', background: true, showReply: false,
  });
  assert.equal(typeof compactionTurnId, 'string');
  assert.equal(rt.turnWatchdogs.idle.timer, null);
  assert.ok(rt.turnWatchdogs.hard.timer);

  t.mock.timers.tick(1500);
  assert.equal(procs[0].killed, undefined);
  procs[0].say({
    type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
    result: { tokensBefore: 250_000, estimatedTokensAfter: 42_000 },
  });
  assert.deepEqual(JSON.parse(procs[0].written.at(-1)), { type: 'get_session_stats' });
  procs[0].say({
    type: 'response', command: 'get_session_stats', success: true,
    data: { contextUsage: { tokens: null, contextWindow: 262_144 }, sessionFile: null },
  });
  assert.deepEqual(contexts, [{
    agent: 'tester', tokens: null, window: null, sessionBytes: null,
  }, {
    agent: 'tester', tokens: null, window: 262_144, sessionBytes: null,
  }]);
  t.mock.timers.tick(999);
  assert.equal(procs[0].killed, undefined);
  t.mock.timers.tick(1);
  assert.equal(procs[0].killed, true);
  await assert.rejects(work, /no output/);
  rt.destroy();

  const exited = makeRuntime(options);
  const interrupted = exited.rt.send('compact then exit');
  exited.procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-exit', isStreaming: false },
  });
  exited.procs[0].say({ type: 'compaction_start', reason: 'manual' });
  assert.equal(exited.rt._compacting, true);
  exited.procs[0].emit('close', 7);
  assert.equal(exited.rt._compacting, false);
  assert.equal(exited.rt.queue[0].message, 'compact then exit');
  exited.rt.wake();
  exited.procs[1].say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-exit', isStreaming: false } });
  piAnswersAndStarts(exited.procs[1]);
  exited.procs[1].say({ type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'recovered after compaction' }], usage: {} } });
  exited.procs[1].say({ type: 'agent_settled' });
  assert.equal((await interrupted).text, 'recovered after compaction');
  exited.rt.destroy();
  t.mock.timers.reset();
});

test('a completion arriving during a running Pi turn queues its wake behind that turn', () => {
  const { rt } = makeRuntime({
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  const turn = { opts: {}, _chunks: [], resolve() {}, reject() {} };
  rt.currentJob = turn;
  rt.state = 'busy';
  wakeQueuesBackground(rt);
  assert.equal(rt.currentJob, turn, 'the running turn is not cut into');
  assert.equal(rt._backgroundWakePending, true, 'the wake waits in the queue');
  assert.equal(rt.queue.length, 1);
  rt.currentJob = null;
  rt.state = 'idle';
  rt.destroy();
});

test('tool approvals expose public status and write allow and deny responses', async () => {
  const { rt, procs } = makeRuntime();
  const approvals = [];
  const resolved = [];
  rt.on('approval', event => approvals.push(event));
  rt.on('approval:resolved', event => resolved.push(event));
  const work = rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));

  requestClaudeApproval(procs[0], 'approval-1');
  assert.equal(rt.state, 'waiting_approval');
  assert.deepEqual(approvals, [{
    agent: 'tester', type: 'approval', requestId: 'approval-1', tool: 'Bash',
    title: 'Run shell command', input: '{"command":"touch proof"}', source: 'builtin',
  }]);
  assert.deepEqual(rt.status().approvals, [{
    type: 'approval', requestId: 'approval-1', tool: 'Bash',
    title: 'Run shell command', input: '{"command":"touch proof"}', source: 'builtin',
  }]);
  assert.equal(Object.hasOwn(rt.status().approvals[0], 'protocol'), false);
  assert.deepEqual(rt.answerApproval('approval-1', 'allow'), {
    ok: true, requestId: 'approval-1', decision: 'allow',
  });
  assert.equal(rt.state, 'busy');
  assert.deepEqual(JSON.parse(procs[0].written.at(-1)), {
    type: 'control_response',
    response: {
      subtype: 'success', request_id: 'approval-1',
      response: { behavior: 'allow', updatedInput: { command: 'touch proof' } },
    },
  });

  requestClaudeApproval(procs[0], 'approval-2', {
    tool: 'docs.search', input: { query: 'private' }, server: 'docs',
  });
  assert.deepEqual(rt.answerApproval('approval-2', 'deny'), {
    ok: true, requestId: 'approval-2', decision: 'deny',
  });
  assert.equal(JSON.parse(procs[0].written.at(-1)).response.response.behavior, 'deny');
  assert.deepEqual(resolved, [
    { agent: 'tester', requestId: 'approval-1', decision: 'allow' },
    { agent: 'tester', requestId: 'approval-2', decision: 'deny' },
  ]);

  procs[0].say({ type: 'result', result: 'finished', session_id: 'approval-session' });
  assert.equal((await work).text, 'finished');
  rt.destroy();
});

function controlAnswers(proc) {
  return proc.written.map(line => JSON.parse(line)).filter(message => message.type === 'control_response')
    .map(message => [message.response.request_id, message.response.response.behavior]);
}

test('switching an asking window to never releases its waiting cards and answers the rest of the round', async () => {
  const { rt, procs } = makeRuntime({ permissions: 'ask' });
  const approvals = [];
  const resolved = [];
  rt.on('approval', event => approvals.push(event));
  rt.on('approval:resolved', event => resolved.push(event));
  const work = rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));

  requestClaudeApproval(procs[0], 'waiting-1');
  requestClaudeApproval(procs[0], 'waiting-2', { input: { command: 'touch second' } });
  assert.equal(rt.state, 'waiting_approval');
  assert.equal(approvals.length, 2);

  rt.updateConfig({ ...rt.cfg, permissions: 'never' });
  assert.equal(rt.pendingApprovals.size, 0);
  assert.equal(rt.state, 'busy');
  assert.deepEqual(resolved, [
    { agent: 'tester', requestId: 'waiting-1', decision: 'allow' },
    { agent: 'tester', requestId: 'waiting-2', decision: 'allow' },
  ]);
  assert.deepEqual(controlAnswers(procs[0]), [['waiting-1', 'allow'], ['waiting-2', 'allow']]);

  requestClaudeApproval(procs[0], 'later-1', { input: { command: 'touch later' } });
  assert.equal(approvals.length, 2, 'the asking process left over from before the switch raises no new card');
  assert.equal(rt.state, 'busy');
  assert.deepEqual(controlAnswers(procs[0]).at(-1), ['later-1', 'allow']);

  procs[0].say({ type: 'result', result: 'finished', session_id: 'switched-session' });
  assert.equal((await work).text, 'finished');
  rt.destroy();
});

test('a window that started without asking still shows the cards that arrive, and an asking window that stays asking keeps asking', async () => {
  const never = makeRuntime({ permissions: 'never' });
  const neverCards = [];
  never.rt.on('approval', event => neverCards.push(event));
  const neverWork = never.rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));
  requestClaudeApproval(never.procs[0], 'never-1');
  assert.deepEqual(neverCards.map(card => card.requestId), ['never-1']);
  assert.equal(never.rt.state, 'waiting_approval');
  assert.deepEqual(controlAnswers(never.procs[0]), []);
  never.rt.answerApproval('never-1', 'deny');
  never.procs[0].say({ type: 'result', result: 'never done', session_id: 'never-session' });
  await neverWork;
  never.rt.destroy();

  const ask = makeRuntime({ permissions: 'ask' });
  const askCards = [];
  ask.rt.on('approval', event => askCards.push(event));
  const askWork = ask.rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));
  requestClaudeApproval(ask.procs[0], 'ask-1');
  ask.rt.updateConfig({ ...ask.rt.cfg, effort: 'high' });
  assert.equal(ask.rt.pendingApprovals.size, 1, 'a config change that keeps asking leaves the card waiting');
  assert.equal(ask.rt.state, 'waiting_approval');
  requestClaudeApproval(ask.procs[0], 'ask-2', { input: { command: 'touch second' } });
  assert.deepEqual(askCards.map(card => card.requestId), ['ask-1', 'ask-2']);
  assert.deepEqual(controlAnswers(ask.procs[0]), []);
  ask.rt.answerApproval('ask-1', 'allow');
  ask.rt.answerApproval('ask-2', 'allow');
  ask.procs[0].say({ type: 'result', result: 'ask done', session_id: 'ask-session' });
  await askWork;
  ask.rt.destroy();
});

test('switching to never while the asking process is leaving keeps the unanswerable cards for its exit to cancel', async () => {
  const { rt, procs } = makeRuntime({ permissions: 'ask' });
  const resolved = [];
  rt.on('approval:resolved', event => resolved.push(event));
  const work = rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));
  requestClaudeApproval(procs[0], 'leaving-1');
  requestClaudeApproval(procs[0], 'leaving-2', { input: { command: 'touch second' } });
  assert.equal(rt.pendingApprovals.size, 2);
  // Node destroys a child's stdin on exit before 'close' arrives, so the process is still current.
  procs[0].stdin.writable = false;

  let result;
  assert.doesNotThrow(() => { result = rt.updateConfig({ ...rt.cfg, permissions: 'never' }); });
  assert.deepEqual(result, { queued: true });
  assert.equal(rt._pendingConfigRestart, true);
  assert.deepEqual([...rt.pendingApprovals.keys()], ['leaving-1', 'leaving-2']);
  assert.deepEqual(resolved, [], 'an answer that was never written is not reported as allowed');
  assert.deepEqual(controlAnswers(procs[0]), []);

  procs[0].emit('close', 1);
  assert.deepEqual(resolved, [
    { agent: 'tester', requestId: 'leaving-1', decision: 'cancelled' },
    { agent: 'tester', requestId: 'leaving-2', decision: 'cancelled' },
  ]);
  assert.equal(rt.pendingApprovals.size, 0);
  rt.destroy();
  work.catch(() => {});
});

test('a card that reaches a leaving process after the switch to never falls back to a card, and the exit cancels it', async () => {
  const { rt, procs } = makeRuntime({ permissions: 'ask' });
  const approvals = [];
  const resolved = [];
  rt.on('approval', event => approvals.push(event));
  rt.on('approval:resolved', event => resolved.push(event));
  const work = rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));
  rt.updateConfig({ ...rt.cfg, permissions: 'never' });
  procs[0].stdin.writable = false;

  assert.doesNotThrow(() => requestClaudeApproval(procs[0], 'late-1'));
  assert.deepEqual([...rt.pendingApprovals.keys()], ['late-1']);
  assert.deepEqual(approvals.map(card => card.requestId), ['late-1']);
  assert.deepEqual(resolved, [], 'an allow that was never written is not reported');
  assert.deepEqual(controlAnswers(procs[0]), []);
  assert.equal(rt.state, 'waiting_approval');

  procs[0].emit('close', 1);
  assert.deepEqual(resolved, [{ agent: 'tester', requestId: 'late-1', decision: 'cancelled' }]);
  assert.equal(rt.pendingApprovals.size, 0);
  rt.destroy();
  work.catch(() => {});
});

test('a live process that cannot take an automatic allow gets a card the person can still deny', async () => {
  const { rt, procs } = makeRuntime({ permissions: 'ask' });
  const respond = rt.runner.respondApproval.bind(rt.runner);
  // Like a permission request that offers no allow option: only the allow reply cannot be built.
  rt.runner.respondApproval = (proc, approval, decision) => {
    if (decision === 'allow') throw new Error('permission has no allow_once option');
    return respond(proc, approval, decision);
  };
  const approvals = [];
  rt.on('approval', event => approvals.push(event));
  const work = rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));
  rt.updateConfig({ ...rt.cfg, permissions: 'never' });

  assert.doesNotThrow(() => requestClaudeApproval(procs[0], 'live-1'));
  assert.deepEqual(approvals.map(card => card.requestId), ['live-1']);
  assert.equal(rt.state, 'waiting_approval');
  assert.deepEqual(controlAnswers(procs[0]), []);

  assert.deepEqual(rt.answerApproval('live-1', 'deny'), { ok: true, requestId: 'live-1', decision: 'deny' });
  assert.equal(rt.pendingApprovals.size, 0);
  assert.deepEqual(controlAnswers(procs[0]), [['live-1', 'deny']]);
  assert.equal(rt.state, 'busy');

  procs[0].say({ type: 'result', result: 'denied and done', session_id: 'live-session' });
  assert.equal((await work).text, 'denied and done');
  rt.destroy();
});

test('allow_session auto-allows the same tool until a new session starts', async () => {
  const { rt, procs } = makeRuntime();
  const approvals = [];
  rt.on('approval', event => approvals.push(event));
  const first = rt.send('same tool twice');
  await new Promise(resolve => setImmediate(resolve));

  requestClaudeApproval(procs[0], 'session-1');
  assert.deepEqual(rt.answerApproval('session-1', 'allow_session'), {
    ok: true, requestId: 'session-1', decision: 'allow_session',
  });
  requestClaudeApproval(procs[0], 'session-2', { input: { command: 'touch second' } });
  assert.equal(approvals.length, 1);
  const automatic = JSON.parse(procs[0].written.at(-1));
  assert.equal(automatic.response.request_id, 'session-2');
  assert.equal(automatic.response.response.behavior, 'allow');
  procs[0].say({ type: 'result', result: 'first done', session_id: 'session-old' });
  await first;

  rt.newSession();
  assert.equal(rt.sessionApprovals.size, 0);
  rt.start();
  const second = rt.send('same tool in a new session');
  requestClaudeApproval(procs[1], 'session-3');
  assert.equal(approvals.length, 2);
  assert.equal(approvals[1].requestId, 'session-3');
  rt.answerApproval('session-3', 'allow');
  procs[1].say({ type: 'result', result: 'second done', session_id: 'session-new' });
  await second;
  rt.destroy();
});

test('session approval for background input is scoped to one task id', () => {
  const { rt } = makeRuntime();
  const writes = [];
  const approvals = [];
  rt.proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  rt.currentJob = { _chunks: [], resolve() {}, reject() {} };
  rt.state = 'busy';
  rt.on('approval', value => approvals.push(value));
  const signal = (requestId, server) => ({
    type: 'approval', requestId, tool: 'background_input', title: 'Background input',
    input: '{}', source: 'mcp', server,
    protocol: { method: 'select', options: ['Allow once', 'Allow for session', 'Deny'] },
  });
  rt._handleSignal(signal('one', 'task-a'));
  rt.answerApproval('one', 'allow_session');
  rt._handleSignal(signal('two', 'task-a'));
  rt._handleSignal(signal('three', 'task-b'));
  assert.equal(approvals.length, 2);
  assert.equal(approvals[1].server, 'task-b');
  assert.equal(writes.length, 2);
  assert.equal(writes[1].response.request_id, 'two');
  rt.destroy();
});

test('completed Claude tool steps keep a turn alive beyond twice the hard interval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({ turnIdleMs: 10_000, turnHardMs: 1000 });
  const work = rt.send('finish several steps');
  work.catch(() => {});

  for (let step = 1; step <= 3; step++) {
    t.mock.timers.tick(700);
    procs[0].say({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: `tool-${step}`, name: 'read', input: {} }] },
    });
    procs[0].say({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: `tool-${step}`, content: 'done' }] },
    });
  }

  assert.equal(procs[0].killed, undefined);
  procs[0].say({ type: 'result', result: 'finished' });
  assert.equal((await work).text, 'finished');
  rt.destroy();
  t.mock.timers.reset();
});

test('Claude subagent progress without terminal completion hits the hard interval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({ turnIdleMs: 10_000, turnHardMs: 1000 });
  const work = rt.send('wait for delegated work');
  work.catch(() => {});

  for (let update = 1; update <= 3; update++) {
    t.mock.timers.tick(300);
    procs[0].say({
      type: 'system', subtype: 'task_progress', task_id: 'task-1',
      description: `Processing ${update}`, last_tool_name: null,
      usage: { total_tokens: 0, tool_uses: 0, duration_ms: update * 300 },
    });
  }
  t.mock.timers.tick(100);

  assert.equal(procs[0].killed, true);
  await assert.rejects(work, /no step finished/);
  rt.destroy();
  t.mock.timers.reset();
});

test('completed Claude subagent tasks keep a turn alive beyond twice the hard interval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({ turnIdleMs: 10_000, turnHardMs: 1000 });
  const work = rt.send('delegate several tasks');

  for (let task = 1; task <= 3; task++) {
    t.mock.timers.tick(700);
    procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: `task-${task}`, task_type: 'local_agent' }] });
    procs[0].say({
      type: 'system', subtype: 'task_notification', task_id: `task-${task}`,
      status: 'completed', summary: 'Done',
      usage: { total_tokens: task * 100, tool_uses: task, duration_ms: task * 700 },
    });
    procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  }

  assert.equal(procs[0].killed, undefined);
  procs[0].say({ type: 'result', result: 'finished' });
  assert.equal((await work).text, 'finished');
  rt.destroy();
  t.mock.timers.reset();
});

test('completed Pi tool steps keep a proactive turn alive beyond twice the hard interval', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({
    runner: 'pi', turnIdleMs: 10_000, turnHardMs: 1000,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-step-progress', isStreaming: false },
  });
  wakeQueuesBackground(rt);

  for (let step = 1; step <= 3; step++) {
    t.mock.timers.tick(700);
    procs[0].say({
      type: 'tool_execution_end', toolCallId: `tool-${step}`, toolName: 'read',
      result: { content: [{ type: 'text', text: 'done' }] }, isError: false,
    });
  }

  assert.equal(procs[0].killed, undefined);
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'finished' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  assert.equal(rt.state, 'idle');
  rt.destroy();
  t.mock.timers.reset();
});

test('delta-only proactive work hits the hard interval and queued work resumes after restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  const { rt, procs } = makeRuntime({
    runner: 'pi', turnIdleMs: 10_000, turnHardMs: 1000,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  });
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-delta-timeout', isStreaming: false },
  });
  wakeQueuesBackground(rt);
  const queued = rt.send('after timeout', { source: 'dm' });

  for (let part = 0; part < 3; part++) {
    t.mock.timers.tick(300);
    procs[0].say({
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '.' },
    });
  }
  t.mock.timers.tick(100);
  assert.equal(procs[0].killed, true);
  assert.equal(rt._backgroundTurn, null);
  assert.equal(rt.state, 'error');
  assert.ok(warnings.some(message => message.includes('no step finished for 0min')));
  assert.ok(warnings.every(message => !message.includes('wall clock')));

  t.mock.timers.tick(2000);
  assert.equal(procs.length, 2);
  procs[1].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-after-delta-timeout', isStreaming: false },
  });
  assert.equal(rt.currentJob.message, 'after timeout');
  piAnswersAndStarts(procs[1]);
  procs[1].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'recovered' }], usage: {} },
  });
  procs[1].say({ type: 'agent_settled' });
  assert.equal((await queued).text, 'recovered');
  rt.destroy();
  t.mock.timers.reset();
});

test('approval resumes the remaining hard interval until a completed step resets it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({ turnIdleMs: 5000, turnHardMs: 2000 });
  const work = rt.send('wait for approval');
  t.mock.timers.tick(400);
  requestClaudeApproval(procs[0], 'timer-approval');

  assert.equal(rt.state, 'waiting_approval');
  assert.equal(rt.turnWatchdogs.idle.timer, null);
  assert.equal(rt.turnWatchdogs.hard.timer, null);
  assert.equal(rt.turnWatchdogs.idle.remaining, 4600);
  assert.equal(rt.turnWatchdogs.hard.remaining, 1600);
  t.mock.timers.tick(10_000);
  assert.equal(procs[0].killed, undefined);

  rt.answerApproval('timer-approval', 'allow');
  assert.equal(rt.turnWatchdogs.idle.deadline, Date.now() + 4600);
  assert.equal(rt.turnWatchdogs.hard.deadline, Date.now() + 1600);
  t.mock.timers.tick(1500);
  assert.equal(procs[0].killed, undefined);
  procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'approved-tool', name: 'read', input: {} }] },
  });
  procs[0].say({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'approved-tool', content: 'done' }] },
  });
  assert.equal(rt.turnWatchdogs.hard.deadline, Date.now() + 2000);
  t.mock.timers.tick(1999);
  assert.equal(procs[0].killed, undefined);
  t.mock.timers.tick(1);
  assert.equal(procs[0].killed, true);
  await assert.rejects(work, /no step finished/);
  rt.destroy();
  t.mock.timers.reset();
});

test('abort, process exit, and forced session change cancel pending approvals', async () => {
  const firstRuntime = makeRuntime();
  const firstResolved = [];
  firstRuntime.rt.on('approval:resolved', event => firstResolved.push(event));
  const first = firstRuntime.rt.send('abort approval');
  requestClaudeApproval(firstRuntime.procs[0], 'abort-approval');
  assert.deepEqual(firstRuntime.rt.abort(), { ok: true });
  assert.equal(firstRuntime.rt.state, 'busy');
  assert.deepEqual(firstResolved, [{
    agent: 'tester', requestId: 'abort-approval', decision: 'cancelled',
  }]);
  assert.equal(JSON.parse(firstRuntime.procs[0].written.at(-2)).response.response.behavior, 'deny');
  assert.equal(JSON.parse(firstRuntime.procs[0].written.at(-1)).request.subtype, 'interrupt');
  firstRuntime.procs[0].say({ type: 'result', result: 'aborted' });
  await first;
  firstRuntime.rt.destroy();

  const exitedRuntime = makeRuntime();
  const exitedResolved = [];
  exitedRuntime.rt.on('approval:resolved', event => exitedResolved.push(event));
  const exited = exitedRuntime.rt.send('exit approval');
  requestClaudeApproval(exitedRuntime.procs[0], 'exit-approval');
  exitedRuntime.procs[0].emit('close', 1);
  await assert.rejects(exited, /process exited/);
  assert.deepEqual(exitedResolved, [{
    agent: 'tester', requestId: 'exit-approval', decision: 'cancelled',
  }]);
  assert.notEqual(exitedRuntime.rt.state, 'waiting_approval');
  exitedRuntime.rt.destroy();

  const changedRuntime = makeRuntime();
  const changedResolved = [];
  changedRuntime.rt.on('approval:resolved', event => changedResolved.push(event));
  const changed = changedRuntime.rt.send('change session during approval');
  requestClaudeApproval(changedRuntime.procs[0], 'session-change-approval');
  changedRuntime.rt.newSession();
  await assert.rejects(changed, /rotate to a fresh session/);
  assert.deepEqual(changedResolved, [{
    agent: 'tester', requestId: 'session-change-approval', decision: 'cancelled',
  }]);
  assert.equal(changedRuntime.rt.pendingApprovals.size, 0);
  assert.notEqual(changedRuntime.rt.state, 'waiting_approval');
  changedRuntime.rt.destroy();
});

test('an idle settings change restarts only an existing process and resumes its session', async () => {
  const unspawned = makeRuntime();
  assert.deepEqual(unspawned.rt.updateConfig({ ...unspawned.rt.cfg, permissions: 'never', model: 'new-model[1m]', effort: 'max' }), { queued: false });
  assert.equal(unspawned.procs.length, 0);
  unspawned.rt.destroy();

  const { rt, procs, spawns } = makeRuntime();
  const work = rt.send('establish session');
  procs[0].say({ type: 'result', result: 'ready', session_id: 'settings-session' });
  await work;
  assert.deepEqual(rt.updateConfig({ ...rt.cfg, permissions: 'never', model: 'new-model[1m]', effort: 'max' }), { queued: false });
  assert.equal(procs.length, 2);
  assert.ok(spawns[1].args.includes('--dangerously-skip-permissions'));
  assert.equal(spawns[1].args[spawns[1].args.indexOf('--model') + 1], 'new-model[1m]');
  assert.equal(spawns[1].args[spawns[1].args.indexOf('--effort') + 1], 'max');
  assert.deepEqual(spawns[1].args.slice(-2), ['--resume', 'settings-session']);
  rt.destroy();
});

test('a busy settings change restarts after the current turn and before queued work', async () => {
  const { rt, procs, spawns } = makeRuntime();
  const first = rt.send('first');
  const second = rt.send('second');
  assert.deepEqual(rt.updateConfig({ ...rt.cfg, permissions: 'never', model: 'new-model[1m]', effort: 'max' }), { queued: true });
  assert.equal(procs.length, 1);

  procs[0].say({ type: 'result', result: 'first done', session_id: 'busy-settings-session' });
  await first;
  assert.equal(procs.length, 2);
  assert.equal(userWrites(procs[0]).length, 1, 'queued work never reaches the old process');
  assert.equal(userWrites(procs[1])[0].message.content, 'second');
  assert.ok(spawns[1].args.includes('--dangerously-skip-permissions'));
  assert.equal(spawns[1].args[spawns[1].args.indexOf('--model') + 1], 'new-model[1m]');
  assert.equal(spawns[1].args[spawns[1].args.indexOf('--effort') + 1], 'max');
  assert.deepEqual(spawns[1].args.slice(-2), ['--resume', 'busy-settings-session']);
  procs[1].say({ type: 'result', result: 'second done', session_id: 'busy-settings-session' });
  assert.equal((await second).text, 'second done');
  rt.destroy();
});

test('tool signals pass through runtime and abort leaves queued work intact', async () => {
  const { rt, procs } = makeRuntime();
  const tools = [];
  rt.on('tool', (event) => tools.push(event));

  const first = rt.send('first');
  const second = rt.send('second');
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } },
  });
  procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'read', input: { path: 'a.txt' } }] },
  });
  procs[0].say({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'contents', is_error: false }] },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const toolTurnIds = tools.map(event => event.turnId);
  assert.deepEqual(tools.map(({ turnId: _turnId, ...event }) => event), [
    {
      agent: 'tester', phase: 'start', id: 'tool-1', name: 'read', input: '{"path":"a.txt"}',
      display: { action: 'read', file: 'a.txt' },
    },
    { agent: 'tester', phase: 'end', id: 'tool-1', name: 'read', output: 'contents', isError: false },
  ]);
  assert.equal(new Set(toolTurnIds).size, 1);
  assert.equal(typeof toolTurnIds[0], 'string');

  assert.deepEqual(rt.abort(), { ok: true });
  const interrupt = procs[0].written.map(line => JSON.parse(line))
    .find(message => message.request?.subtype === 'interrupt');
  assert.equal(interrupt.type, 'control_request');
  assert.deepEqual(interrupt.request, { subtype: 'interrupt' });

  procs[0].say({ type: 'result', subtype: 'error_during_execution' });
  const firstResult = await first;
  assert.equal(firstResult.text, 'partial');
  assert.deepEqual(firstResult.turn.items.map(item => item.type), ['text', 'tool']);
  assert.deepEqual(
    { ...firstResult.turn.items[1], durationMs: 0, startedAt: '<time>' },
    {
      type: 'tool', id: 'tool-1', name: 'read', status: 'done', startedAt: '<time>',
      input: '{"path":"a.txt"}', display: { action: 'read', file: 'a.txt' },
      output: 'contents', durationMs: 0,
    },
  );
  assert.ok(Number.isFinite(firstResult.turn.items[1].durationMs));
  assert.equal(userWrites(procs[0])[1].message.content, 'second');
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'next answer' } },
  });
  procs[0].say({ type: 'result' });
  assert.equal((await second).text, 'next answer');
  assert.equal(rt.state, 'idle');
  assert.deepEqual(rt.abort(), { ok: false, reason: 'idle' });
  rt.destroy();
});

test('prototype tool names never add display and the current turn stays cloneable', async (t) => {
  const { rt, procs } = makeRuntime();
  t.after(() => rt.destroy());
  const work = rt.send('try unknown tools');
  procs[0].say({
    type: 'assistant',
    message: {
      content: ['constructor', 'toString', '__proto__'].map((name, index) => ({
        type: 'tool_use', id: `unknown-${index}`, name, input: {},
      })),
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const snapshot = rt.readTurnSnapshot();
  assert.deepEqual(snapshot.items.map(item => ({
    name: item.name, hasDisplay: Object.hasOwn(item, 'display'),
  })), [
    { name: 'constructor', hasDisplay: false },
    { name: 'toString', hasDisplay: false },
    { name: '__proto__', hasDisplay: false },
  ]);
  procs[0].say({ type: 'result', result: 'done' });
  const result = await work;
  assert.equal(result.turn.items.every(item => !Object.hasOwn(item, 'display')), true);
});

test('a background message waits in the normal queue and marks only its own events', async () => {
  const { rt, procs } = makeRuntime();
  const first = rt.send('human turn');
  const background = rt.send('private instruction', {
    source: 'background', showReply: false,
  });
  assert.equal(userWrites(procs[0]).length, 1);
  assert.equal(rt.state, 'busy');

  procs[0].say({ type: 'result', result: 'human answer', session_id: 'shared-session' });
  assert.equal((await first).text, 'human answer');
  assert.equal(userWrites(procs[0]).length, 2);
  assert.equal(userWrites(procs[0])[1].message.content, 'private instruction');

  const deltas = [];
  const tools = [];
  const done = [];
  rt.on('delta', event => deltas.push(event));
  rt.on('tool', event => tools.push(event));
  rt.on('done', event => done.push(event));
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'secret answer' } },
  });
  procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'background-tool', name: 'read', input: { path: 'note' } }] },
  });
  procs[0].say({ type: 'result', result: 'secret answer', session_id: 'shared-session' });

  const result = await background;
  assert.equal(result.text, 'secret answer');
  assert.equal(result.localSessionId, rt.localSessionId);
  const backgroundTurnId = deltas[0].turnId;
  assert.deepEqual(deltas.map(({ turnId: _turnId, ...event }) => event), [{
    agent: 'tester', text: 'secret answer', background: true, showReply: false,
  }]);
  assert.deepEqual(tools.map(({ turnId: _turnId, ...event }) => event), [{
    agent: 'tester', phase: 'start', id: 'background-tool', name: 'read',
    input: '{"path":"note"}', display: { action: 'read', file: 'note' },
    background: true, showReply: false,
  }]);
  assert.equal(tools[0].turnId, backgroundTurnId);
  assert.equal(typeof backgroundTurnId, 'string');
  assert.equal(done.length, 1);
  assert.equal(done[0].text, 'secret answer');
  assert.equal(done[0].background, true);
  assert.equal(done[0].showReply, false);
  rt.destroy();
});

test('a running exec turn reports unsupported without owning its child process', async () => {
  const { rt, procs } = makeRuntime({
    runner: 'exec', exec: { command: 'controlled-child', args: [] },
  });
  const work = rt.send('work');
  assert.equal(rt.state, 'busy');
  assert.ok(rt.currentJob);
  assert.equal(rt.proc, null);
  assert.deepEqual(rt.abort(), { ok: false, reason: 'unsupported' });
  procs[0].stdout.write('done');
  procs[0].emit('close', 0);
  assert.equal((await work).text, 'done');
  rt.destroy();
});

for (const busy of [false, true]) test(`Pi model settings ${busy ? 'wait for the turn' : 'restart idle'} and preserve the session`, async t => {
  const { rt, procs, spawns } = makeRuntime({ runner: 'pi', pi: { provider: 'provider-a', model: 'old-model', extensions: [], args: [] }, effort: 'high' });
  t.after(() => rt.destroy());
  const first = rt.send('first');
  procs[0].say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-settings-session', isStreaming: false } });
  await new Promise(resolve => setImmediate(resolve));
  const finish = () => { procs[0].say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: {} } }); procs[0].say({ type: 'agent_settled' }); };
  if (!busy) { finish(); await first; }
  const next = { ...rt.cfg, model: 'new-model', pi: { ...rt.cfg.pi, model: 'new-model' }, effort: 'minimal' };
  assert.deepEqual(rt.updateConfig(next), { queued: busy });
  if (busy) { assert.equal(procs.length, 1); finish(); await first; }
  const second = rt.send('second');
  assert.equal(procs.length, 2);
  const args = spawns[1].args;
  assert.equal(args[args.indexOf('--model') + 1], 'new-model');
  assert.equal(args[args.indexOf('--thinking') + 1], 'minimal');
  assert.equal(args[args.indexOf('--session') + 1], 'pi-settings-session');
  procs[1].say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-settings-session', isStreaming: false } });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(procs[1].written.some(line => JSON.parse(line).message === 'second'));
  procs[1].say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'new answer' }], usage: {} } });
  procs[1].say({ type: 'agent_settled' }); assert.equal((await second).text, 'new answer');
});

// ---------- logbook: logbook-shaped events ----------

function collectEvents(rt) {
  const logs = [];
  const flows = [];
  rt.on('log', (event) => logs.push(event));
  rt.on('flow', (event) => flows.push(event));
  return { logs, flows };
}

function sayClaudeDone(proc, text = 'hi') {
  proc.say({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  proc.say({
    type: 'result', subtype: 'success', is_error: false,
    terminal_reason: 'completed', result: text,
  });
}

test('logbook: process start, turn start and a finished turn emit shaped log events', async () => {
  const { rt, procs } = makeRuntime();
  const { logs } = collectEvents(rt);
  const work = rt.send('hello', { source: 'dm' });
  await new Promise((resolve) => setImmediate(resolve));
  sayClaudeDone(procs[0]);
  await work;

  const starts = logs.filter((event) => event.kind === 'process-start');
  assert.equal(starts.length, 1);
  assert.match(starts[0].message, /new session/);
  const turnStart = logs.find((event) => event.kind === 'turn-start');
  assert.equal(turnStart.source, 'dm');
  const turnEnd = logs.find((event) => event.kind === 'turn-end');
  assert.equal(turnEnd.outcome, 'finished');
  assert.equal(turnEnd.source, 'dm');
  assert.ok(Number.isFinite(turnEnd.durationMs));
  rt.destroy();
});

test('logbook: a restarted process reports resume with the session id prefix', async () => {
  const { rt, procs } = makeRuntime();
  const { logs } = collectEvents(rt);
  rt.start();
  rt._sessionLedger.sessionId = 'sess-deadbeef-cafe';
  procs[0].emit('close', 3);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  assert.equal(procs.length, 2);
  const resume = logs.filter((event) => event.kind === 'process-start').at(-1);
  assert.match(resume.message, /resume sess-dea/);
  rt.destroy();
});

test('logbook: a failed turn and its error flow carry shaped fields', async () => {
  const { rt, procs } = makeRuntime();
  const { logs, flows } = collectEvents(rt);
  const work = rt.send('explode', { source: 'dm' });
  await new Promise((resolve) => setImmediate(resolve));
  procs[0].say({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    terminal_reason: 'unknown', errors: ['model exploded'],
  });
  await assert.rejects(work, /model exploded/);

  const turnEnd = logs.find((event) => event.kind === 'turn-end');
  assert.equal(turnEnd.outcome, 'failed');
  assert.equal(turnEnd.source, 'dm');
  assert.equal(turnEnd.message, 'model exploded');
  const errorFlow = flows.find((event) => event.kind === 'error');
  assert.equal(errorFlow.text, 'model exploded');
  rt.destroy();
});

test('logbook: an aborted turn ends as interrupted, not failed', async () => {
  const { rt, procs } = makeRuntime();
  const { logs } = collectEvents(rt);
  const work = rt.send('slow', { source: 'dm' });
  await new Promise((resolve) => setImmediate(resolve));
  procs[0].say({
    type: 'assistant', message: { content: [{ type: 'text', text: 'word0 ' }] },
  });
  assert.deepEqual(rt.abort(), { ok: true });
  procs[0].say({ type: 'system', subtype: 'init' });
  procs[0].say({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    terminal_reason: 'aborted_streaming', num_turns: 2,
    errors: ['[ede_diagnostic] aborted'],
  });
  await work;

  const turnEnd = logs.find((event) => event.kind === 'turn-end');
  assert.equal(turnEnd.outcome, 'interrupted');
  assert.equal(turnEnd.source, 'dm');
  rt.destroy();
});

test('logbook: a process dying after a tool ends as process-lost and the exit flow is error', async () => {
  const { rt, procs } = makeRuntime();
  const { logs, flows } = collectEvents(rt);
  const work = rt.send('spin', { source: 'group' });
  await new Promise((resolve) => setImmediate(resolve));
  procs[0].say({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'exit-tool', name: 'Read', input: { file_path: 'fixture' } },
  ] } });
  procs[0].emit('close', 3);
  await assert.rejects(work, /process exited \(code 3\) mid-turn/);

  const turnEnd = logs.find((event) => event.kind === 'turn-end');
  assert.equal(turnEnd.outcome, 'process-lost');
  assert.equal(turnEnd.source, 'group');
  const exitFlow = flows.find((event) => event.kind === 'process-error');
  assert.equal(exitFlow.level, 'error');
  assert.match(exitFlow.text, /code 3/);
  // a scheduled restart with an announced flow does not add a second line
  assert.equal(logs.filter((event) => event.kind === 'restart-scheduled').length, 0);
  rt.destroy();
});

test('logbook: a clean exit (code 0) flow is info, a signalled one is error', async () => {
  const { rt, procs } = makeRuntime();
  const { flows } = collectEvents(rt);
  rt.start();
  procs[0].emit('close', 0);
  const clean = flows.find((event) => event.kind === 'process-error');
  assert.equal(clean.level, 'info');
  assert.match(clean.text, /code 0/);
  rt.destroy();

  const second = makeRuntime();
  const secondFlows = [];
  second.rt.on('flow', (event) => secondFlows.push(event));
  second.rt.start();
  second.procs[0].emit('close', null, 'SIGTERM');
  const signalled = secondFlows.find((event) => event.kind === 'process-error');
  assert.equal(signalled.level, 'error');
  second.rt.destroy();
});

// The App replacing its own process for a session change is not a crash: no red
// process line, no error state, no restart backoff, and the replacement waits for
// the old process to close. A real child's close lands on a later turn of the
// event loop, never inside kill(), so these fakes close that way.
async function runtimeAfterOneTurn() {
  const made = makeRuntime();
  const states = [];
  made.rt.on('state', (event) => states.push(event.state));
  const { flows } = collectEvents(made.rt);
  const first = made.rt.send('first');
  await new Promise((r) => setImmediate(r));
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: 'first-session' });
  made.procs[0].say({ type: 'result', result: 'done', session_id: 'first-session' });
  await first;
  return { ...made, states, flows };
}

function closeLater(proc) {
  proc.kill = () => { proc.killed = true; setImmediate(() => proc.emit('close', 143)); };
}

async function assertQuietReplacement({ rt, procs, states, flows }, old, restartsBefore) {
  assert.equal(procs[old].killed, true);
  assert.equal(procs.length, old + 1, 'the replacement waits for the old process to close');
  await new Promise((r) => setImmediate(r));
  assert.equal(procs.length, old + 2, 'the old close starts exactly one replacement');
  assert.deepEqual(flows.filter((event) => event.kind === 'process-error'), []);
  assert.equal(states.includes('error'), false);
  assert.equal(rt._restartCount, restartsBefore);
  assert.equal(rt._restartTimer, null);
  assert.equal(rt.status().process?.reason ?? null, null, 'the replacement is up: nothing is gone');
}

test('a new session replaces the process quietly and the replacement starts fresh', async () => {
  const made = await runtimeAfterOneTurn();
  closeLater(made.procs[0]);
  const restarts = made.rt._restartCount;
  made.rt.newSession();
  await assertQuietReplacement(made, 0, restarts);
  assert.equal(made.spawns[1].args.includes('first-session'), false);
  made.rt.destroy();
});

test('switching sessions replaces the process quietly and resumes the chosen one', async () => {
  const made = await runtimeAfterOneTurn();
  const firstLocal = made.rt.localSessionId;
  closeLater(made.procs[0]);
  made.rt.newSession();
  await new Promise((r) => setImmediate(r));
  const second = made.rt.send('second');
  made.procs[1].say({ type: 'system', subtype: 'init', session_id: 'second-session' });
  made.procs[1].say({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
  made.procs[1].say({ type: 'result', result: 'done', session_id: 'second-session' });
  await second;
  closeLater(made.procs[1]);
  const restarts = made.rt._restartCount;
  assert.equal(made.rt.switchSession(firstLocal).ok, true);
  await assertQuietReplacement(made, 1, restarts);
  assert.equal(made.spawns[2].args.includes('first-session'), true);
  made.rt.destroy();
});

test('cancelling a session change turn ends it as an error but replaces the process quietly', async () => {
  const made = await runtimeAfterOneTurn();
  const token = made.rt.beginSessionChange();
  const wash = made.rt.send('write the handoff', { source: 'wash', sessionChangeToken: token });
  wash.catch(() => {});
  await new Promise((r) => setImmediate(r));
  assert.equal(made.rt.currentJob.message, 'write the handoff');
  closeLater(made.procs[0]);
  const restarts = made.rt._restartCount;
  assert.equal(made.rt.cancelSessionChangeWork(token, 'timeout'), 1);
  await assert.rejects(wash, /timeout/);
  made.rt.endSessionChange(token);
  await assertQuietReplacement(made, 0, restarts);
  assert.equal(made.spawns[1].args.includes('first-session'), true, 'nothing changed: the same session resumes');
  made.rt.destroy();
});

test('logbook: a wedged turn is killed, logged, and the restart countdown is a line of its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({ turnIdleMs: 1000, turnHardMs: 5000 });
  const { logs, flows } = collectEvents(rt);
  const work = rt.send('slow', { source: 'group' });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
  await assert.rejects(work, /no output for 0min/);

  assert.equal(procs[0].killed, true);
  const killFlow = flows.find((event) => event.kind === 'process-error');
  assert.equal(killFlow.level, 'error');
  assert.match(killFlow.text, /no output for 0min · process killed and restarted/);
  const countdown = logs.find((event) => event.kind === 'restart-scheduled');
  assert.match(countdown.message, /restarting in 2000ms \(attempt 1\)/);
  const turnEnd = logs.find((event) => event.kind === 'turn-end');
  assert.equal(turnEnd.outcome, 'process-lost');
  assert.equal(turnEnd.source, 'group');
  rt.destroy();
  t.mock.timers.reset();
});

test('logbook: repeated crashes discard the session with an error flow', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  const { flows } = collectEvents(rt);
  rt.start();
  rt._sessionLedger.sessionId = 'sess-doomed';
  procs[0].emit('close', 3);
  t.mock.timers.tick(2000);
  assert.equal(procs.length, 2);
  procs[1].emit('close', 3);
  t.mock.timers.tick(4000);
  assert.equal(procs.length, 3);
  procs[2].emit('close', 3);

  const crash = flows.find((event) => event.text === 'process crashed repeatedly · session discarded and restarted');
  assert.equal(crash.level, 'error');
  assert.equal(rt.sessionId, null);
  rt.destroy();
  t.mock.timers.reset();
});

test('logbook: an idle process standing down says so before stopping', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt } = makeRuntime({ idleTimeoutMs: 1000 });
  const { logs } = collectEvents(rt);
  rt.start();
  t.mock.timers.tick(1000);
  const idle = logs.find((event) => event.kind === 'idle-shutdown');
  assert.match(idle.message, /standing down/);
  assert.equal(rt.state, 'stopped');
  rt.destroy();
  t.mock.timers.reset();
});

test('logbook: stderr arrives as a stderr log event (and one line, not two)', async () => {
  const { rt, procs } = makeRuntime();
  const { logs, flows } = collectEvents(rt);
  rt.start();
  procs[0].stderr.write('some diagnostic line\n');
  const stderr = logs.find((event) => event.kind === 'stderr');
  assert.equal(stderr.message, 'some diagnostic line');
  const stderrFlows = flows.filter((event) => event.kind === 'process' && /stderr/.test(event.text));
  assert.equal(stderrFlows.length, 1, 'the flow side still says it once, the logbook skips that kind');
  rt.destroy();
});

test('logbook: a background wake turn gets a turn start and end like any other turn', async () => {
  const { rt, procs } = makeRuntime(piWake());
  const { logs } = collectEvents(rt);
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-logbook-wake', isStreaming: false },
  });
  wakeQueuesBackground(rt);
  const turnStart = logs.find((event) => event.kind === 'turn-start' && event.source === 'background');
  assert.ok(turnStart);
  rt._handleSignal({ type: 'done', text: 'proactive reply' });
  const turnEnd = logs.find((event) => event.kind === 'turn-end' && event.source === 'background');
  assert.equal(turnEnd.outcome, 'finished');
  rt.destroy();
});

test('logbook: a failed background wake turn ends as failed with the reason kept', async () => {
  const { rt, procs } = makeRuntime(piWake());
  const { logs } = collectEvents(rt);
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-logbook-wake', isStreaming: false },
  });
  wakeQueuesBackground(rt);
  rt._handleSignal({ type: 'failure', message: 'background exploded' });
  const turnEnd = logs.find((event) => event.kind === 'turn-end' && event.source === 'background');
  assert.equal(turnEnd.outcome, 'failed');
  assert.match(turnEnd.message, /background exploded/);
  assert.ok(Number.isFinite(turnEnd.durationMs));
  rt.destroy();
});

test('logbook: the manager stamps runtime log events with the agent id in one place', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-mgr-'));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  const logs = [];
  manager.on('log', (event) => logs.push(event));
  const work = manager.runtime('tester').send('hello', { source: 'dm' });
  await new Promise((resolve) => setImmediate(resolve));
  sayClaudeDone(procs[0]);
  await work;

  assert.ok(logs.length > 0);
  for (const event of logs) assert.equal(event.agent, 'tester');
  manager.destroyAll();
});

test('logbook: chat text and tool arguments never reach the log events', async () => {
  const { rt, procs } = makeRuntime();
  const events = [];
  rt.on('log', (event) => events.push(event));
  rt.on('flow', (event) => events.push(event));
  const dmWord = 'secret-dm-blabber-111';
  const replyWord = 'secret-reply-blabber-222';
  const toolWord = 'secret-tool-blabber-333';

  const work = rt.send(`please ${dmWord} quietly`, { source: 'dm' });
  await new Promise((resolve) => setImmediate(resolve));
  rt._handleSignal({
    type: 'tool', phase: 'start', tool: 'Bash',
    input: { command: `echo ${toolWord}` }, title: 'Run shell command', source: 'user',
  });
  sayClaudeDone(procs[0], `done with ${replyWord}`);
  await work;

  const groupWork = rt.send(`group says ${dmWord} too`, { source: 'group' });
  await new Promise((resolve) => setImmediate(resolve));
  sayClaudeDone(procs[0], `group ${replyWord}`);
  await groupWork;

  const haystack = events.map((event) => event.text || event.message || '').join('\n');
  assert.ok(events.length > 0, 'the turn produced log events');
  for (const word of [dmWord, replyWord, toolWord]) {
    assert.ok(!haystack.includes(word), `log events must not contain ${word}`);
  }
  rt.destroy();
});

test('logbook: a process dying mid-turn after partial output still ends the turn', async () => {
  const { rt, procs } = makeRuntime();
  const { logs } = collectEvents(rt);
  const work = rt.send('stream then die', { source: 'group' });
  await new Promise((resolve) => setImmediate(resolve));
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial words' } },
  });
  procs[0].emit('close', 3);
  const result = await work;
  assert.equal(result.partial, true, 'the partial-success return is unchanged');
  const turnEnd = logs.find((event) => event.kind === 'turn-end');
  assert.equal(turnEnd.outcome, 'process-lost');
  assert.equal(turnEnd.source, 'group');
  assert.match(turnEnd.message, /mid-turn after incomplete output/);
  rt.destroy();
});

test('logbook: a process dying during a background tool records its end before cleanup', async () => {
  const { rt, procs } = makeRuntime(piWake());
  const { logs } = collectEvents(rt);
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-logbook-death', isStreaming: false },
  });
  wakeQueuesBackground(rt);
  procs[0].say({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: {} });
  procs[0].emit('close', 3);
  const turnEnd = logs.find((event) => event.kind === 'turn-end' && event.source === 'background');
  assert.equal(turnEnd.outcome, 'process-lost');
  rt.destroy();
});

test('logbook: one-shot turns record their end on failure and on onStart throw', async () => {
  const one = makeRuntime({ runner: 'exec', exec: { command: 'fake-cli' } });
  const oneEvents = collectEvents(one.rt);
  const failing = one.rt.send('run it', { source: 'dm' });
  await new Promise((resolve) => setImmediate(resolve));
  one.procs[0].emit('close', 1);
  await assert.rejects(failing, /fake-cli exited 1/);
  const failEnd = oneEvents.logs.find((event) => event.kind === 'turn-end');
  assert.equal(failEnd.outcome, 'failed');
  assert.match(failEnd.message, /fake-cli exited 1/);
  one.rt.destroy();

  const two = makeRuntime({ runner: 'exec', exec: { command: 'fake-cli' } });
  const twoEvents = collectEvents(two.rt);
  await assert.rejects(
    two.rt.send('run it', { source: 'dm', onStart: () => { throw new Error('onstart blew up'); } }),
    /onstart blew up/,
  );
  const startEnd = twoEvents.logs.find((event) => event.kind === 'turn-end');
  assert.equal(startEnd.outcome, 'failed');
  assert.equal(startEnd.message, 'onstart blew up');
  two.rt.destroy();
});

test('persistent window: an onStart throw fails only that job and leaves the live process usable', async () => {
  const { rt, procs } = makeRuntime({ turnIdleMs: 60 });
  const events = collectEvents(rt);
  const failure = rt.send('never written', { source: 'group', onStart: () => { throw new Error('state write failed'); } });
  await assert.rejects(failure, /^Error: state write failed$/);
  assert.equal(rt.status().state, 'idle');
  assert.equal(procs.length, 1);
  assert.notEqual(procs[0].killed, true);
  assert.deepEqual(userWrites(procs[0]), []);
  const ended = events.logs.find(event => event.kind === 'turn-end');
  assert.equal(ended.outcome, 'failed');
  assert.equal(ended.message, 'state write failed');

  // The old failure path armed a restart 2 seconds out and a turn watchdog before onStart.
  await new Promise(resolve => setTimeout(resolve, 2200));
  assert.equal(rt.status().state, 'idle');
  assert.equal(procs.length, 1);
  assert.notEqual(procs[0].killed, true);
  assert.deepEqual(events.logs.filter(event => event.kind === 'restart-scheduled'), []);

  const next = rt.send('after the throw', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.status().state, 'busy');
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['after the throw']);
  sayClaudeDone(procs[0]);
  await next;
  assert.equal(rt.status().state, 'idle');
  rt.destroy();
});

test('persistent window: the watchdog of a job whose onStart threw never reaches the next turn', async () => {
  const { rt, procs } = makeRuntime({ turnIdleMs: 200, turnHardMs: 200 });
  await assert.rejects(
    rt.send('never written', { source: 'group', onStart: () => { throw new Error('state write failed'); } }),
    /state write failed/,
  );
  const thrownAt = Date.now();
  await new Promise(resolve => setTimeout(resolve, 120));
  const next = rt.send('slow turn', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  // Past the deadline a timer armed for the first job would have; inside the second job's own.
  await new Promise(resolve => setTimeout(resolve, Math.max(0, thrownAt + 240 - Date.now())));
  assert.equal(procs.length, 1);
  assert.notEqual(procs[0].killed, true);
  assert.equal(rt.status().state, 'busy');
  sayClaudeDone(procs[0]);
  await next;
  rt.destroy();
});

test('persistent window: queued jobs behind an onStart throw keep going, even when the next one throws too', async () => {
  const { rt, procs } = makeRuntime();
  const hold = rt.send('hold the turn', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  const failures = [
    rt.send('throws first', { source: 'group', onStart: () => { throw new Error('first failed'); } }),
    rt.send('throws second', { source: 'group', onStart: () => { throw new Error('second failed'); } }),
  ];
  const settled = Promise.allSettled(failures);
  const after = rt.send('plain message', { source: 'dm' });
  sayClaudeDone(procs[0]);
  await hold;
  const [first, second] = await settled;
  assert.match(first.reason.message, /first failed/);
  assert.match(second.reason.message, /second failed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.status().state, 'busy');
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['hold the turn', 'plain message']);
  sayClaudeDone(procs[0]);
  await after;
  assert.equal(rt.status().state, 'idle');
  assert.equal(procs.length, 1);
  rt.destroy();
});

test('persistent window: only a throwing onStart stands alone, a failed write still means the process is bad', async () => {
  const { rt, procs } = makeRuntime();
  const events = collectEvents(rt);
  const starting = rt.send('first', { source: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  sayClaudeDone(procs[0]);
  await starting;
  procs[0].stdin.write = () => { throw new Error('write blew up'); };
  let started = 0;
  await assert.rejects(rt.send('never written', { source: 'dm', onStart: () => { started += 1; } }), /write blew up/);
  assert.equal(started, 1);
  assert.equal(rt.status().state, 'error');
  assert.equal(events.logs.filter(event => event.kind === 'restart-scheduled').length, 1);
  rt.destroy();
});

test('persistent window: a normal onStart still runs before the runner sees the message', async () => {
  const { rt, procs } = makeRuntime();
  const seen = [];
  const job = rt.send('normal', { source: 'dm', onStart: () => { seen.push(userWrites(procs[0]).length); } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [0]);
  assert.equal(rt.status().state, 'busy');
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['normal']);
  sayClaudeDone(procs[0]);
  await job;
  rt.destroy();
});

test('one-shot window: an onStart throw still returns to idle and the next job runs', async () => {
  const { rt, procs } = makeRuntime({ runner: 'exec', exec: { command: 'fake-cli' } });
  await assert.rejects(rt.send('run it', { source: 'dm', onStart: () => { throw new Error('onstart blew up'); } }), /onstart blew up/);
  assert.equal(rt.status().state, 'idle');
  assert.equal(procs.length, 0);
  rt.send('run again', { source: 'dm' }).catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(procs.length, 1);
  rt.destroy();
});

test('logbook: production wiring (manager → runtime → book) records a partial-output death end to end', async () => {
  const { LogBook, FILE_NAME } = require('../src/lib/logbook');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-e2e-'));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const book = new LogBook(dir);
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    logbook: book,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  manager.on('flow', (event) => book.recordFlow(event));
  manager.on('log', (event) => book.recordAgentLog(event));

  const work = manager.runtime('tester').send('stream then die', { source: 'group' });
  await new Promise((resolve) => setImmediate(resolve));
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial words' } },
  });
  procs[0].emit('close', 3);
  const result = await work;
  assert.equal(result.partial, true);

  const lines = fs.readFileSync(path.join(dir, FILE_NAME), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const kinds = lines.map((line) => line.kind);
  const starts = lines.filter((line) => line.kind === 'runtime' && line.text.startsWith('starting '));
  assert.equal(starts.length, 1, 'the process-start utterance is recorded once (kind runtime)');
  assert.equal(starts[0].agent, 'tester');
  assert.equal(kinds.filter((kind) => kind === 'process-start').length, 0, 'the event twin is skipped');
  assert.ok(kinds.includes('turn-start'));
  assert.ok(kinds.includes('process-error'));
  const turnEnds = lines.filter((line) => line.kind === 'turn-end');
  assert.equal(turnEnds.length, 1, 'exactly one ending is recorded for the turn');
  assert.equal(turnEnds[0].agent, 'tester');
  assert.equal(turnEnds[0].level, 'error');
  assert.match(turnEnds[0].text, /turn process-lost in .* \(source group\)/);
  book.close();
  manager.destroyAll();
});

test('logbook: an in-flight turn gets exactly one ending when the manager stands the runtime down', async () => {
  const { LogBook, FILE_NAME } = require('../src/lib/logbook');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-stop-'));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  const book = new LogBook(dir);
  manager.on('flow', (event) => book.recordFlow(event));
  manager.on('log', (event) => book.recordAgentLog(event));

  const work = manager.runtime('tester').send('in flight', { source: 'group' });
  work.catch(() => {});   // it never settles: the process is stood down mid-turn
  await new Promise((resolve) => setImmediate(resolve));

  manager.destroyAll();
  // the old process's late close is generation-gated and must not add a second ending
  procs[0].emit('close', 0);

  const lines = fs.readFileSync(path.join(dir, FILE_NAME), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const turnEnds = lines.filter((line) => line.kind === 'turn-end');
  assert.equal(turnEnds.length, 1, 'the in-flight turn gets exactly one ending');
  assert.equal(turnEnds[0].agent, 'tester');
  assert.equal(turnEnds[0].level, 'error');
  assert.match(turnEnds[0].text, /turn process-lost in .* \(source group\)/);
  book.close();
});

test('logbook: a late background failure after a tool and process death does not record a second ending', async () => {
  const { rt, procs } = makeRuntime(piWake());
  const { logs } = collectEvents(rt);
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-logbook-late-failure', isStreaming: false },
  });
  wakeQueuesBackground(rt);
  procs[0].say({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: {} });
  procs[0].emit('close', 3);   // the turn's process dies: process-lost is recorded
  rt._handleSignal({ type: 'failure', message: 'restarted process says no' });
  const turnEnds = logs.filter((event) => event.kind === 'turn-end');
  assert.equal(turnEnds.length, 1, 'one turn, one ending');
  assert.equal(turnEnds[0].outcome, 'process-lost');
  assert.equal(turnEnds[0].source, 'background');
  rt.destroy();
});

test('logbook: a background failure on a live turn still records its ending through the same gate', async () => {
  const { rt, procs } = makeRuntime(piWake());
  const { logs } = collectEvents(rt);
  rt.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-logbook-live-failure', isStreaming: false },
  });
  wakeQueuesBackground(rt);
  rt._handleSignal({ type: 'failure', message: 'background exploded' });
  const turnEnds = logs.filter((event) => event.kind === 'turn-end');
  assert.equal(turnEnds.length, 1);
  assert.equal(turnEnds[0].outcome, 'failed');
  assert.match(turnEnds[0].message, /background exploded/);
  assert.ok(Number.isFinite(turnEnds[0].durationMs));
  rt.destroy();
});

test('an instantAllow approval is answered immediately without a card or the waiting state', () => {
  const answers = [];
  const emitted = [];
  const cardPath = [];
  const fake = {
    proc: { stdin: true },
    runner: { respondApproval: (proc, approval, decision) => answers.push({ approval, decision }) },
    sessionApprovals: new Set(),
    pendingApprovals: new Map(),
    _activeTurn: () => ({ id: 'turn-1' }),
    _askingProcessUnderNever: AgentRuntime.prototype._askingProcessUnderNever,
    _approvalKey: AgentRuntime.prototype._approvalKey,
    _publicApproval: AgentRuntime.prototype._publicApproval,
    name: 'test-agent',
    turnWatchdogs: { pause() { cardPath.push('pause'); } },
    _recordActivity(phase) { cardPath.push(`activity:${phase}`); },
    _setState(state) { cardPath.push(`state:${state}`); },
    emit: (...args) => emitted.push(args),
  };
  AgentRuntime.prototype._requestApproval.call(fake, {
    type: 'approval', requestId: 'r-1', tool: 'Write', title: 'Write file',
    input: '{"file_path":"/w/.mousecrew/handoff/x/h.md"}', source: 'builtin',
    protocol: { input: { file_path: '/w/.mousecrew/handoff/x/h.md' } },
    instantAllow: true,
  });
  assert.equal(answers.length, 1);
  assert.equal(answers[0].decision, 'allow');
  assert.equal(answers[0].approval.requestId, 'r-1');
  assert.deepEqual(cardPath, [], 'instantAllow never touches the card path');
  assert.equal(emitted.length, 0, 'no approval card is emitted');
  assert.equal(fake.pendingApprovals.size, 0, 'nothing waits for a human');

  AgentRuntime.prototype._requestApproval.call(fake, {
    type: 'approval', requestId: 'r-2', tool: 'Write', title: 'Write file',
    input: '{"file_path":"/w/x.md"}', source: 'builtin',
    protocol: { input: { file_path: '/w/x.md' } },
  });
  assert.equal(answers.length, 1, 'a signal without the flag is not answered for free');
  assert.deepEqual(cardPath, ['pause', 'activity:waiting_approval', 'state:waiting_approval']);
  assert.equal(fake.pendingApprovals.size, 1, 'and waits for the human as before');
});

test('a fire-and-forget ui:notify lands in the logbook with its level and no reply, ui:cancel still cancels', () => {
  const appended = [];
  const replies = [];
  const logged = [];
  const fake = {
    name: 'test-agent',
    runner: { respondApproval: (...args) => replies.push(args) },
    _logbook: { append: (entry) => appended.push(entry) },
    _activeTurn: () => null,
    emit: (...args) => logged.push(args),
  };
  AgentRuntime.prototype._handleSignal.call(fake, { type: 'ui:notify', level: 'warn', message: 'pi 扩展：小心' });
  assert.deepEqual(appended, [{ level: 'warn', agent: 'test-agent', kind: 'extension', text: 'pi 扩展：小心' }]);
  assert.equal(replies.length, 0, 'fire-and-forget is never answered');
  assert.equal(logged.length, 0, 'and does not go through the generic log emit');

  AgentRuntime.prototype._handleSignal.call(fake, { type: 'ui:cancel', requestId: 'x-1', message: 'm' });
  assert.equal(replies.length, 1, 'dialog cancel still replies');
  assert.equal(replies[0][2], 'cancelled');
  assert.deepEqual(logged, [['log', { kind: 'log', message: 'm' }]]);
});

test('ui:notify is clipped only by the logbook: the disk line is within 500 code units and never splits a surrogate pair', () => {
  const { LogBook, FILE_NAME } = require('../src/lib/logbook');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-notify-clip-'));
  const book = new LogBook(dir);
  const fake = {
    name: 'test-agent',
    runner: { respondApproval: () => { throw new Error('fire-and-forget must not be answered'); } },
    _logbook: book,
    _activeTurn: () => null,
    emit: () => { throw new Error('does not go through the generic log emit'); },
  };
  const send = (message) => AgentRuntime.prototype._handleSignal.call(fake, { type: 'ui:notify', level: 'warn', message });
  send(`pi 扩展：${'a'.repeat(499)}😀${'b'.repeat(400)}`); // 切点在 emoji 之前，它整段在被切掉的部分里
  send(`pi 扩展：${'a'.repeat(493)}😀${'b'.repeat(400)}`); // 切点正是 emoji 的高代理，logbook 要退掉它
  send(`pi 扩展：${'a'.repeat(492)}😀${'b'.repeat(400)}`); // emoji 完整卡在切点内
  book.close();
  const hasUnpaired = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
  const disk = fs.readFileSync(path.join(dir, FILE_NAME), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((line) => line.kind === 'extension').map((line) => line.text);
  assert.equal(disk.length, 3);
  for (const text of disk) {
    assert.ok(text.length > 0 && text.length <= 500, 'clipped to the logbook limit');
    assert.equal(hasUnpaired(text), false, 'no half surrogate on disk');
    assert.equal(text.charAt(0), 'p', 'the source label survives');
  }
  assert.equal(disk[0], `pi 扩展：${'a'.repeat(494)}`);
  assert.equal(disk[1], `pi 扩展：${'a'.repeat(493)}`, 'a boundary high surrogate is backed off, not written');
  assert.equal(disk[2], `pi 扩展：${'a'.repeat(492)}😀`, 'a pair fully inside the limit survives whole');
});

test('the Pi approval policy hands every project crew tool to the ask-mode extension', () => {
  const { rt } = makeRuntime({
    runner: 'pi', permissions: 'ask',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const args = rt.buildSpawnArgs().args;
  const policy = JSON.parse(args[args.indexOf('--mousecrew-approval-policy') + 1]);
  for (const tool of ['project_list', 'project_create', 'project_add_repo', 'map_add']) {
    assert.ok(policy.safeMcpTools.mousecrew_crew.includes(tool), `safeMcpTools covers ${tool}`);
  }
  rt.destroy();
});

test('the no-output watchdog identifies the caller and active tool; the hard deadline does not emit it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const idle = makeRuntime({ turnIdleMs: 60_000, turnHardMs: 600_000 });
  const events = [];
  idle.rt.on('watchdog', event => events.push(event));
  const work = idle.rt.send('run a command', { source: 'dm', caller: 'dm' });
  work.catch(() => {});
  idle.procs[0].say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }] },
  });
  // 有工具在跑 ⇒ 先打断这一轮（花名册里那一格照样带 caller 和 tool），pi 不被杀
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [{
    agent: 'tester', minutes: 1, tool: true, caller: 'dm', interrupted: true, backgroundTasks: 0,
  }]);
  assert.equal(idle.rt.proc, idle.procs[0]);
  // 打断以后这一轮没被收住 ⇒ 限时到照旧整窗杀
  t.mock.timers.tick(90_000);
  await assert.rejects(work, /no output for 1min/);
  assert.deepEqual(events.map(event => !!event.late), [false, true]);
  assert.equal(events[1].backgroundTasks, 0);
  idle.rt.destroy();

  const hard = makeRuntime({ turnIdleMs: 10_000, turnHardMs: 1000 });
  const hardEvents = [];
  hard.rt.on('watchdog', event => hardEvents.push(event));
  const stalled = hard.rt.send('wait on the model', { source: 'dm', caller: 'dm' });
  stalled.catch(() => {});
  t.mock.timers.tick(1000);
  await assert.rejects(stalled, /no step finished/);
  assert.deepEqual(hardEvents, []);
  hard.rt.destroy();
  t.mock.timers.reset();
});

test('recording A keeps only top-level background tasks and no merged follow-up is left waiting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/A.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const { rt, procs } = makeRuntime();
  const events = [];
  rt.on('background-task', event => events.push(event));
  const first = rt.send('PROBE-MAIN go', { source: 'dm' });
  for (let line = 1; line <= 47; line++) {
    procs[0].say(lines[line - 1]);
    if (line === 36) {
      assert.equal(rt.backgroundTaskCount(), 3);
      for (const task of rt.readBackgroundTasks().tasks) {
        assert.equal(task.startedAt, '1970-01-01T00:00:01.000Z');
        assert.deepEqual(task.observedTimes, ['startedAt']);
      }
    }
  }
  await first;
  assert.equal(rt.backgroundTaskCount(), 3);
  assert.equal(rt.canArchive(), false);
  const second = rt.send('PROBE-RELAY tell subby something', { source: 'dm' });
  for (let line = 48; line <= 111; line++) {
    procs[0].say(lines[line - 1]);
    if (line === 53) assert.equal(rt.backgroundTaskCount(), 3);
    if (line === 55) {
      assert.deepEqual(rt._claudeFollowupsPending, [lines[54].run_id]);
      procs[0].say({ type: 'user', isReplay: true, origin: { kind: 'task-notification', runId: 'other-run' }, message: { content: 'other' } });
      assert.deepEqual(rt._claudeFollowupsPending, [lines[54].run_id]);
    }
    if (line === 56) assert.equal(rt.readBackgroundTasks().tasks.some(task => task.taskId === lines[54].task_id), false);
    if (line === 70) assert.deepEqual(rt._claudeFollowupsPending, []);
    if (line === 79) await second;
    if (line === 85) assert.equal(rt.readBackgroundTasks().tasks.some(task => task.taskId === lines[83].task_id), false);
  }
  assert.equal(rt.backgroundTaskCount(), 0);
  assert.equal(events.filter(event => event.action === 'started').length, 3);
  const finished = events.filter(event => event.action === 'finished');
  assert.equal(finished.length, 3);
  const bash = finished.find(event => event.taskId === lines[54].task_id);
  assert.equal(bash.kind, 'bash');
  assert.equal(bash.endedAt, new Date(1793908519629).toISOString());
  assert.deepEqual(bash.observedTimes, ['startedAt', 'durationMs']);
  assert.equal(bash.durationMs, 1793908518629);
  const fork = finished.find(event => event.taskId === lines[83].task_id);
  assert.equal(fork.kind, 'agent');
  assert.equal(fork.subagentType, 'fork');
  assert.equal(fork.startedAt, '1970-01-01T00:00:01.000Z');
  assert.deepEqual(fork.observedTimes, ['startedAt']);
  assert.equal(fork.durationMs, 6085);
  const agent = finished.find(event => event.taskId === lines[99].task_id);
  assert.equal(agent.kind, 'agent');
  assert.equal(agent.subagentType, 'general-purpose');
  assert.equal(agent.startedAt, '1970-01-01T00:00:01.000Z');
  assert.deepEqual(agent.observedTimes, ['startedAt']);
  assert.equal(agent.durationMs, 8065);
  assert.deepEqual(rt._claudeFollowupsPending, []);
  assert.equal(rt.canArchive(), true);
  t.mock.timers.tick(30_001);
  assert.equal(rt.canArchive(), true);
  rt.destroy();
  t.mock.timers.reset();
});

test('switching sessions clears the destination background snapshot without a legacy event', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-background-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = new AgentRuntime(normalizeAgent({
    id: 'window-a', transport: 'local', runner: 'claude', workDir: dir,
    localMcp: false, kimiCu: false,
  }), { dataDir: dir });
  t.after(() => runtime.destroy());
  const firstLocal = runtime.ensureLocalSession();
  runtime.adoptSession('second-session', 'Second', 'claude');
  const secondLocal = runtime.sessions.find(entry => entry.sessionId === 'second-session').localSessionId;
  runtime.backgroundLedger.update(secondLocal, { type: 'background:snapshot', tasks: [{ taskId: 'stale-task' }] });
  const events = [], legacy = [];
  runtime.on('background-task', event => events.push(event));
  runtime.on('subagent', event => legacy.push(event));
  assert.equal(runtime.switchSession(secondLocal).ok, true);
  assert.deepEqual(runtime.readBackgroundTasks(), { sessionId: secondLocal, tasks: [], updatedAt: null });
  assert.deepEqual(events.at(-1), { agent: 'window-a', action: 'snapshot', sessionId: secondLocal, tasks: [], updatedAt: null });
  assert.deepEqual(legacy, []);
  assert.notEqual(firstLocal, secondLocal);
});

test('Claude stopped notification keeps its source end time', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2030-01-01T00:00:09Z') });
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/A.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const { rt, procs } = makeRuntime();
  const events = [];
  rt.on('background-task', event => events.push(event));
  rt.start();
  procs[0].say(lines[35]);
  procs[0].say(lines[36]);
  const updated = structuredClone(lines[53]);
  updated.patch.status = 'stopped';
  procs[0].say(updated);
  const notification = structuredClone(lines[54]);
  notification.status = 'stopped';
  procs[0].say(notification);
  const finished = events.find(event => event.action === 'finished' && event.taskId === notification.task_id);
  assert.equal(finished.endedAt, new Date(updated.patch.end_time).toISOString());
  assert.equal(finished.observedTimes.includes('endedAt'), false);
  rt.destroy();
  t.mock.timers.reset();
});

test('recording E revives the same task with a new run without accepting old completion', () => {
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/E.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const { rt, procs } = makeRuntime();
  const events = [];
  rt.on('background-task', event => events.push(event));
  rt.start();
  for (const line of [14, 15, 21, 22, 36, 37, 54, 55, 58, 59, 60, 63, 64, 77, 78]) procs[0].say(lines[line - 1]);
  const id = lines[77].task_id;
  const taskEvents = events.filter(event => event.taskId === id);
  assert.deepEqual(taskEvents.map(event => [event.action, event.runId]), [
    ['started', lines[21].run_id], ['finished', lines[58].run_id], ['started', lines[77].run_id],
  ]);
  assert.equal(taskEvents[1].summary, lines[58].summary);
  assert.equal(taskEvents[1].status, lines[58].status);
  assert.equal(rt.readBackgroundTasks().tasks[0].runId, lines[77].run_id);
  const before = events.filter(event => event.action === 'finished').length;
  procs[0].say(lines[58]);
  assert.equal(events.filter(event => event.action === 'finished').length, before);
  assert.equal(rt.readBackgroundTasks().tasks[0].runId, lines[77].run_id);
  rt.destroy();
});

function replayTimedClaude(t, rt, proc, rows) {
  let previous = 0;
  for (const row of rows) {
    t.mock.timers.tick(row.at - previous);
    previous = row.at;
    proc.say(row.ev);
    if (rt.currentJob) assert.equal(rt._backgroundTurn, null, 'an App-owned turn cannot also start self-wake');
  }
  return previous;
}

test('monitor idle recording keeps each Claude-initiated reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/claude-self-wake/idle.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const logs = [];
  const done = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  t.after(() => { rt.destroy(); t.mock.timers.reset(); });
  rt.on('done', event => done.push(event));
  const { logs: turns } = collectEvents(rt);
  const main = rt.send('Watch for probe events.', { source: 'dm', caller: 'dm' });
  replayTimedClaude(t, rt, procs[0], rows);
  assert.equal((await main).text, 'Reply at call 2.');
  assert.deepEqual(done.map(event => [event.caller, event.text]), [
    ['dm', 'Reply at call 2.'], ['self-wake', 'Reply at call 3.'],
    ['self-wake', 'Reply at call 4.'], ['self-wake', 'Reply at call 5.'],
    ['self-wake', 'Reply at call 6.'],
  ]);
  assert.equal(new Set(done.map(event => event.turn.id)).size, 5);
  assert.deepEqual(turns.filter(event => event.kind === 'turn-start').map(event => event.source), ['dm', 'background', 'background', 'background', 'background']);
  assert.equal(turns.filter(event => event.kind === 'turn-end').length, 5);
  assert.deepEqual(rt._claudeFollowupsPending, []);
  assert.equal(logs.filter(entry => /unsolicited result/.test(entry.text)).length, 0);
});

for (const [recording, mainText, calls] of [
  ['mid', 'slow1 slow2 slow3 slow4 slow5 slow6 slow7 slow8 slow9 slow10 ', [3, 4, 5, 6]],
  ['tool', 'Reply at call 3.', [4, 5, 6]],
]) {
  test(`monitor ${recording} recording keeps the foreground owner and every follow-up`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const rows = fs.readFileSync(path.join(__dirname, `fixtures/claude-self-wake/${recording}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
    const logs = [];
    const done = [];
    const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
    t.after(() => { rt.destroy(); t.mock.timers.reset(); });
    rt.on('done', event => done.push(event));
    const main = rt.send('Watch for probe events.', { source: 'dm', caller: 'dm' });
    replayTimedClaude(t, rt, procs[0], rows);
    assert.equal((await main).text, mainText);
    assert.deepEqual(done.map(event => [event.caller, event.text]), [
      ['dm', mainText], ...calls.map(call => ['self-wake', `Reply at call ${call}.`]),
    ]);
    assert.equal(new Set(done.map(event => event.turn.id)).size, calls.length + 1);
    assert.equal(done[0].turn.items.some(item => item.type === 'tool'), true);
    assert.deepEqual(rt._claudeFollowupsPending, []);
    assert.equal(logs.filter(entry => /unsolicited result/.test(entry.text)).length, 0);
  });
}

test('monitor self-wake holds queued stdin until its own result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/claude-self-wake/idle.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const { rt, procs } = makeRuntime();
  t.after(() => { rt.destroy(); t.mock.timers.reset(); });
  const main = rt.send('Watch for probe events.', { source: 'dm', caller: 'dm' });
  let previous = replayTimedClaude(t, rt, procs[0], rows.slice(0, 28));
  await main;
  assert.equal(rt.state, 'busy');
  const queued = rt.send('queued question', { source: 'dm', caller: 'dm' });
  assert.equal(userWrites(procs[0]).length, 1);
  for (const row of rows.slice(28, 36)) {
    t.mock.timers.tick(row.at - previous);
    previous = row.at;
    procs[0].say(row.ev);
    assert.equal(userWrites(procs[0]).length, 1);
  }
  procs[0].say(rows[36].ev);
  assert.equal(userWrites(procs[0])[1].message.content, 'queued question');
  sayClaudeDone(procs[0], 'queued answer');
  assert.equal((await queued).text, 'queued answer');
});

test('modeled notification result still closes its App-owned turn', async () => {
  const { rt, procs } = makeRuntime();
  const done = [];
  rt.on('done', event => done.push(event));
  const main = rt.send('App sentence', { source: 'dm', caller: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'merged-notification' });
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: 'merged answer' }] } });
  procs[0].say({ type: 'result', num_turns: 1, result: 'merged answer', origin: { kind: 'task-notification' } });
  assert.equal((await main).text, 'merged answer');
  assert.deepEqual(done.map(event => [event.caller, event.text]), [['dm', 'merged answer']]);
  assert.equal(rt.currentJob, null);
  rt.destroy();
});

test('resume recording keeps the App job until its real answer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/claude-self-wake/resume-2.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const logs = [];
  const done = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  t.after(() => { rt.destroy(); t.mock.timers.reset(); });
  rt.on('done', event => done.push(event));
  const firstRows = fs.readFileSync(path.join(__dirname, 'fixtures/claude-self-wake/resume-1.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const first = rt.send('Start the long job.', { source: 'dm', caller: 'dm' });
  replayTimedClaude(t, rt, procs[0], firstRows);
  assert.equal((await first).text, 'Reply at call 2.');
  assert.deepEqual(rt.restart(), { ok: true, interrupted: false });
  t.mock.timers.tick(200);
  const main = rt.send('MOU555-RESUME-MARK', { source: 'dm', caller: 'dm' });
  assert.equal(procs.length, 2);
  replayTimedClaude(t, rt, procs[1], rows);
  const result = await main;
  assert.equal(result.text, 'Resumed answer.');
  assert.equal(result.durationMs, rows.at(-1).at);
  assert.deepEqual(done.map(event => [event.caller, event.text]), [['dm', 'Reply at call 2.'], ['dm', 'Resumed answer.']]);
  assert.equal(logs.filter(entry => /unsolicited result/.test(entry.text)).length, 0);
});

test('recording D2 unknown stopped task and zero-turn result do not create a phantom background turn', () => {
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/D2.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const logs = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  const { logs: turns } = collectEvents(rt);
  const done = [];
  const activity = [];
  rt.on('done', event => done.push(event));
  rt.on('activity', event => activity.push(event));
  rt.start();
  for (const event of lines.slice(0, 4)) procs[0].say(event);
  assert.equal(rt.backgroundTaskCount(), 0);
  assert.deepEqual(rt._claudeFollowupsPending, []);
  assert.equal(rt._backgroundTurn, null);
  const warnings = logs.filter(entry => entry.level === 'warn' && entry.text.includes('background task'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /bq5wlfvzw.*background:notification/);
  assert.deepEqual(turns.filter(event => ['turn-start', 'turn-end'].includes(event.kind)), []);
  assert.deepEqual(done, []);
  assert.deepEqual(activity, []);
  assert.equal(rt.readTurnSnapshot(), null);
  assert.equal(rt.stats.messages, 0);
  assert.equal(logs.filter(entry => /unsolicited result/.test(entry.text)).length, 0);
  rt.destroy();
});

test('recording opens self-wake before its first thinking or tool', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/claude-self-wake/content.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const logs = [];
  const done = [];
  const thinking = [];
  const tools = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  t.after(() => { rt.destroy(); t.mock.timers.reset(); });
  const { logs: turns } = collectEvents(rt);
  rt.on('done', event => done.push(event));
  rt.on('thinking', event => {
    thinking.push(event);
    assert.equal(turns.filter(row => row.kind === 'turn-start').length, 2);
    assert.equal(rt.readTurnSnapshot().id, event.turnId);
  });
  rt.on('tool', event => {
    tools.push(event);
    if (event.name === 'Bash') {
      assert.equal(turns.filter(row => row.kind === 'turn-start').length, 3);
      assert.equal(rt.readTurnSnapshot().id, event.turnId);
    }
  });
  const main = rt.send('Watch the two content probe events.', { source: 'dm', caller: 'dm' });
  replayTimedClaude(t, rt, procs[0], rows);
  assert.equal((await main).text, 'C008 armed.');
  assert.deepEqual(done.map(event => [event.caller, event.text]), [
    ['dm', 'C008 armed.'], ['self-wake', 'C008 first event answered.'],
    ['self-wake', 'C008 second event answered.'], ['self-wake', 'C008 monitor ended.'],
  ]);
  assert.deepEqual(turns.filter(row => row.kind === 'turn-start').map(row => row.source), ['dm', 'background', 'background', 'background']);
  assert.deepEqual(turns.filter(row => row.kind === 'turn-end').map(row => row.outcome), ['finished', 'finished', 'finished', 'finished']);
  assert.deepEqual(thinking.map(event => event.phase), ['start', 'delta', 'end']);
  assert.ok(thinking.every(event => event.turnId === done[1].turn.id));
  const thought = done[1].turn.items.find(item => item.type === 'thought');
  assert.equal(thought.text, 'C008 first event thought.');
  assert.equal(thought.status, 'done');
  const tool = done[2].turn.items.find(item => item.type === 'tool');
  assert.equal(tool.name, 'Bash');
  assert.equal(tool.status, 'done');
  assert.match(tool.output, /MOU555-C008-TOOL/);
  assert.deepEqual(tools.filter(event => event.name === 'Bash').map(event => [event.phase, event.turnId]), [['start', done[2].turn.id], ['end', done[2].turn.id]]);
  assert.equal(logs.filter(entry => /unsolicited result/.test(entry.text)).length, 0);
});

for (const ending of ['abort', 'abort-late-content', 'process-exit', 'restart', 'new-session', 'window-stop', 'destroy', 'idle-timeout', 'hard-timeout', 'failure', 'empty-result']) {
  test(`unseen turn stays invisible after ${ending}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const info = [];
    const done = [];
    const { rt, procs } = makeRuntime({ turnIdleMs: ending === 'hard-timeout' ? 5000 : 1000, turnHardMs: ending === 'hard-timeout' ? 1000 : 5000 }, { logbook: { append: entry => info.push(entry) } });
    t.after(() => { rt.destroy(); t.mock.timers.reset(); });
    const { logs, flows } = collectEvents(rt);
    rt.on('done', event => done.push(event));
    rt.start();
    procs[0].say({ type: 'system', subtype: 'init', session_id: 'c008-unseen' });
    const turn = rt._backgroundTurn;
    assert.equal(rt.state, 'busy');
    assert.equal(rt.readTurnSnapshot(), null);
    assert.equal(turn._turn, undefined);
    assert.equal(rt.beginSessionChange(), null);
    assert.deepEqual(rt.switchSession(rt.localSessionId), { ok: false, reason: 'busy' });
    const queued = ending === 'destroy' ? null : rt.send('after unseen', { source: 'dm', caller: 'dm' });
    assert.equal(userWrites(procs[0]).length, 0);
    if (ending.startsWith('abort')) {
      assert.deepEqual(rt.abort(), { ok: true });
      assert.ok(procs[0].written.some(line => JSON.parse(line).request?.subtype === 'interrupt'));
      if (ending === 'abort-late-content') procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: 'late content' }] } });
      procs[0].say({ type: 'result', is_error: true, result: '', errors: ['interrupted'] });
    } else if (ending === 'process-exit') procs[0].emit('close', 3);
    else if (ending === 'restart') assert.equal(rt.restart().ok, true);
    else if (ending === 'new-session') rt.newSession();
    else if (ending === 'window-stop') rt.stop();
    else if (ending === 'destroy') rt.destroy();
    else if (ending.endsWith('timeout')) t.mock.timers.tick(1000);
    else procs[0].say({ type: 'result', num_turns: 1, result: '', ...(ending === 'failure' ? { is_error: true, errors: ['unseen failure'] } : {}) });
    assert.equal(turn._turn, undefined, 'an ending must not create the unseen record');
    assert.deepEqual(logs.filter(event => event.source === 'background' && ['turn-start', 'turn-end'].includes(event.kind)), []);
    assert.deepEqual(done, []);
    if (rt.currentJob) assert.equal(rt.readTurnSnapshot().id, rt.currentJob._turn.id);
    else assert.equal(rt.readTurnSnapshot(), null);
    assert.equal(rt.stats.messages, 0);
    assert.equal(rt._backgroundTurn, null);
    assert.ok(info.some(entry => entry.level === 'info' && /ignored Claude unseen background turn/.test(entry.text)));
    assert.ok(flows.every(event => event.turn === false && event.showInConversation === false));
    if (!queued) return;
    if (['process-exit', 'idle-timeout', 'hard-timeout'].includes(ending)) {
      assert.equal(rt.state, 'error');
      if (ending.endsWith('timeout')) assert.equal(procs[0].killed, true);
      advanceScheduledRestart(t, rt);
    } else if (ending === 'restart') t.mock.timers.tick(200);
    else if (ending === 'window-stop') { t.mock.timers.tick(200); rt.wake(); }
    if (procs.length > 1) procs.at(-1).say({ type: 'system', subtype: 'init', session_id: 'c008-recovered' });
    assert.deepEqual(userWrites(procs.at(-1)).map(write => write.message.content), ['after unseen']);
    sayClaudeDone(procs.at(-1), 'recovered');
    assert.equal((await queued).text, 'recovered');
    assert.equal(rt.state, 'idle');
  });
}

test('zero notification returns idle and releases queued stdin', async () => {
  const info = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => info.push(entry) } });
  const { logs } = collectEvents(rt);
  const done = [];
  rt.on('done', event => done.push(event));
  rt.start();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'c008-zero' });
  const queued = rt.send('after zero', { source: 'dm', caller: 'dm' });
  assert.equal(userWrites(procs[0]).length, 0);
  procs[0].say({ type: 'result', num_turns: 0, result: '', origin: { kind: 'task-notification' } });
  assert.equal(rt._backgroundTurn, null);
  assert.deepEqual(done, []);
  assert.deepEqual(logs.filter(event => event.source === 'background'), []);
  assert.ok(info.some(entry => /ignored Claude zero-turn empty notification/.test(entry.text)));
  assert.deepEqual(userWrites(procs[0]).map(write => write.message.content), ['after zero']);
  assert.equal(rt.currentJob.message, 'after zero');
  sayClaudeDone(procs[0], 'after zero answer');
  assert.equal((await queued).text, 'after zero answer');
  assert.equal(rt.state, 'idle');
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'c008-zero' });
  procs[0].say({ type: 'result', num_turns: 0, result: '', origin: { kind: 'task-notification' } });
  assert.equal(rt.state, 'idle');
  assert.equal(rt.readTurnSnapshot(), null);
  rt.destroy();
});

test('reserved and interjection turns keep their zero notification ending', async () => {
  for (const owner of ['reserved', 'interjection']) {
    const { rt, procs } = makeRuntime();
    const done = [];
    const { logs } = collectEvents(rt);
    rt.on('done', event => done.push(event));
    const initial = rt.send('initial', { source: 'dm', caller: 'dm' });
    procs[0].say({ type: 'system', subtype: 'init', session_id: 'c008-visible' });
    let interjected;
    if (owner === 'interjection') {
      procs[0].say({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'initial' }] } });
      interjected = rt.interject('follow up', { source: 'dm', caller: 'dm' });
      assert.equal(interjected.interjected, true);
    }
    if (owner === 'reserved') {
      procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'c008-task', run_id: 'c008-run', task_type: 'local_agent' }] });
      procs[0].say({ type: 'system', subtype: 'task_notification', task_id: 'c008-task', run_id: 'c008-run', status: 'completed', summary: 'done' });
    }
    sayClaudeDone(procs[0], 'initial answer');
    await initial;
    procs[0].say({ type: 'system', subtype: 'init', session_id: 'c008-visible' });
    const turnId = rt.readTurnSnapshot().id;
    if (interjected) {
      procs[0].say({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'follow up' }] } });
      await interjected;
    }
    const queued = rt.send('after visible', { source: 'dm', caller: 'dm' });
    procs[0].say({ type: 'result', num_turns: 0, result: '', origin: { kind: 'task-notification', runId: 'c008-run' } });
    assert.equal(done[1].turn.id, turnId);
    assert.equal(done[1].caller, owner === 'reserved' ? 'self-wake' : 'dm');
    assert.equal(logs.filter(event => event.kind === 'turn-end').length, 2);
    assert.equal(userWrites(procs[0]).at(-1).message.content, 'after visible');
    sayClaudeDone(procs[0], 'after visible answer');
    assert.equal((await queued).text, 'after visible answer');
    rt.destroy();
  }
});

test('a duplicate init cannot replace a running background turn', () => {
  const { rt, procs } = makeRuntime();
  const { logs } = collectEvents(rt);
  const done = [];
  rt.on('done', event => done.push(event));
  rt.start();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'c008-duplicate' });
  const turn = rt._backgroundTurn;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'c008-duplicate' });
  assert.equal(rt._backgroundTurn, turn);
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: 'before duplicate' }] } });
  const turnId = rt.readTurnSnapshot().id;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'c008-duplicate' });
  assert.equal(rt._backgroundTurn, turn);
  procs[0].say({ type: 'result', num_turns: 1, result: 'before duplicate' });
  assert.equal(done.length, 1);
  assert.equal(done[0].turn.id, turnId);
  assert.equal(done[0].caller, 'self-wake');
  assert.equal(logs.filter(event => event.kind === 'turn-start').length, 1);
  assert.equal(logs.filter(event => event.kind === 'turn-end').length, 1);
  rt.destroy();
});

test('recordings A and E do not warn about internal background events', () => {
  for (const recording of ['A', 'E']) {
    const lines = fs.readFileSync(path.join(__dirname, `fixtures/claude-background-stream/${recording}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
    const logs = [];
    const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
    rt.start();
    for (const event of lines) procs[0].say(event);
    const warnings = logs.filter(entry => entry.level === 'warn' && entry.text.includes('background task'));
    assert.deepEqual(warnings, [], `recording ${recording}`);
    rt.destroy();
  }
});

test('unknown task progress warns once without adding background work', () => {
  const logs = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  rt.start();
  const progress = { type: 'system', subtype: 'task_progress', task_id: 'unknown-task', description: 'working' };
  procs[0].say(progress);
  procs[0].say(progress);
  const warnings = logs.filter(entry => entry.level === 'warn' && entry.text.includes('background task'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /unknown-task.*background:progress/);
  assert.equal(rt.backgroundTaskCount(), 0);
  assert.equal(rt.readBackgroundTasks().tasks.some(task => task.taskId === 'unknown-task'), false);
  rt.destroy();
});

const foregroundBash = (subtype, extra = {}) => ({ type: 'system', subtype, task_id: 'fg-bash', run_id: 'fg-run', session_id: 'fg-session', ...extra });

test('a foreground Claude command finishing does not warn or enter the ledger', () => {
  const logs = [], events = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  rt.on('background-task', event => events.push(event));
  rt.start();
  procs[0].say(foregroundBash('task_started', { tool_use_id: 'toolu_fg', task_type: 'local_bash', description: 'sleep 12', is_backgrounded: false }));
  procs[0].say(foregroundBash('task_updated', { patch: { status: 'completed', end_time: 1793908519629 } }));
  procs[0].say(foregroundBash('task_notification', { tool_use_id: 'toolu_fg', status: 'completed', summary: 'done' }));
  assert.deepEqual(logs.filter(entry => entry.level === 'warn' && entry.text.includes('background task')), []);
  assert.equal(events.some(event => event.taskId === 'fg-bash'), false);
  assert.equal(rt.backgroundTaskCount(), 0);
  rt.destroy();
});

test('a foreground Claude command moved to the background is released by the snapshot and finishes', () => {
  const logs = [], events = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  rt.on('background-task', event => events.push(event));
  rt.start();
  procs[0].say(foregroundBash('task_started', { tool_use_id: 'toolu_fg', task_type: 'local_bash', description: 'sleep 12', is_backgrounded: false }));
  procs[0].say(foregroundBash('task_updated', { patch: { is_backgrounded: true } }));
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', session_id: 'fg-session',
    tasks: [{ task_id: 'fg-bash', run_id: 'fg-run', task_type: 'local_bash', description: 'sleep 12' }] });
  procs[0].say(foregroundBash('task_notification', { tool_use_id: 'toolu_fg', status: 'completed', summary: 'done' }));
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', session_id: 'fg-session', tasks: [] });
  const finished = events.filter(event => event.taskId === 'fg-bash' && event.action === 'finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'completed');
  assert.deepEqual(logs.filter(entry => entry.level === 'warn' && entry.text.includes('background task')), []);
  rt.destroy();
});

test('a foreground Claude command that only shows up in the snapshot still finishes without warnings', () => {
  const logs = [], events = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  rt.on('background-task', event => events.push(event));
  rt.start();
  procs[0].say(foregroundBash('task_started', { tool_use_id: 'toolu_fg', task_type: 'local_bash', description: 'sleep 12', is_backgrounded: false }));
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', session_id: 'fg-session',
    tasks: [{ task_id: 'fg-bash', run_id: 'fg-run', task_type: 'local_bash', description: 'sleep 12' }] });
  procs[0].say(foregroundBash('task_notification', { tool_use_id: 'toolu_fg', status: 'completed', summary: 'done' }));
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', session_id: 'fg-session', tasks: [] });
  assert.equal(events.filter(event => event.taskId === 'fg-bash' && event.action === 'finished').length, 1);
  assert.deepEqual(logs.filter(entry => entry.level === 'warn' && entry.text.includes('background task')), []);
  rt.destroy();
});

test('a Claude notification for a task never started still warns once', () => {
  const logs = [];
  const { rt, procs } = makeRuntime({}, { logbook: { append: entry => logs.push(entry) } });
  rt.start();
  procs[0].say(foregroundBash('task_notification', { task_id: 'never-started', status: 'completed', summary: 'done' }));
  const warnings = logs.filter(entry => entry.level === 'warn' && entry.text.includes('background task'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /never-started.*background:notification/);
  rt.destroy();
});

test('a home repeated-crash drop reports nothing by itself; the fresh session failing gets the report', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  t.after(() => rt.destroy());
  const reports = [], gaveUp = [];
  rt.on('start-retrying', event => reports.push(event));
  rt.on('gave-up', event => gaveUp.push(event));
  rt._sessionLedger.sessionId = 'sess-doomed';
  rt.start();
  for (let i = 0; i < 3; i++) {
    procs.at(-1).emit('close', 1);
    advanceScheduledRestart(t, rt);
  }
  assert.equal(rt.sessionId, null, 'the third exit drops the session');
  assert.equal(reports.length, 0, 'the drop itself is not a report');
  assert.equal(gaveUp.length, 0);
  assert.equal(procs.length, 4, 'the clean session was still started');
  procs.at(-1).emit('close', 1);
  assert.equal(reports.length, 1, 'the fresh-session attempt failing is reported once');
  assert.equal(reports[0].attempts, 4);
  assert.equal(gaveUp.length, 0, 'the home version keeps restarting');
});

test('the limited version does not stop at the drop either, then stops once when the fresh session fails', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime({}, { startFailureLimit: 3 });
  t.after(() => rt.destroy());
  const gaveUp = [];
  rt.on('gave-up', event => gaveUp.push(event));
  rt._sessionLedger.sessionId = 'sess-doomed';
  rt.start();
  for (let i = 0; i < 3; i++) {
    procs.at(-1).emit('close', 1);
    advanceScheduledRestart(t, rt);
  }
  assert.equal(rt.sessionId, null);
  assert.equal(gaveUp.length, 0, 'the drop is not a give-up');
  assert.equal(procs.length, 4, 'the clean session got its try');
  procs.at(-1).emit('close', 1);
  assert.equal(gaveUp.length, 1);
  assert.equal(rt.state, 'error');
  t.mock.timers.tick(60_000);
  assert.equal(procs.length, 4, 'and nothing restarts after it');
});

test('a window with no session to drop still reports at the third exit as today', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  t.after(() => rt.destroy());
  const reports = [];
  rt.on('start-retrying', event => reports.push(event));
  rt.start();
  for (let i = 0; i < 3; i++) {
    procs.at(-1).emit('close', 1);
    advanceScheduledRestart(t, rt);
  }
  assert.equal(reports.length, 1);
  assert.equal(reports[0].attempts, 3);
});

test('a fresh session that completes its handshake clears the streak without a report', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  t.after(() => rt.destroy());
  const reports = [];
  rt.on('start-retrying', event => reports.push(event));
  rt._sessionLedger.sessionId = 'sess-doomed';
  rt.start();
  for (let i = 0; i < 3; i++) {
    procs.at(-1).emit('close', 1);
    advanceScheduledRestart(t, rt);
  }
  procs.at(-1).say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  assert.equal(reports.length, 0);
  assert.equal(rt.sessionId, 'fresh-session');
});

test('home start failures report once at three but keep the original backoff through ten exits', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  t.after(() => rt.destroy());
  const reports = [], gaveUp = [];
  rt.on('start-retrying', event => reports.push(event));
  rt.on('gave-up', event => gaveUp.push(event));
  rt.start();
  for (let i = 0; i < 10; i++) {
    procs.at(-1).emit('close', 1);
    assert.equal(reports.length, i < 2 ? 0 : 1);
    assert.equal(rt.status().process.restartAttempt, i + 1);
    assert.equal(Date.parse(rt.status().process.nextRestartAt) - Date.now(), Math.min(2000 * 2 ** i, 30000));
    advanceScheduledRestart(t, rt);
  }
  assert.equal(procs.length, 11);
  assert.equal(gaveUp.length, 0);
  assert.equal(reports[0].attempts, 3);
});

test('a successful home handshake clears both the once marker and stderr before the next failure series', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  t.after(() => rt.destroy());
  const reports = [];
  rt.on('start-retrying', event => reports.push(event));
  rt.start();
  const exit = text => {
    if (text) procs.at(-1).stderr.write(text + '\n');
    procs.at(-1).emit('close', 1);
    advanceScheduledRestart(t, rt);
  };
  exit('before recovery'); exit('before recovery');
  procs.at(-1).say({ type: 'system', subtype: 'init', session_id: 'recovered-once' });
  procs.at(-1).stderr.write('healthy stderr must not enter an outage\n');
  exit(); exit('OLD-1'); exit('OLD-2');
  assert.equal(reports.length, 0, 'ready cleared two failures, and a post-ready exit was not counted');
  exit('OLD-3');
  assert.equal(reports.length, 1);
  procs.at(-1).say({ type: 'system', subtype: 'init', session_id: 'recovered-twice' });
  exit(); exit('NEW-1'); exit(); exit();
  assert.equal(reports.length, 2);
  assert.deepEqual(reports[1].stderr, ['NEW-1']);
});

test('pre-ready stderr arriving after an exit remains in the same home failure tail', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { rt, procs } = makeRuntime();
  t.after(() => rt.destroy());
  const reports = [];
  rt.on('start-retrying', event => reports.push(event));
  rt.start();
  procs[0].stderr.write('warning across ');
  procs[0].stderr.write('chunks\n\n');
  procs[0].emit('close', 1);
  procs[0].stderr.write('Error: after the exit');
  advanceScheduledRestart(t, rt);
  procs[1].emit('close', 1); advanceScheduledRestart(t, rt);
  procs[2].emit('close', 1);
  assert.deepEqual(reports[0].stderr, ['warning across chunks', 'Error: after the exit']);
});

for (const startFailureLimit of [0, 3]) {
  test(`start failure stderr is redacted and capped before the shared report, limit=${startFailureLimit}`, t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const { rt, procs } = makeRuntime({}, { startFailureLimit });
    t.after(() => rt.destroy());
    const reports = [];
    require('../src/lib/gave-up-report')({ manager: rt, report: (agent, message, options) => reports.push({ agent, message, options }) });
    rt.start();
    for (let i = 0; i < 3; i++) {
      if (i === 0) procs[i].stderr.write('discard this old line\n');
      if (i === 1) procs[i].stderr.write(`Bearer fake-secret ${'a'.repeat(40)} sk-fake-only ${os.homedir()}/project @repair\n`);
      if (i === 2) procs[i].stderr.write('鼠'.repeat(230) + '\n\n');
      procs[i].emit('close', 1);
      if (i < 2) advanceScheduledRestart(t, rt);
    }
    assert.equal(reports.length, 1, 'a generic failure must not send both stopped and retrying reports');
    const message = reports[0].message;
    assert.ok(message.includes('Bearer *** *** *** ~/project ＠repair'));
    assert.ok(!message.includes('fake-secret') && !message.includes('a'.repeat(40)) && !message.includes(os.homedir()));
    assert.ok(!message.includes('discard this old line'));
    assert.equal(Array.from(message.split('stderr：\n')[1].split('\n')[1]).length, 200);
    assert.equal(reports[0].options.eventName, startFailureLimit ? '起不来、停下了' : '起不来、还在重起');
  });
}

for (const action of ['wake', 'restart', 'stop']) {
  test(`home ${action} resets attempts but not the outage report or stderr`, t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const { rt, procs } = makeRuntime();
    t.after(() => rt.destroy());
    const reports = [];
    rt.on('start-retrying', event => reports.push(event));
    rt.start();
    for (let i = 0; i < 2; i++) {
      procs.at(-1).stderr.write('same outage\n'); procs.at(-1).emit('close', 1);
      if (i < 1) advanceScheduledRestart(t, rt);
    }
    rt[action]();
    if (action === 'stop') rt.start();
    for (let i = 0; i < 3; i++) {
      procs.at(-1).emit('close', 1);
      assert.equal(reports.length, i < 2 ? 0 : 1, 'attempts restarted at zero');
      if (i < 2) advanceScheduledRestart(t, rt);
    }
    assert.deepEqual(reports[0].stderr, ['same outage', 'same outage']);
    rt[action]();
    if (action === 'stop') rt.start();
    for (let i = 0; i < 3; i++) {
      procs.at(-1).emit('close', 1);
      if (i < 2) advanceScheduledRestart(t, rt);
    }
    assert.equal(reports.length, 1);
  });
}

test('home prompt-build failure reports once without scheduling a restart', async t => {
  const { rt } = makeRuntime();
  t.after(() => rt.destroy());
  const reports = [];
  require('../src/lib/gave-up-report')({ manager: rt, report: (agent, message) => reports.push(message) });
  breakSpawnArgs(rt);
  await assert.rejects(rt.send('broken prompt'), /prompt/);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /起进程前没准备好/);
  assert.match(reports[0], /stderr：\n没有输出/);
  assert.equal(rt.status().process.nextRestartAt, undefined);
  rt.wake();
  assert.equal(reports.length, 1);
});

test('the wash round may read its skill file and recall its own wash directories without a card', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-round-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = washDirectories(root, 'test-agent');
  for (const directory of [dirs.handoff, dirs.compact]) fs.mkdirSync(directory, { recursive: true });
  const skillsDir = path.join(root, 'app', 'kit', 'seat', 'skills');
  const skill = path.join(skillsDir, 'mousecrew-compact-companion', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, 'the skill');
  const other = path.join(root, 'other.md');
  fs.writeFileSync(other, 'x');
  const handoffFile = path.join(dirs.handoff, '2026-11-13T01-00-00-000Z.md');
  fs.writeFileSync(handoffFile, 'the handoff');
  const washTurn = { id: 'w', opts: { caller: 'wash', handoffSkill: skill } };
  const openingTurn = { id: 'o', opts: { caller: 'wash' } };
  const dmTurn = { id: 'd', opts: { caller: 'dm' } };

  // Runs the real _requestApproval against a stand-in runtime state: 'allow' means
  // the runner answered for free; a card means the human still gets asked.
  const judge = (signal, turn, overrides = {}) => {
    const answers = [];
    const cards = [];
    const fake = {
      proc: { stdin: true },
      runner: { respondApproval: (_proc, approval, decision) => answers.push({ approval, decision }) },
      sessionApprovals: new Set(),
      pendingApprovals: new Map(),
      cfg: { id: 'test-agent', workDir: root, permissions: 'ask', ...overrides },
      _activeTurn: () => turn,
      _askingProcessUnderNever: AgentRuntime.prototype._askingProcessUnderNever,
      _approvalKey: AgentRuntime.prototype._approvalKey,
      _publicApproval: AgentRuntime.prototype._publicApproval,
      name: 'test-agent',
      turnWatchdogs: { pause() { cards.push('pause'); } },
      _recordActivity(phase) { cards.push(`activity:${phase}`); },
      _setState(state) { cards.push(`state:${state}`); },
      emit() {},
    };
    AgentRuntime.prototype._requestApproval.call(fake, signal);
    return answers.length === 1 && answers[0].decision === 'allow' && cards.length === 0;
  };
  const read = (turn, filePath) => judge({
    type: 'approval', requestId: 'r-1', tool: 'Read', title: 'Read', source: 'builtin',
    input: JSON.stringify({ file_path: filePath }), protocol: { input: { file_path: filePath } },
  }, turn);
  const bash = (turn, command) => judge({
    type: 'approval', requestId: 'r-2', tool: 'Bash', title: 'Bash', source: 'builtin',
    input: JSON.stringify({ command }), protocol: { input: { command } },
  }, turn);

  assert.equal(read(washTurn, skill), true, 'the handoff skill file itself');
  assert.equal(read(washTurn, other), false, 'any other file still asks');
  // Two compactKind skill files side by side in ONE skills/ directory: the other one
  // asks even though it has the same name and the same parent.
  const sibling = path.join(skillsDir, 'mousecrew-compact-work', 'SKILL.md');
  fs.mkdirSync(path.dirname(sibling), { recursive: true });
  fs.writeFileSync(sibling, 'the other compactKind skill');
  assert.equal(read(washTurn, sibling), false, 'another compactKind’s skill file still asks');
  const sameLevel = path.join(skillsDir, 'SKILL.md');
  fs.writeFileSync(sameLevel, 'a skill file right beside the other ones');
  assert.equal(read(washTurn, sameLevel), false, 'a SKILL.md in the same skills directory still asks');
  const beside = path.join(path.dirname(skill), 'NOTES.md');
  fs.writeFileSync(beside, 'a file in the skill’s own directory');
  assert.equal(read(washTurn, beside), false, 'another file in the skill’s own directory still asks');
  assert.equal(read(washTurn, `${skill}.bak`), false, 'a file beside the skill still asks');
  assert.equal(read(washTurn, path.join(dirs.handoff, 'h.md')), false, 'an unrelated read still asks');
  assert.equal(read(washTurn, '~/SKILL.md'), false, 'a `~` path still asks');
  assert.equal(read(washTurn, 'kit/seat/skills/mousecrew-compact-companion/SKILL.md'), false,
    'a relative path still asks');
  fs.symlinkSync(skill, path.join(root, 'skill-link.md'));
  const linkRead = judge({
    type: 'approval', requestId: 'r-3', tool: 'Read', title: 'Read', source: 'builtin',
    input: '{}', protocol: { input: { file_path: path.join(root, 'skill-link.md') } },
  }, washTurn);
  assert.equal(linkRead, true, 'a symlink that resolves to the skill file is the skill file');
  fs.symlinkSync(other, path.join(root, 'skill-out-link.md'));
  assert.equal(read(washTurn, path.join(root, 'skill-out-link.md')), false,
    'a symlink that only looks like the skill still asks');

  // A path spliced into a bash command has to look the way bash will read it: on Windows
  // the native `D:\…` spelling loses its backslashes to bash escapes, so the command really
  // names a different place. The assertions stay as they were; only the spelling changes.
  const inCommand = value => value.replace(/\\/g, '/');
  assert.equal(bash(washTurn, `mousecrew-recall 写交接 ${inCommand(dirs.handoff)}`), true, 'recall of the wash handoff dir');
  assert.equal(bash(washTurn, `mousecrew-recall 口令 ${inCommand(handoffFile)}`), true, 'recall of one handoff file');
  assert.equal(bash(washTurn, 'mousecrew-recall 口令 .mousecrew/handoff'), true, 'the relative form the manual teaches');
  assert.equal(bash(washTurn, 'mousecrew-recall --open 2 口令 .mousecrew/compact'), true, 'options before the term');
  // A real key outside the workspace, given by absolute path (no `~`): only the path
  // check can stop this one (预验第2轮 #10559②).
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-home-'));
  const sshKey = path.join(fakeHome, '.ssh', 'id_ed25519');
  fs.mkdirSync(path.dirname(sshKey), { recursive: true });
  fs.writeFileSync(sshKey, 'key');
  assert.equal(bash(washTurn, `mousecrew-recall 口令 ${inCommand(sshKey)}`), false,
    'a real key outside the workspace by absolute path asks');
  assert.equal(bash(washTurn, `mousecrew-recall 口令 ${inCommand(washDirectories(root, 'someone-else').handoff)}`), true,
    'another window under the same parents is inside them (C-005)');
  assert.equal(bash(washTurn, 'mousecrew-recall 口令 ~/.ssh/id_rsa'), false, 'recall outside the wash dirs asks');
  assert.equal(bash(washTurn, 'mousecrew-recall 口令;rm -rf /tmp/x'), false, 'a second command asks');
  assert.equal(bash(washTurn, `mousecrew-recall 口令 ${'a'.repeat(1200)}`), false,
    'a recall long enough to be clipped on a card still asks');
  assert.equal(read(washTurn, path.join(root, 'missing-SKILL.md')), false,
    'a skill path that cannot be resolved asks');
  assert.equal(read(washTurn, `${path.dirname(skill)}/../${path.basename(path.dirname(skill))}/SKILL.md`), false,
    'a literal `..` in the skill path asks, even though it lands back on the skill');
  const looping = path.join(root, 'loop-link.md');
  fs.symlinkSync('loop-link.md', looping);
  assert.equal(read(washTurn, looping), false, 'a looping symlink asks');
  const locked = path.join(root, 'locked-skill-dir');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'SKILL.md'), 'x');
  if (process.getuid?.() !== 0) {
    fs.chmodSync(locked, 0o000);
    try {
      assert.equal(read(washTurn, path.join(locked, 'SKILL.md')), false,
        'a skill path behind an unreadable directory asks');
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  }
  assert.equal(read(null, skill), false, 'once the round is over the same read asks again');
  assert.equal(bash(null, 'mousecrew-recall 口令 .mousecrew/handoff'), false,
    'once the round is over the same recall asks again');

  assert.equal(bash(washTurn, 'mkdir -p x'), false, 'other commands are unchanged');

  // The opening message’s own round carries caller 'wash' but no skill path: it is
  // a different round and gets nothing for free (contract C-001 / 要交 6).
  assert.equal(read(openingTurn, skill), false, 'the opening round’s read still asks');
  assert.equal(bash(openingTurn, `mousecrew-recall 口令 ${dirs.handoff}`), false,
    'the opening round’s recall still asks');
  assert.equal(read(dmTurn, skill), false, 'an ordinary turn still asks');
  assert.equal(bash(dmTurn, 'mousecrew-recall 口令 .mousecrew/handoff'), false,
    'an ordinary turn’s recall still asks');

  // Pi's extension marks a recall it judged allowed; the host only honours the mark
  // on the handoff round, and only when the tool is the bash tool it judged.
  const piSignal = (turn, extra) => judge({
    type: 'approval', requestId: 'r-4', tool: 'bash', title: 'Run shell command', source: 'builtin',
    input: '{}', protocol: { method: 'select', options: ['Allow once'] }, ...extra,
  }, turn);
  assert.equal(piSignal(washTurn, { washRecall: true }), true, 'a marked recall on the handoff round');
  assert.equal(piSignal(openingTurn, { washRecall: true }), false, 'the same mark on the opening round');
  assert.equal(piSignal(washTurn, {}), false, 'an unmarked bash call still asks');
});

test('a real Claude process on the handoff round is answered for free, and cards elsewhere', async () => {
  const { rt, procs, dir } = makeRuntime();
  const cards = [], flows = [];
  rt.on('approval', value => cards.push(value));
  rt.on('flow', value => flows.push(value));
  const skill = path.join(dir, 'kit', 'seat', 'skills', 'mousecrew-compact-companion', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, 'the skill');
  fs.mkdirSync(path.join(dir, '.mousecrew', 'handoff', 'tester'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.mousecrew', 'compact', 'tester'), { recursive: true });
  rt.start();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const askClaude = async (requestId, tool_name, input) => {
    procs[0].say({
      type: 'control_request', request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name, display_name: tool_name, input },
    });
    await tick();
  };
  const answers = () => procs[0].written.map(line => JSON.parse(line))
    .filter(value => value.type === 'control_response')
    .map(value => ({ id: value.response.request_id, ...value.response.response }));

  const wash = rt.send('write the handoff', {
    source: 'background', showReply: false, caller: 'wash', handoffSkill: skill,
  });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'session-1' });
  await tick();

  await askClaude('r-skill', 'Read', { file_path: skill });
  await askClaude('r-recall', 'Bash', { command: 'mousecrew-recall 写交接 .mousecrew/handoff .mousecrew/compact' });
  assert.deepEqual(cards, [], 'the handoff round’s two allowed calls never reach a card');
  assert.deepEqual(answers().map(value => [value.id, value.behavior]), [
    ['r-skill', 'allow'], ['r-recall', 'allow'],
  ], 'the backend answered both for free');

  await askClaude('r-other', 'Read', { file_path: path.join(dir, 'notes.md') });
  await askClaude('r-semicolon', 'Bash', { command: 'mousecrew-recall 口令; say pwned' });
  assert.deepEqual(cards.map(value => value.requestId), ['r-other', 'r-semicolon'],
    'anything else on the same round still asks');
  rt.answerApproval('r-other', 'deny');
  rt.answerApproval('r-semicolon', 'deny');
  procs[0].say({ type: 'result', result: 'ok', session_id: 'session-1' });
  await wash;
  assert.equal(flows.some(value => value.showInConversation === true), false,
    'a handoff round (showReply: false) still never enters the conversation');

  const ordinary = rt.send('talk to her', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'session-1' });
  await tick();
  await askClaude('r-plain', 'Read', { file_path: skill });
  await askClaude('r-plain-recall', 'Bash', { command: 'mousecrew-recall 口令 .mousecrew/handoff' });
  assert.deepEqual(cards.map(value => value.requestId),
    ['r-other', 'r-semicolon', 'r-plain', 'r-plain-recall'],
    'an ordinary turn still asks for the same two calls');
  rt.answerApproval('r-plain', 'deny');
  rt.answerApproval('r-plain-recall', 'deny');
  procs[0].say({ type: 'result', result: 'ok', session_id: 'session-1' });
  await ordinary;

  // A handoff round that is cut off (timeout, stop, process restart) leaves nothing
  // behind: the next round's same two calls ask the human again.
  const interrupted = rt.send('write the handoff', {
    source: 'background', showReply: false, caller: 'wash', handoffSkill: skill,
  });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'session-1' });
  await tick();
  assert.deepEqual(rt.abort(), { ok: true });
  procs[0].say({ type: 'result', result: 'aborted', session_id: 'session-1' });
  await interrupted.catch(() => {});
  const after = rt.send('talk to her', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'session-1' });
  await tick();
  await askClaude('r-after-read', 'Read', { file_path: skill });
  await askClaude('r-after-recall', 'Bash', { command: 'mousecrew-recall 口令 .mousecrew/handoff' });
  assert.deepEqual(cards.map(value => value.requestId).slice(-2), ['r-after-read', 'r-after-recall'],
    'the round after an interrupted handoff asks for the same two calls');
  rt.answerApproval('r-after-read', 'deny');
  rt.answerApproval('r-after-recall', 'deny');
  procs[0].say({ type: 'result', result: 'ok', session_id: 'session-1' });
  await after.catch(() => {});
  rt.destroy();
});

test('a handoff round cut off by the no-output watchdog leaves nothing for the next round', async t => {
  // 这里等的是产品 unref 过的看门狗/硬顶定时器：Windows 上事件循环会先空掉，测试被收成取消。
  const held = setInterval(() => {}, 1000);
  t.after(() => clearInterval(held));
  const { rt, procs } = makeRuntime({ turnIdleMs: 40 });
  const cards = [];
  rt.on('approval', value => cards.push(value));
  const skill = path.join(rt.cfg.workDir, 'kit', 'seat', 'skills', 'mousecrew-compact-companion', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, 'the skill');
  rt.start();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const wash = rt.send('write the handoff', {
    source: 'background', showReply: false, caller: 'wash', handoffSkill: skill,
  });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'session-1' });
  await assert.rejects(wash, /no output for 0min/);
  assert.equal(procs[0].killed, true, 'the watchdog killed the brain mid-write');

  const after = rt.send('talk to her', { source: 'dm' });
  for (let waited = 0; waited < 400 && procs.length < 2; waited += 1) await new Promise(r => setTimeout(r, 20));
  const restarted = procs[procs.length - 1];
  restarted.say({ type: 'system', subtype: 'init', session_id: 'session-2' });
  await tick();
  const ask = async (requestId, tool_name, input) => {
    restarted.say({ type: 'control_request', request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name, display_name: tool_name, input } });
    await tick();
  };
  await ask('r-timeout-read', 'Read', { file_path: skill });
  await ask('r-timeout-recall', 'Bash', { command: 'mousecrew-recall 口令 .mousecrew/handoff' });
  assert.deepEqual(cards.map(value => value.requestId), ['r-timeout-read', 'r-timeout-recall'],
    'the round after a timed-out handoff asks for the same two calls');
  rt.answerApproval('r-timeout-read', 'deny');
  rt.answerApproval('r-timeout-recall', 'deny');
  restarted.say({ type: 'result', result: 'ok', session_id: 'session-2' });
  await after;
  rt.destroy();
});

test('a handoff round whose replay also dies leaves nothing for the next round', async t => {
  // 这里等的是产品 unref 过的看门狗/硬顶定时器：Windows 上事件循环会先空掉，测试被收成取消。
  const held = setInterval(() => {}, 1000);
  t.after(() => clearInterval(held));
  const { rt, procs } = makeRuntime();
  const cards = [];
  rt.on('approval', value => cards.push(value));
  const skill = path.join(rt.cfg.workDir, 'kit', 'seat', 'skills', 'mousecrew-compact-companion', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, 'the skill');
  rt.start();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const wash = rt.send('write the handoff', {
    source: 'background', showReply: false, caller: 'wash', handoffSkill: skill,
  });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'session-1' });
  await tick();
  procs[0].emit('close', 1);
  rt.wake();
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'session-1' });
  await tick();
  procs[1].emit('close', 1);
  await assert.rejects(wash, /process exited|exited/);

  const priorProcesses = procs.length;
  const after = rt.send('talk to her', { source: 'dm' });
  for (let waited = 0; waited < 400 && procs.length <= priorProcesses; waited += 1) await new Promise(r => setTimeout(r, 20));
  const restarted = procs[procs.length - 1];
  restarted.say({ type: 'system', subtype: 'init', session_id: 'session-2' });
  await tick();
  const ask = async (requestId, tool_name, input) => {
    restarted.say({ type: 'control_request', request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name, display_name: tool_name, input } });
    await tick();
  };
  await ask('r-dead-read', 'Read', { file_path: skill });
  await ask('r-dead-recall', 'Bash', { command: 'mousecrew-recall 口令 .mousecrew/handoff' });
  assert.deepEqual(cards.map(value => value.requestId), ['r-dead-read', 'r-dead-recall'],
    'the round after a handoff round that died asks for the same two calls');
  rt.answerApproval('r-dead-read', 'deny');
  rt.answerApproval('r-dead-recall', 'deny');
  restarted.say({ type: 'result', result: 'ok', session_id: 'session-2' });
  await after;
  rt.destroy();
});

test('the real writeHandoff path hands the skill through to the runtime (C-007①)', async t => {
  // 这里等的是产品 unref 过的看门狗/硬顶定时器：Windows 上事件循环会先空掉，测试被收成取消。
  const held = setInterval(() => {}, 1000);
  t.after(() => clearInterval(held));
  const { rt, procs, dir } = makeRuntime();
  const cards = [];
  rt.on('approval', value => cards.push(value));
  const skill = path.join(dir, 'kit', 'seat', 'skills', 'mousecrew-compact-companion', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, 'the skill');
  const handoffPath = path.join(dir, '.mousecrew', 'handoff', 'tester', 'written.md');
  const manager = {
    get: () => rt.cfg, runtime: () => rt, emit: () => {}, recordOrder: () => {},
    sendBackgroundMessage: (id, message, options) => sendBackgroundMessage(manager, id, message, options),
  };
  rt.start();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const startedAt = Date.now() - 1000;
  const write = writeHandoff(manager, 'tester', {
    fsImpl: fs,
    deadline: Date.now() + 10_000,
    progress: () => {},
    request: { startedAt, handoffPath, skillPath: skill,
      prompt: '写一份交接：现在做到哪了。写完就好，不用再回复别的。' },
  });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'session-1' });
  await tick();
  assert.equal(userWrites(procs[0]).at(-1).message.content.includes('现在做到哪了'), true,
    'the write prompt reached the brain through sendBackgroundMessage');
  procs[0].say({ type: 'control_request', request_id: 'r-write-skill',
    request: { subtype: 'can_use_tool', tool_name: 'Read', display_name: 'Read', input: { file_path: skill } } });
  await tick();
  assert.deepEqual(cards, [], 'reading the handoff skill on that round never reaches a card');
  assert.deepEqual(procs[0].written.map(line => JSON.parse(line))
    .filter(value => value.type === 'control_response')
    .map(value => [value.response.request_id, value.response.response.behavior]), [['r-write-skill', 'allow']],
  'the backend answered it for free');
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  fs.writeFileSync(handoffPath, '做到了这里。');
  procs[0].say({ type: 'result', result: 'ok', session_id: 'session-1' });
  assert.equal((await write).trim(), '做到了这里。', 'the written handoff came back through the same path');
  rt.destroy();
});

test('a real Pi process on the handoff round is answered for free through the marked recall', async t => {
  // 这里等的是产品 unref 过的看门狗/硬顶定时器：Windows 上事件循环会先空掉，测试被收成取消。
  const held = setInterval(() => {}, 1000);
  t.after(() => clearInterval(held));
  const { rt, procs } = makeRuntime({
    runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const cards = [];
  rt.on('approval', value => cards.push(value));
  rt.start();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-wash-round', isStreaming: false },
  });
  await tick();
  const askPi = async (id, command, washRecall) => {
    procs[0].say({
      type: 'extension_ui_request', id, method: 'select',
      title: JSON.stringify({
        type: 'mousecrew_approval', source: 'builtin', tool: 'bash', title: 'Run shell command',
        input: JSON.stringify({ command }), ...(washRecall ? { washRecall: true } : {}),
      }),
      options: ['Allow once', 'Allow for session', 'Deny'],
    });
    await tick();
  };
  const answers = () => procs[0].written.map(line => JSON.parse(line))
    .filter(value => value.type === 'extension_ui_response')
    .map(value => [value.id, value.value]);

  const wash = rt.send('write the handoff', {
    source: 'background', showReply: false, caller: 'wash', handoffSkill: '/app/skills/SKILL.md',
  });
  piAnswersAndStarts(procs[0]);
  await tick();
  await askPi('p-recall', 'mousecrew-recall 口令 .mousecrew/handoff', true);
  await askPi('p-unmarked', 'mousecrew-recall 口令 .mousecrew/handoff', false);
  assert.deepEqual(cards.map(value => value.requestId), ['p-unmarked'],
    'only the marked recall is answered without a card');
  assert.deepEqual(answers(), [['p-recall', 'Allow once']], 'the wait was answered from the backend');
  rt.answerApproval('p-unmarked', 'deny');
  procs[0].say({ type: 'agent_settled' });
  await wash;
  rt.destroy();
});

test('a used self-written block applies compact thread logging; turn:end refreshes the roster', async (t) => {
  const calls = { refresh: 0, apply: [] };
  const options = {
    runner: 'pi', turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  };
  const { rt, procs } = makeRuntime(options, {
    compactThreads: {
      refresh() { calls.refresh += 1; },
      apply(arg) { calls.apply.push(arg); },
    },
  });
  const work = rt.send('go', { source: 'background', showReply: false });
  assert.equal(calls.refresh, 1, 'send refreshes the roster first');
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-x', isStreaming: false },
  });
  procs[0].say({ type: 'turn_end' });
  assert.equal(calls.refresh, 2, 'turn end refreshes again');
  procs[0].say({ type: 'compaction_start', reason: 'threshold' });
  procs[0].say({
    type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
    result: {
      tokensBefore: 250_000, estimatedTokensAfter: 42_000,
      details: { mousecrewSelfCompaction: { file: '/tmp/b.md', threadNames: ['线甲'] } },
    },
  });
  assert.deepEqual(calls.apply, [{ compactFile: '/tmp/b.md', threadNames: ['线甲'] }]);
  procs[0].say({ type: 'response', command: 'get_session_stats', success: true, data: {} });
  // 中止的压缩不动名单；pi 自己压的也不动。
  procs[0].say({ type: 'compaction_end', reason: 'manual', aborted: true, result: null });
  assert.equal(calls.apply.length, 1);
  procs[0].say({ type: 'agent_settled' });
  await work.catch(() => {});
  rt.destroy();
});

test('a stop before the queued sentence reaches Claude Code reports it undelivered and never sends it twice', async () => {
  const { rt, procs } = makeRuntime();
  const hidden = rt.send('shell report', { source: 'background', caller: 'order:wake', showReply: false });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'shell report' }] } });
  await new Promise(resolve => setImmediate(resolve));

  // 她那一句：看不见的后台轮不收插话，进壳子自己的队
  const queued = rt.send('她那句', { source: 'dm', caller: 'dm' });
  assert.equal(rt.queue.length, 1);
  const writes = () => userWrites(procs[0]).filter(line => JSON.stringify(line).includes('她那句')).length;

  rt.abort();
  procs[0].say({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', num_turns: 3 });
  await new Promise(resolve => setImmediate(resolve));
  await hidden;
  assert.equal(writes(), 1, 'the queued sentence opens the next turn exactly once');

  rt.abort();
  procs[0].say({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', num_turns: 0 });
  const result = await queued;
  assert.equal(result.openerUndelivered, true);
  assert.equal(rt.queue.length, 0, 'nothing is put back in the queue');
  assert.equal(writes(), 1, 'the stop does not write the sentence a second time');
  rt.destroy();
});

test('an App-group interjection in the stopped turn is not reported as an undelivered opener', async () => {
  const { rt, procs } = makeRuntime();
  const statuses = [];
  const turn = rt.send('use tools');
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'use tools' }] } });
  await new Promise(resolve => setImmediate(resolve));

  const interjected = rt.interject('群话', {
    source: 'app-group', caller: 'group:app', onInterjectionStatus: status => statuses.push(status),
  });
  assert.ok(interjected, 'the App group may join this turn');
  rt.abort();
  procs[0].say({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', num_turns: 2 });
  const result = await turn;
  assert.equal(result.openerUndelivered, undefined);
  assert.deepEqual(statuses, [], 'the interjection path keeps its own settlement');
  rt.destroy();
});

