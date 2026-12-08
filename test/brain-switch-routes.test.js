'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { currentSessionFile } = require('../src/lib/session-handoff');
const readClaudeCodeConversation = require('../kit/import/readClaudeCodeConversation');

const RECORDED = path.join(__dirname, 'fixtures', 'session-tail', 'recorded', 'claude-s1-linear.jsonl');
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const TOKEN = 'brain-switch-test-token-abcdefghijklmnop';
const wakeItems = [{ name: 'identity', mode: 'file', path: '/tmp/fixture-identity.md', maxBytes: 1000 }];
const fakeCli = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const [root, sessionId, marker, forkCase] = process.argv.slice(2);
const say = value => process.stdout.write(JSON.stringify(value) + '\n');
say({ type: 'system', subtype: 'init', session_id: sessionId });
let watcher;
let round = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const event = JSON.parse(line);
  if (event.type !== 'user') return;
  const match = event.message.content.match(/存到 ([^。\n]+\.md)/);
  if (!match) return;
  function write(text) {
    fs.mkdirSync(path.dirname(match[1]), { recursive: true });
    fs.writeFileSync(match[1], text);
    const time = new Date(Date.now() + 1000);
    fs.utimesSync(match[1], time, time);
  }
  if (forkCase) {
    const done = () => say({ type: 'result', subtype: 'success', num_turns: 1, result: 'written', session_id: sessionId });
    if (++round === 1) {
      write('## 标题\n陪伴专属标题\n\nCOMPANION-OPENING ' + marker);
      done();
    } else if (round === 2) {
      fs.writeFileSync(path.join(root, 'second-prompt'), event.message.content);
      fs.writeFileSync(path.join(root, 'second-round.tmp'), String(process.pid));
      fs.renameSync(path.join(root, 'second-round.tmp'), path.join(root, 'second-round'));
      if (forkCase === 'timeout') setTimeout(() => process.exit(19), 2500);
      else if (forkCase === 'exit') process.exit(19);
      else { write('## 标题\n工作进度\n\nPRIVATE-WORK ' + marker); done(); }
    } else {
      const rows = forkCase === 'entries' ? [{ content: '铃铛收进青瓷盒里。', quote: marker, triggers: ['青瓷铃铛'] }] : [];
      write('\x60\x60\x60json\n' + JSON.stringify(rows) + '\n\x60\x60\x60');
      done();
    }
    return;
  }
  write(marker);
  let settled = false;
  let poll = null;
  const finish = () => {
    if (settled || !fs.existsSync(path.join(root, 'release'))) return;
    settled = true;
    if (poll) clearInterval(poll);
    if (watcher) { watcher.close(); watcher = null; }
    say({ type: 'result', result: 'handoff written', session_id: sessionId });
  };
  // fs.watch 盯目录在 macOS 上会成片漏事件（同一毫秒里连着建两个文件时尤其明显：
  // 实测 300 轮漏 160 轮），所以除了 watch 还按 10ms 看一眼 release，
  // 两条路谁先看到都算数。这是接 release 的方式，不是重试：只认 release 出现这一件事。
  watcher = fs.watch(root, (kind, file) => { if (file === 'release') finish(); });
  poll = setInterval(finish, 10);
  fs.writeFileSync(path.join(root, 'writing.tmp'), String(process.pid));
  fs.renameSync(path.join(root, 'writing.tmp'), path.join(root, 'writing'));
  finish();
});
`;

async function fixture(t, { locked = false, forkCase, compactKind = forkCase ? 'work-companion' : 'work' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-brain-switch-routes-'));
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir);
  const brain = { displayName: 'Switcher', runner: 'claude', permissions: 'ask',
    claudeHome: path.join(dir, 'old-home'), wakeItems, compactKind,
    ...(forkCase ? { autoWash: { enabled: true, by: 'tokens', limit: 200_000 } } : {}) };
  const workspaces = [{ id: 'workspace', displayName: 'Workspace', workDir, ...(locked ? { mouse: brain } : {}) }];
  const roster = locked ? [{ id: 'switcher', workspace: 'workspace', aliases: [] }] : [
    { ...brain, id: 'switcher', transport: 'local', workspace: 'workspace', aliases: [] },
    { id: 'other', displayName: 'Other', transport: 'local', runner: 'claude', workspace: 'workspace', permissions: 'ask' },
  ];
  const agentsFile = path.join(dir, 'agents.json');
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster, workspaces }));
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const config = { host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), tokenFile, workspaces,
    claudeAccountsDir: path.join(dir, 'claude-accounts'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false } };
  const ctx = build({ config, agents: roster.map(row => normalizeAgent(row, workspaces)), roster, agentsFile });
  const procs = [];
  const marker = crypto.randomUUID();
  const script = path.join(dir, 'fake-cli.cjs');
  fs.writeFileSync(script, fakeCli);
  ctx.manager.deps.startFailureLimit = 0;
  ctx.manager.deps.spawn = (command, args, options) => {
    const runtime = ctx.manager.runtime('switcher');
    assert.equal(runtime.cfg.runner, 'claude');
    const proc = spawn(process.execPath, [script, dir, runtime.sessionId, marker], options);
    procs.push(proc);
    return proc;
  };
  let prewrite, fork;
  if (forkCase) {
    prewrite = ctx.manager._handoffPrewrites.get('switcher');
    prewrite.spawn = (_command, args, options) => {
      const sessionId = args[args.indexOf('--session-id') + 1];
      fork = spawn(process.execPath, [script, dir, sessionId, marker, forkCase], options);
      procs.push(fork);
      return fork;
    };
  }
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
    ctx.browserMcp?.destroy(); ctx.browserClient?.destroy();
    ctx.lifetick.stop(); ctx.threadWatcher.stop(); await ctx.manager.destroyAll();
    for (const proc of procs) {
      if (proc.exitCode === null && proc.signalCode === null) {
        const closed = once(proc, 'close');
        proc.kill('SIGTERM');
        await closed;
      }
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    ctx.logbook.close(); await ctx.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function call(method, route, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  function seed() {
    const runtime = ctx.manager.runtime('switcher');
    assert.equal(runtime.adoptSession('old-claude', null, 'claude'), true);
    const entry = runtime.listSessions().sessions.find(row => row.sessionId === 'old-claude');
    assert.equal(runtime.switchSession(entry.localSessionId, 'switch').ok, true);
    const file = currentSessionFile(fs, runtime.cfg, runtime);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'old-message', parentUuid: null,
      message: { role: 'user', content: marker } })}\n`);
    if (prewrite) assert.equal(prewrite.start(runtime), true);
    return entry.localSessionId;
  }
  return { dir, ctx, call, marker, agentsFile, seed, get fork() { return fork; } };
}

