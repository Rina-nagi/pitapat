const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const CommandProcesses = require('./command-processes');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const HookHost = require('../kit/core/hooks/HookHost');
const WorkspaceHooks = require('../src/lib/workspace-hooks');
const ShellGroup = require('../kit/core/background/ShellGroup');
const withoutWindowAccess = require('../kit/core/background/withoutWindowAccess');
const { quote, toShellPath } = require('./agent-shell');

function fakeProcess() {
  const proc = new EventEmitter();
  proc.pid = 999999;
  proc.stdin = { writable: true, end() {} };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => proc.emit('close', null, 'SIGTERM');
  return proc;
}

function runtime(root, shellSpawn, runner = 'pi') {
  return new AgentRuntime({
    id: 'shell-window', transport: 'local', runner, workDir: root,
    pi: runner === 'pi' ? { env: { PATH: '/custom/bin', PI_SECRET: 'ok' } } : undefined,
    claudeHome: root,
  }, { dataDir: root, shellSpawn });
}

function drainFixture(root, result, opts, { write = null } = {}) {
  const rt = runtime(root, () => fakeProcess());
  const writes = [];
  rt.runner = {
    persistent: true,
    write: write || ((_proc, text, _images, onPromptWritten) => { writes.push(text); onPromptWritten?.(); }),
  };
  rt.proc = {};
  rt.state = 'idle';
  rt._sessionLedger.localSessionId = 'fixture-session';
  rt._pendingShellResults = [{ ...result, localSessionId: result.localSessionId || rt.localSessionId }];
  return { rt, writes, opts };
}

async function releaseTurn(rt, promise) {
  const job = rt.currentJob;
  if (job) {
    rt._handleSignal({ type: 'prompt:accepted' });
    job.resolve({ text: '' });
    rt.currentJob = null;
    rt._finishTurnState();
  }
  await promise;
}

test('runtime owns one shell, sanitizes its environment, and records the completion session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let options;
  const proc = fakeProcess();
  const rt = runtime(root, (_command, _args, given) => { options = given; return proc; });
  t.after(() => rt.destroy());
  const done = new Promise(resolve => rt.once('shell:done', resolve));
  const started = rt.startShell('printf hello');
  assert.equal(started.command, 'printf hello');
  assert.equal(options.cwd, root);
  assert.equal(options.detached, process.platform !== 'win32');
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(options.env.PI_SECRET, 'ok');
  for (const key of ['MOUSECREW_CONFIG', 'MOUSECREW_TOKEN', 'MOUSECREW_URL', 'PI_MCP_CONFIG_MODE']) {
    assert.equal(options.env[key], undefined, key);
  }
  assert.equal(Object.keys(options.env).some(key => key.startsWith('MOUSECREW_RECALL_')), false);
  proc.stdout.write('hello\n');
  proc.emit('close', 0);
  const result = await done;
  assert.equal(result.exitCode, 0);
  assert.equal(result.localSessionId, rt.localSessionId);
  assert.equal(rt.status().shell, null);
  const job = { opts: { caller: 'dm' } };
  const briefing = rt._shellBriefing(job);
  assert.match(briefing, /Ran `printf hello`/);
  assert.equal(rt._pendingShellResults.length, 1);
  rt._consumeTurnPrefixes(job, {});
  rt._consumeTurnPrefixes(job, {});
  assert.equal(rt._pendingShellResults.length, 0);
});

test('runtime strips real parent and Pi access names before shell spawn', async t => {
  for (const source of ['parent', 'Pi']) await t.test(source, async t => {
    const { root } = temporaryRoot(t);
    const access = { MOUSECREW_CONFIG: 'sentinel', MOUSECREW_TOKEN: 'sentinel', MOUSECREW_URL: 'sentinel',
      PI_MCP_CONFIG_MODE: 'sentinel', MOUSECREW_RECALL_ANYTHING: 'sentinel',
      mousecrew_token: 'sentinel', Mousecrew_Recall_Home: 'sentinel', pi_mcp_config_mode: 'sentinel' };
    const previous = [...Object.keys(access), 'PARENT_SECRET'].map(key => [key, process.env[key]]);
    t.after(() => { for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    } });
    for (const key of Object.keys(access)) delete process.env[key];
    Object.assign(process.env, source === 'parent' ? access : {}, { PARENT_SECRET: 'parent-kept' });
    const piEnv = { ...(source === 'Pi' ? access : {}), PI_SECRET: 'kept' };
    for (const key of Object.keys(access)) {
      assert.equal(process.env[key], source === 'parent' ? 'sentinel' : undefined, key);
      assert.equal(piEnv[key], source === 'Pi' ? 'sentinel' : undefined, key);
    }
    let options;
    const proc = fakeProcess();
    const rt = new AgentRuntime({ id: 'shell-access', transport: 'local', runner: 'pi', workDir: root,
      pi: { env: piEnv } }, { dataDir: root,
      shellSpawn: (_command, _args, given) => { options = given; return proc; } });
    t.after(() => rt.destroy());
    const done = new Promise(resolve => rt.once('shell:done', resolve));
    rt.startShell('printf test');
    assert.equal(options.env.PARENT_SECRET, 'parent-kept');
    assert.equal(options.env.PI_SECRET, 'kept');
    const names = Object.keys(access).map(key => key.toUpperCase());
    assert.deepEqual(Object.keys(options.env).filter(key => names.includes(key.toUpperCase())), []);
    proc.stdout.end();
    proc.stderr.end();
    proc.emit('close', 0);
    await done;
  });
});