for (const locked of [false, true]) {
  test(`HTTP cross-kind replacement preserves ${locked ? 'workspace-owned' : 'ordinary window'} wake items and persisted ownership`, async t => {
    const f = await fixture(t, { locked });
    const result = await f.call('PUT', '/api/agents/switcher/mouse', {
      runner: 'pi', pi: { provider: 'provider-a', model: 'model-a' },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.brainSwitch, { carried: 'empty', reason: null });
    assert.deepEqual(f.ctx.manager.get('switcher').wakeItems, wakeItems);
    const persisted = JSON.parse(fs.readFileSync(f.agentsFile, 'utf8'));
    const owner = locked ? persisted.workspaces[0].mouse : persisted.agents[0];
    assert.equal(owner.runner, 'pi');
    assert.deepEqual(owner.wakeItems, wakeItems);
    if (locked) assert.deepEqual(persisted.agents[0], { id: 'switcher', workspace: 'workspace', aliases: [] });
    assert.equal((await f.call('GET', '/api/agents/switcher/status')).body.lastBrainSwitch.carried, 'empty');
  });
}

test('HTTP busy admission precedes roster validation and neither refusal changes the roster', async t => {
  const f = await fixture(t);
  const otherWorkDir = path.join(f.dir, 'other-workspace');
  fs.mkdirSync(otherWorkDir);
  const created = await f.call('POST', '/api/workspaces', { displayName: 'Other workspace', workDir: otherWorkDir });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const body = { runner: 'claude', workDir: otherWorkDir };
  const before = fs.readFileSync(f.agentsFile, 'utf8');
  const runtime = f.ctx.manager.runtime('switcher');
  const token = runtime.beginSessionChange();
  assert.ok(token);
  const busy = await f.call('PUT', '/api/agents/switcher/mouse', body);
  assert.equal(busy.status, 409, JSON.stringify(busy.body));
  assert.equal(busy.body.code, 'agent_busy');
  assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), before);
  runtime.endSessionChange(token);
  const invalid = await f.call('PUT', '/api/agents/switcher/mouse', body);
  assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
  assert.equal(invalid.body.error, 'agent roster is invalid');
  assert.ok(invalid.body.details.some(detail => detail.includes('workDir resolves to the same path as workspace')));
  assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), before);
  assert.equal(f.ctx.manager.instances.get('switcher'), runtime);
});

test('HTTP wash-locked window with a held group message is admitted: an invalid roster is 400 and nothing changes', async t => {
  const f = await fixture(t);
  const otherWorkDir = path.join(f.dir, 'other-workspace');
  fs.mkdirSync(otherWorkDir);
  assert.equal((await f.call('POST', '/api/workspaces', {
    displayName: 'Other workspace', workDir: otherWorkDir,
  })).status, 201);
  f.seed();
  const runtime = f.ctx.manager.runtime('switcher');
  const token = runtime.beginSessionChange();
  assert.ok(token);
  assert.equal(runtime.claimAutoWash(token).ok, true);
  assert.equal(runtime.markWashFailure({ reason: 'prewrite_failed', detail: null,
    at: new Date().toISOString(), current: 10, limit: 20, by: 'tokens' }), true);
  runtime.endSessionChange(token);
  void runtime.send('group-message-behind-wash-lock', { source: 'group' }).catch(() => {});
  for (let attempt = 0; attempt < 300 && runtime.state !== 'idle'; attempt++) await delay(10);
  assert.equal(runtime.state, 'idle');
  assert.equal(runtime.washLocked(), true);
  assert.equal(runtime.humanReviewHeld(), false);
  assert.equal(runtime.queue.length, 1);
  assert.equal(runtime.canBeginSessionChange(), true);
  assert.equal(f.ctx.manager.canReplace('switcher'), false);
  const before = fs.readFileSync(f.agentsFile, 'utf8');
  const result = await f.call('PUT', '/api/agents/switcher/mouse', { runner: 'claude', workDir: otherWorkDir });
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.equal(result.body.error, 'agent roster is invalid');
  assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), before);
  assert.equal(f.ctx.manager.instances.get('switcher'), runtime);
  assert.equal(runtime.washLocked(), true);
  assert.equal(runtime.queue.length, 1);
});