test('HookHost real script receives sanitized environment through ShellGroup', async t => {
  const { root } = temporaryRoot(t);
  const file = path.join(root, 'environment.cjs');
  const resultFile = path.join(root, 'environment.json');
  fs.writeFileSync(file, `require('node:fs').writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(Object.keys(process.env)));`);
  const command = [process.execPath, file].map(value => quote(toShellPath(value))).join(' ');
  fs.mkdirSync(path.join(root, '.agents'));
  fs.writeFileSync(path.join(root, '.agents', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } }));
  const input = { ...process.env, MOUSECREW_CONFIG: 'sentinel', MOUSECREW_TOKEN: 'sentinel', MOUSECREW_URL: 'sentinel',
    PI_MCP_CONFIG_MODE: 'sentinel', MOUSECREW_RECALL_ANYTHING: 'sentinel' };
  const names = ['MOUSECREW_CONFIG', 'MOUSECREW_TOKEN', 'MOUSECREW_URL', 'PI_MCP_CONFIG_MODE', 'MOUSECREW_RECALL_ANYTHING'];
  assert.ok(names.every(name => Object.hasOwn(input, name)));
  const host = new HookHost({ ...new WorkspaceHooks(root, 'access-window').prepare(), workDir: root,
    env: withoutWindowAccess(input),
    startGroup: (text, options) => ShellGroup.start(text, { ...options, stdio: 'pipe', directory: root }),
    stopGroup: group => group.stop() });
  assert.equal((await host.run({ hook_event_name: 'SessionStart' })).decision, 'allow');
  const actual = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.deepEqual(actual.filter(name => names.includes(name.toUpperCase())), []);
  assert.ok(actual.some(name => name.toUpperCase() === 'PATH'));
  assert.ok(actual.includes('CLAUDE_PROJECT_DIR'));
});

test('shell results wait through non-DM work and are dropped after a session switch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-runtime-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proc = fakeProcess();
  const rt = runtime(root, () => proc);
  t.after(() => rt.destroy());
  const done = new Promise(resolve => rt.once('shell:done', resolve));
  rt.startShell('printf old');
  proc.stdout.write('old');
  proc.emit('close', 0);
  await done;
  const previous = rt.localSessionId;
  rt._sessionLedger._beginLocalSession();
  rt._saveSession();
  assert.notEqual(rt.localSessionId, previous);
  assert.equal(rt._shellBriefing({ opts: { caller: 'group' } }), null);
  assert.equal(rt._pendingShellResults.length, 1);
  const job = { opts: { caller: 'dm' } };
  assert.equal(rt._shellBriefing(job), null);
  rt._consumeTurnPrefixes(job, {});
  assert.equal(rt._pendingShellResults.length, 0);
});

test('destroy stops an active shell without publishing a completion result', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-runtime-destroy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proc = fakeProcess();
  const rt = runtime(root, () => proc);
  let completed = false;
  rt.on('shell:done', () => { completed = true; });
  rt.startShell('sleep 30');
  rt.destroy();
  proc.emit('close', null, 'SIGKILL');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  assert.equal(rt._pendingShellResults.length, 0);
});