test('HTTP companion brain switch keeps the prewritten opening when entries times out', async t => {
  const f = await fixture(t, { forkCase: 'timeout', compactKind: 'companion' });
  const manager = f.ctx.manager;
  const write = t.mock.method(manager.deps.getMemory(), 'write', () => assert.fail('timed-out entries must not be imported'));
  const foreground = t.mock.method(manager, 'sendBackgroundMessage', () => assert.fail('finished opening needs no foreground send'));
  const oldId = f.seed();
  const secondRound = path.join(f.dir, 'second-round');
  for (let i = 0; i < 300 && !fs.existsSync(secondRound); i++) await delay(10);
  assert.equal(fs.readFileSync(secondRound, 'utf8'), String(f.fork.pid));
  assert.ok(fs.readFileSync(path.join(f.dir, 'second-prompt'), 'utf8').includes(`mousecrew-memory-entries${path.sep}SKILL.md`));
  const service = manager._brainSwitch;
  const original = service.switchManual.bind(service);
  t.mock.method(service, 'switchManual', (id, body) => original(id, body, { timeoutMs: 80 }));
  const result = await f.call('PUT', '/api/agents/switcher/mouse', {
    runner: 'pi', pi: { provider: 'provider-a', model: 'model-a' },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.brainSwitch, { carried: 'prewrite', reason: null });
  const report = await f.call('GET', `/api/agents/switcher/sessions/${oldId}/handoff`);
  assert.match(report.body.text, /COMPANION-OPENING/);
  assert.equal(fs.existsSync(path.join(f.dir, 'work', '.mousecrew', 'handoff', 'switcher', 'entries')), false);
  assert.equal(foreground.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
});

for (const forkCase of ['both', 'exit', 'timeout']) {
  test(`HTTP mixed brain switch keeps the received opening when the work fork is ${forkCase}`, async t => {
    const f = await fixture(t, { forkCase });
    const manager = f.ctx.manager;
    const logs = [], failures = [];
    t.mock.method(manager, '_say', (_level, message) => logs.push(message));
    manager.on('handoff-prewrite:failure', event => failures.push(event));
    const foreground = t.mock.method(manager, 'sendBackgroundMessage', async () => {});
    const oldId = f.seed();
    for (let i = 0; i < 300 && !fs.existsSync(path.join(f.dir, 'second-round')); i++) await delay(10);
    assert.equal(fs.readFileSync(path.join(f.dir, 'second-round'), 'utf8'), String(f.fork.pid));
    if (forkCase === 'timeout') {
      const service = manager._brainSwitch;
      const original = service.switchManual.bind(service);
      t.mock.method(service, 'switchManual', (id, body) => original(id, body, { timeoutMs: 80 }));
    }
    const result = await f.call('PUT', '/api/agents/switcher/mouse', {
      runner: 'pi', pi: { provider: 'provider-a', model: 'model-a' },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    if (forkCase === 'timeout') assert.equal(f.fork.killed, true, 'the deadline must stop the second round, not await natural exit');
    assert.deepEqual(result.body.brainSwitch, { carried: 'prewrite', reason: null });
    assert.deepEqual(failures, []);
    const report = await f.call('GET', `/api/agents/switcher/sessions/${oldId}/handoff`);
    assert.deepEqual(report.body, { status: 'written', text: `## 标题\n陪伴专属标题\n\nCOMPANION-OPENING ${f.marker}` });
    const base = path.join(f.dir, 'work', '.mousecrew', 'handoff', 'switcher');
    const openingName = fs.readdirSync(base).find(name => name.endsWith('.md'));
    const work = path.join(base, 'work', openingName);
    const runtime = manager.runtime('switcher');
    const current = fs.readFileSync(currentSessionFile(fs, runtime.cfg, runtime), 'utf8');
    assert.match(current, /COMPANION-OPENING/);
    assert.doesNotMatch(current, /PRIVATE-WORK/);
    assert.match(fs.readFileSync(path.join(base, openingName), 'utf8'), /^> 会话 .*\n## 标题\n陪伴专属标题\n\nCOMPANION-OPENING/);
    const list = await f.call('GET', '/api/agents/switcher/sessions');
    const ended = list.body.sessions.find(row => row.localSessionId === oldId);
    const productLogs = logs.filter(message => message.includes('交接预写产物没写成'));
    if (forkCase === 'both') {
      assert.equal(foreground.mock.callCount(), 0);
      assert.equal(ended.title, '工作进度');
      assert.match(fs.readFileSync(work, 'utf8'), /^> 会话 .*\n## 标题\n工作进度/);
      assert.ok(current.includes(JSON.stringify(`这一窗的工作交接在：${work}。`).slice(1, -1)));
      assert.deepEqual(productLogs, []);
      const entries = path.join(base, 'entries', openingName);
      assert.match(fs.readFileSync(entries, 'utf8'), /```json\n\[\]\n```$/);
      assert.equal(current.includes(entries), false);
    } else {
      const code = forkCase === 'exit' ? 'EXIT_19' : 'timeout';
      const minute = iso => iso.slice(0, 16).replace('T', ' ');
      assert.equal(ended.title, `${minute(ended.startedAt)} ～ ${minute(ended.lastActiveAt)}`);
      assert.deepEqual(productLogs, ['work', 'entries'].map(name => `Claude 交接预写产物没写成：${name} code=${code}`));
      assert.equal(fs.existsSync(work), false);
      const entriesDir = path.join(base, 'entries');
      assert.deepEqual(fs.existsSync(entriesDir) ? fs.readdirSync(entriesDir) : [], []);
      assert.equal(foreground.mock.callCount(), forkCase === 'exit' ? 4 : 0);
      if (forkCase === 'exit') {
        assert.deepEqual(logs.filter(message => message.startsWith('前台交接产物没写成')),
          ['work', 'entries'].map(name => `前台交接产物没写成：${name} code=no_file`));
      }
      assert.match(current, new RegExp(`工作交接这次没写成（${forkCase === 'exit' ? 'no_file' : code}）`));
      if (forkCase === 'timeout') assert.equal(logs.filter(message => message.includes('产物没写成')).length, 2);
    }
  });
}

for (const failAdopt of [false, true]) {
  test(`HTTP brain switch ${failAdopt ? 'removes the committed entries when adoption fails' : 'imports fork entries after adopting the new session'}`, async t => {
    const f = await fixture(t, { forkCase: 'entries' });
    const { conversationArchive: archive, manager } = f.ctx;
    const file = archive.fileFor('workspace');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ messageId: 1, windowId: 'switcher', content: f.marker,
      speaker: 'fixture-user', at: new Date().toISOString(), source: 'App' }) + '\n');
    assert.equal(archive.backfill({ created: 'isolated-test-backup' }).ready, true);
    const directory = path.join(f.dir, 'work', '.mousecrew', 'handoff', 'switcher', 'entries');
    f.seed();
    const replaced = manager.replaceForSessionChange.bind(manager);
    let adoptedFile;
    t.mock.method(manager, 'replaceForSessionChange', (id, ...args) => {
      const ok = replaced(id, ...args);
      assert.equal(ok, true);
      const names = fs.readdirSync(directory);
      assert.equal(names.length, 1);
      adoptedFile = path.join(directory, names[0]);
      assert.match(fs.readFileSync(adoptedFile, 'utf8'), /铃铛收进青瓷盒里/);
      if (failAdopt) t.mock.method(manager.runtime(id), 'adoptSession', () => false);
      return ok;
    });
    const result = await f.call('PUT', '/api/agents/switcher/mouse', {
      runner: 'pi', pi: { provider: 'provider-a', model: 'model-a' },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.brainSwitch, failAdopt
      ? { carried: 'none', reason: 'adopt_failed' } : { carried: 'prewrite', reason: null });
    assert.ok(adoptedFile);
    assert.equal(fs.existsSync(adoptedFile), !failAdopt);
    const library = await f.call('GET', '/api/workspaces/workspace/memory');
    assert.equal(library.status, 200);
    assert.deepEqual(library.body.entries.map(({ content, status, source }) => [content, status, source]),
      failAdopt ? [] : [['铃铛收进青瓷盒里。', 'current', 'hand']]);
    if (!failAdopt) {
      const runtime = manager.runtime('switcher');
      const opening = fs.readFileSync(currentSessionFile(fs, runtime.cfg, runtime), 'utf8');
      assert.match(opening, /COMPANION-OPENING/);
      assert.doesNotMatch(opening, /铃铛收进青瓷盒里|[/\\]entries[/\\]/);
    }
  });
}

test('HTTP handoff re-prepares the live roster instead of overwriting a different window changed while waiting', async t => {
  const f = await fixture(t);
  f.seed();
  const switching = f.call('PUT', '/api/agents/switcher/mouse', {
    runner: 'pi', pi: { provider: 'provider-a', model: 'model-a' },
  });
  for (let attempt = 0; attempt < 300 && !fs.existsSync(path.join(f.dir, 'writing')); attempt++) await delay(10);
  assert.ok(fs.existsSync(path.join(f.dir, 'writing')));
  const changed = await f.call('PUT', '/api/agents/other/mouse', { runner: 'claude', model: 'changed-during-handoff' });
  assert.equal(changed.status, 200);
  fs.writeFileSync(path.join(f.dir, 'release'), 'go');
  const result = await switching;
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.brainSwitch, { carried: 'handoff', reason: null });
  const saved = JSON.parse(fs.readFileSync(f.agentsFile, 'utf8'));
  assert.equal(saved.agents.find(row => row.id === 'other').model, 'changed-during-handoff');
  assert.equal(saved.agents.find(row => row.id === 'switcher').runner, 'pi');
  const runtime = f.ctx.manager.runtime('switcher');
  const file = currentSessionFile(fs, runtime.cfg, runtime);
  assert.ok(fs.readFileSync(file, 'utf8').includes(f.marker));
});

test('HTTP 带 sessionCarry 换到另一个 Claude 号：不再照它继续，走交接，也不写进 agents.json', async t => {
  const f = await fixture(t);
  f.seed();
  const target = path.join(f.dir, 'claude-accounts', 'acc-b');
  fs.mkdirSync(target, { recursive: true });
  const switching = f.call('PUT', '/api/agents/switcher/mouse', { runner: 'claude', claudeHome: target, sessionCarry: 'continue' });
  for (let attempt = 0; attempt < 300 && !fs.existsSync(path.join(f.dir, 'writing')); attempt++) await delay(10);
  assert.ok(fs.existsSync(path.join(f.dir, 'writing')), '换到另一个号要去写交接');
  fs.writeFileSync(path.join(f.dir, 'release'), 'go');
  const result = await switching;
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.brainSwitch, { carried: 'handoff', reason: null });
  const row = JSON.parse(fs.readFileSync(f.agentsFile, 'utf8')).agents.find(item => item.id === 'switcher');
  assert.equal(row.claudeHome, target);
  assert.equal(Object.hasOwn(row, 'sessionCarry'), false);
  const runtime = f.ctx.manager.runtime('switcher');
  const opening = fs.readFileSync(currentSessionFile(fs, runtime.cfg, runtime), 'utf8');
  assert.ok(opening.includes(f.marker));
  assert.doesNotMatch(opening, new RegExp(path.join(f.dir, 'old-home').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    '跨号那份交接里不写老号的路径');
});


test('HTTP transcribe finds the new window size through the route wiring, not a missing one', async t => {
  const f = await fixture(t);
  f.seed();
  const runtime = f.ctx.manager.runtime('switcher');
  const oldFile = currentSessionFile(fs, runtime.cfg, runtime);
  fs.copyFileSync(RECORDED, oldFile);
  const before = sha256(oldFile);
  const target = path.join(f.dir, 'claude-accounts', 'acc-b');
  fs.mkdirSync(target, { recursive: true });
  const result = await f.call('PUT', '/api/agents/switcher/mouse',
    { runner: 'claude', claudeHome: target, carry: 'transcribe' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.brainSwitch, { carried: 'transcript', reason: null });
  assert.equal(sha256(oldFile), before, 'old session untouched');
  const now = f.ctx.manager.runtime('switcher');
  const fresh = (await readClaudeCodeConversation(currentSessionFile(fs, now.cfg, now))).messages;
  assert.equal(fresh.length, 6, JSON.stringify(fresh.map(row => row.text)));
});