test('real drain delivery gates shell results by caller and verbatim', async t => {
  const cases = [
    ['dm', false, true],
    ['dm:telegram', false, true],
    ['group', false, false],
    ['meeting:room', false, false],
    ['lifetick', false, false],
    ['nudge', false, false],
    ['session-wash', false, false],
    ['dm', true, false],
  ];
  for (const [caller, verbatim, includesShell] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-runtime-drain-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { rt, writes, opts } = drainFixture(root, {
      formatted: 'FORMATTED SHELL RESULT',
    }, { caller, verbatim, source: caller === 'group' ? 'group' : caller });
    const promise = rt.send('message', opts);
    assert.equal(rt._pendingShellResults.length, 1, 'writing alone is not model receipt');
    await releaseTurn(rt, promise);
    assert.equal(writes[0].includes('FORMATTED SHELL RESULT'), includesShell, caller);
    assert.equal(rt._pendingShellResults.length, includesShell ? 0 : 1, caller);
    rt.destroy();
  }
});

test('a failed runner write keeps pending shell results for the next ordinary DM', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-runtime-write-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { rt } = drainFixture(root, { formatted: 'KEEP ME' }, { caller: 'dm', source: 'dm' }, {
    write: () => { throw new Error('synthetic write failure'); },
  });
  await assert.rejects(rt.send('message', { caller: 'dm', source: 'dm' }), /synthetic write failure/);
  assert.equal(rt._pendingShellResults.length, 1);
  rt.destroy();
});

test('real drain orders consecutive results and drops a different-session result', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-runtime-two-results-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { rt, writes } = drainFixture(root, { formatted: 'CURRENT' }, { caller: 'dm', source: 'dm' });
  rt._pendingShellResults.unshift({ localSessionId: 'old-session', formatted: 'OLD' });
  const work = rt.send('message', { caller: 'dm', source: 'dm' });
  await releaseTurn(rt, work);
  assert.match(writes[0], /CURRENT/);
  assert.doesNotMatch(writes[0], /OLD/);
  assert.equal(rt._pendingShellResults.length, 0);
  rt.destroy();
});

test('interjection bypasses the ordinary drain and never consumes shell results', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-runtime-interjection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rt = runtime(root, () => fakeProcess());
  t.after(() => rt.destroy());
  let received;
  rt.runner = {
    persistent: true,
    interjectionReady: () => true,
    interject: (_proc, message) => { received = message; return 'interjection-id'; },
  };
  rt.proc = {};
  rt.state = 'busy';
  rt.currentJob = { opts: { caller: 'dm', showInConversation: true }, _chunks: [], resolve() {}, reject() {} };
  rt._sessionLedger.localSessionId = 'fixture-session';
  rt._pendingShellResults = [{ localSessionId: rt.localSessionId, formatted: 'KEEP ME' }];
  const work = rt.interject('incoming', { caller: 'dm' });
  assert.ok(work);
  assert.equal(received, 'incoming');
  assert.equal(rt._pendingShellResults.length, 1);
  rt._settleInterjection(rt._interjections[0], 'delivered');
});

test('Claude and Pi shell windows use their workspace and deliver the exact formatted result', async t => {
  for (const runner of ['claude', 'pi']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `shell-runtime-${runner}-`));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const rt = runtime(root, undefined, runner);
    t.after(() => rt.destroy());
    const done = new Promise(resolve => rt.once('shell:done', resolve));
    const command = CommandProcesses.node('console.log("marker"); console.log(require("node:fs").realpathSync("."))', []);
    rt.startShell(command);
    const result = await done;
    assert.match(result.output, /marker/);
    assert.equal(result.output.trim().split(/\r?\n/).at(-1), fs.realpathSync(root));

    const writes = [];
    rt.runner = { persistent: true, write: (_proc, text, _images, onPromptWritten) => { writes.push(text); onPromptWritten?.(); } };
    rt.proc = {};
    rt.state = 'idle';
    rt._sessionLedger.localSessionId = result.localSessionId;
    rt._pendingShellResults = [result];
    const work = rt.send('next prompt', { caller: 'dm', source: 'dm' });
    await releaseTurn(rt, work);
    assert.ok(writes[0].includes(`Ran \`${command}\``));
    assert.match(writes[0], /next prompt/);
  }
});

test('stop leaves the active shell alone, while destroy clears it', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-runtime-stop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proc = fakeProcess();
  const rt = runtime(root, () => proc);
  t.after(() => rt.destroy());
  rt.startShell('sleep 30');
  rt.stop();
  assert.ok(rt._activeShell, 'stop only stands down the model process');
  rt.destroy();
  proc.emit('close', null, 'SIGKILL');
  assert.equal(rt._activeShell, null);
  assert.equal(rt._pendingShellResults.length, 0);
});
