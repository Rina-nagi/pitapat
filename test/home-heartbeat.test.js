const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
const { loadHomeHeartbeat } = require('../src/lib/home-heartbeat-config');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const assertPrivateFile = require('./assert-private-file');

const at = (hour, minute = 0) => new Date(2026, 9, 18, hour, minute);

function dir(t) {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'home-heartbeat-'));
  t.after(() => fs.rmSync(value, { recursive: true, force: true }));
  return value;
}

function config(directory, template = '{time} {id} {sinceBeat} {sinceDm}\n[周日]Sunday\n[深夜]Late\n[清晨]Early') {
  const templatePath = path.join(directory, 'heartbeat.txt');
  fs.writeFileSync(templatePath, template);
  return {
    enabled: true,
    schedule: { kimi: [10, 13] },
    template,
    templatePath,
    stateFile: path.join(directory, 'home-heartbeat-state.json'),
  };
}

function fixture(t, directory, { state = { state: 'idle', queueLength: 0 }, pending = false } = {}) {
  const calls = [], logs = [], cfg = { id: 'window', workspace: 'seat', transport: 'local',
    homeIdentity: { id: 'kimi', aliases: [] }, workspaceIdentity: { id: 'kimi', aliases: [] } };
  const manager = {
    list: () => [cfg],
    get: id => id === 'window' ? cfg : null,
    status: () => ({ window: state }),
    sendBackgroundMessage: async (id, message, options) => {
      calls.push({ id, message, options });
      options.onStart?.('session');
      return { text: '' };
    },
  };
  const delivery = { hasPending: () => pending };
  let nowMs = at(10, 7).getTime();
  const heartbeat = new HomeHeartbeat({ config: config(directory), manager, delivery, directory,
    say: (level, text, meta) => logs.push({ level, text, meta }), now: () => new Date(nowMs), intervalMs: 60_000 });
  t.after(() => heartbeat.destroy());
  return { heartbeat, calls, logs, manager, setNow: value => { nowMs = new Date(value).getTime(); } };
}

function delayedPiProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.stdin.writable = true;
  proc.prompts = [];
  proc.kill = () => proc.emit('close', 143, null);
  let buffer = '';
  proc.stdin.on('data', chunk => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.type === 'prompt') proc.prompts.push(message.message);
    }
  });
  proc.respond = event => proc.stdout.write(`${JSON.stringify(event)}\n`);
  return proc;
}

test('heartbeat configuration is separate, strict, and disables only itself when malformed', t => {
  const directory = dir(t);
  assert.equal(loadHomeHeartbeat(directory), null);
  fs.writeFileSync(path.join(directory, 'home-heartbeat.txt'), 'hello {id}');
  fs.writeFileSync(path.join(directory, 'home-heartbeat.json'), JSON.stringify({
    schedule: { kimi: [13, 10] }, template: './home-heartbeat.txt',
  }));
  const loaded = loadHomeHeartbeat(directory);
  assert.equal(loaded.enabled, true);
  assert.deepEqual(loaded.schedule, { kimi: [10, 13] });
  assert.equal(loaded.template, 'hello {id}');
  for (const bad of [
    { schedule: { kimi: [10, 10] }, template: './home-heartbeat.txt' },
    { schedule: { Kimi: [10] }, template: './home-heartbeat.txt' },
    { schedule: { kimi: [24] }, template: './home-heartbeat.txt' },
    { schedule: { kimi: [10] }, template: './missing.txt' },
    { schedule: { kimi: [10] }, template: './home-heartbeat.txt', extra: true },
  ]) {
    fs.writeFileSync(path.join(directory, 'home-heartbeat.json'), JSON.stringify(bad));
    assert.equal(loadHomeHeartbeat(directory).enabled, false);
  }
  fs.writeFileSync(path.join(directory, 'home-heartbeat.txt'), '[unknown] nope');
  fs.writeFileSync(path.join(directory, 'home-heartbeat.json'), JSON.stringify({
    schedule: { kimi: [10] }, template: './home-heartbeat.txt',
  }));
  const malformedTemplate = loadHomeHeartbeat(directory);
  assert.equal(malformedTemplate.enabled, false);
  assert.ok(!JSON.stringify(malformedTemplate).includes('nope'));
  for (const [template, fragment] of [
    ['[FAKE_PRIVATE_CONDITION] hidden', 'FAKE_PRIVATE_CONDITION'],
    ['{FAKE_PRIVATE_PLACEHOLDER}', 'FAKE_PRIVATE_PLACEHOLDER'],
  ]) {
    fs.writeFileSync(path.join(directory, 'home-heartbeat.txt'), template);
    const safe = loadHomeHeartbeat(directory);
    const logs = [];
    new HomeHeartbeat({ config: safe, manager: {}, directory, say: (level, text) => logs.push(text) });
    assert.equal(safe.enabled, false);
    assert.equal(JSON.stringify(safe).includes(fragment), false);
    assert.equal(logs.some(text => text.includes(fragment)), false);
  }
});

test('missing configuration and unclaimed windows never queue a heartbeat', t => {
  const directory = dir(t), calls = [], logs = [];
  const cfg = { id: 'window', transport: 'local' };
  const manager = {
    list: () => [cfg], status: () => ({ window: { state: 'unspawned', queueLength: 0 } }),
    sendBackgroundMessage: () => { calls.push(true); },
  };
  const disabled = new HomeHeartbeat({ config: null, manager, directory, say: (...args) => logs.push(args) });
  disabled.start();
  const active = new HomeHeartbeat({
    config: config(directory), manager, delivery: { hasPending: () => false }, directory,
    now: () => at(10, 7), say: (...args) => logs.push(args),
  });
  t.after(() => { disabled.destroy(); active.destroy(); });
  active.start();
  assert.equal(calls.length, 0);
  assert.equal(logs.some(args => String(args[1]).includes('[心跳]')), false);
});

test('busy windows deliver after becoming idle before the ten-minute expiry', async t => {
  const directory = dir(t), state = { state: 'busy', queueLength: 0 };
  const fixtureValue = fixture(t, directory, { state });
  fixtureValue.heartbeat.start();
  assert.equal(fixtureValue.calls.length, 0);
  state.state = 'idle';
  fixtureValue.heartbeat.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixtureValue.calls.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'home-heartbeat-state.json'), 'utf8')).pending.kimi, undefined);
});

test('a heartbeat resumes the selected collected side before delivery', async t => {
  const directory = dir(t), calls = [];
  const side = { id: 'side', workspace: 'seat', transport: 'local',
    homeIdentity: { id: 'kimi-side' }, workspaceIdentity: { id: 'kimi', aliases: [] },
    side: { collected: true } };
  const manager = {
    list: () => [side], get: id => id === 'side' ? side : null,
    runtime: () => ({ listSessions: () => ({ sessions: [{ lastActiveAt: '2026-10-27T00:00:00Z' }] }) }),
    status: () => ({ side: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage: async (id, message, options) => {
      calls.push(id); options.onStart?.(); return { text: '' };
    },
  };
  const delivery = { hasPending: () => false, async prepareWindow(id, text) {
    assert.equal(id, 'side'); side.side.collected = false; return { id, text };
  } };
  const heartbeat = new HomeHeartbeat({ config: config(directory), manager, delivery, directory,
    now: () => at(10, 7) });
  t.after(() => heartbeat.destroy());
  heartbeat.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['side']);
  assert.equal(side.side.collected, false);
});

test('template fallbacks and deep-night/early-morning conditions render at both boundaries', t => {
  const directory = dir(t);
  const templatePath = path.join(directory, 'heartbeat.txt');
  fs.writeFileSync(templatePath, '{sinceBeat|NO_BEAT} {sinceDm|NO_DM}\n[深夜]NIGHT\n[清晨]EARLY');
  fs.writeFileSync(path.join(directory, 'home-heartbeat.json'), JSON.stringify({
    schedule: { kimi: [4, 5, 8, 10] }, template: './heartbeat.txt',
  }));
  const loaded = loadHomeHeartbeat(directory);
  assert.equal(loaded.enabled, true);
  assert.equal(HomeHeartbeat.renderTemplate(loaded.template, at(4), 'kimi', null, null), 'NO_BEAT NO_DM\nNIGHT');
  assert.equal(HomeHeartbeat.renderTemplate(loaded.template, at(5), 'kimi', null, null), 'NO_BEAT NO_DM\nEARLY');
  assert.equal(HomeHeartbeat.renderTemplate(loaded.template, at(8), 'kimi', null, null), 'NO_BEAT NO_DM');
  assert.equal(HomeHeartbeat.renderTemplate(loaded.template, at(10), 'kimi', at(9, 59).toISOString(), at(9, 59).toISOString()), '1 分钟 1 分钟');
});

test('scheduled heartbeat renders at the current hour, starts once, and survives restart without a duplicate', async t => {
  const directory = dir(t), fixtureValue = fixture(t, directory);
  fixtureValue.heartbeat.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixtureValue.calls.length, 1);
  const text = fixtureValue.calls[0].message;
  assert.match(text, /^\[心跳\] 10-18 10:07 周日 kimi 还没记录过 还没记录过\nSunday$/);
  assert.ok(!text.includes('Late'));
  assertPrivateFile(path.join(directory, 'home-heartbeat-state.json'), () => assert.equal(fs.statSync(path.join(directory, 'home-heartbeat-state.json')).mode & 0o777, 0o600));
  fixtureValue.heartbeat.tick();
  assert.equal(fixtureValue.calls.length, 1);
  fixtureValue.heartbeat.destroy();
  const restored = new HomeHeartbeat({ config: config(directory), manager: fixtureValue.manager,
    delivery: { hasPending: () => false }, directory,
    say: () => {}, now: () => at(10, 30), intervalMs: 60_000 });
  t.after(() => restored.destroy());
  restored.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixtureValue.calls.length, 1);
});

test('runtime freshness rejects a selected heartbeat that ages out before onStart', async t => {
  const directory = dir(t), processes = [], logs = [];
  const workspaces = [{ id: 'seat', displayName: 'Kimi', workDir: directory,
    homeIdentity: { id: 'kimi', aliases: [] } }];
  const cfg = normalizeAgent({
    id: 'window', workspace: 'seat', transport: 'local', runner: 'pi', permissions: 'never', localMcp: false, kimiCu: false,
    workDir: directory, homeIdentity: { id: 'kimi', aliases: [] },
    pi: { provider: 'fixture-provider', model: 'fixture-model', extensions: [], args: [] },
  }, workspaces);
  const manager = new AgentManager([cfg], {
    dataDir: directory,
    spawn: (command, args) => {
      const proc = delayedPiProcess();
      if (args.includes('auth') && args.includes('check')) {
        process.nextTick(() => {
          proc.stdout.write(JSON.stringify({ status: 'ready', provider: 'fixture-provider', authType: 'api_key' }));
          proc.emit('close', 0);
        });
      } else processes.push(proc);
      return proc;
    },
  });
  let nowMs = at(10, 7).getTime();
  const heartbeat = new HomeHeartbeat({ config: config(directory), manager,
    delivery: { hasPending: () => false }, directory, now: () => new Date(nowMs),
    say: (level, text) => logs.push({ level, text }) });
  t.after(() => { heartbeat.destroy(); manager.destroyAll(); });
  heartbeat.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(processes.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'home-heartbeat-state.json'), 'utf8')).pending.kimi.windowId, 'window');
  nowMs = at(10, 18).getTime();
  heartbeat.tick();
  assert.ok(logs.some(row => row.text.includes('已作废')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'home-heartbeat-state.json'), 'utf8')).pending, {});
  processes[0].respond({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'fixture-session', isStreaming: false } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(processes[0].prompts, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'home-heartbeat-state.json'), 'utf8')).lastBeat.kimi, undefined);
});

test('pending heartbeat stays bound to the original claimed window', async t => {
  const directory = dir(t), oldWindow = { id: 'old-window', workspace: 'seat', transport: 'local',
    homeIdentity: { id: 'kimi', aliases: [] }, workspaceIdentity: { id: 'kimi', aliases: [] } };
  const newWindow = { ...oldWindow, id: 'new-window' };
  let current = oldWindow, options, resolveSend;
  const manager = {
    list: () => [current],
    status: () => ({ [current.id]: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage: (id, message, received) => {
      options = received;
      return new Promise(resolve => { resolveSend = resolve; });
    },
  };
  const heartbeat = new HomeHeartbeat({ config: config(directory), manager,
    delivery: { hasPending: () => false }, directory,
    now: () => at(10, 7) });
  t.after(() => heartbeat.destroy());
  heartbeat.start();
  await new Promise(resolve => setImmediate(resolve));
  current = newWindow;
  assert.deepEqual(options.freshness(), { skip: true, reason: 'heartbeat_claim_changed' });
  resolveSend({ skipped: 'stale' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'home-heartbeat-state.json'), 'utf8')).lastBeat.kimi, undefined);
});

test('busy windows and home backlog wait, then expire after ten minutes without forcing a turn', t => {
  const directory = dir(t);
  const busy = fixture(t, directory, { state: { state: 'busy', queueLength: 0 } });
  busy.heartbeat.start();
  assert.equal(busy.calls.length, 0);
  busy.setNow(at(10, 17));
  busy.heartbeat.tick();
  assert.equal(busy.calls.length, 0);
  assert.ok(busy.logs.some(row => row.text.includes('已作废')));

  const backedUp = fixture(t, dir(t), { pending: true });
  backedUp.heartbeat.start();
  backedUp.setNow(at(10, 17));
  backedUp.heartbeat.tick();
  assert.equal(backedUp.calls.length, 0);
  assert.ok(backedUp.logs.some(row => row.text.includes('已作废')));
});

test('heartbeat records only real DM starts for configured identities', t => {
  const directory = dir(t), fixtureValue = fixture(t, directory);
  fixtureValue.heartbeat.recordDmStart('kimi', '2026-10-18T09:00:00.000Z');
  const state = JSON.parse(fs.readFileSync(path.join(directory, 'home-heartbeat-state.json'), 'utf8'));
  assert.equal(state.lastDm.kimi, '2026-10-18T09:00:00.000Z');
  fixtureValue.heartbeat.recordDmStart('other', '2026-10-18T09:01:00.000Z');
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'home-heartbeat-state.json'), 'utf8')).lastDm.other, undefined);
});

test('the since-heartbeat interval starts at runtime onStart, not when the slot is queued', async t => {
  const directory = dir(t), cfg = config(directory), calls = [];
  let nowMs = at(10, 7).getTime();
  let started, resolveFirst;
  const manager = {
    list: () => [{ id: 'window', workspace: 'seat', transport: 'local',
      homeIdentity: { id: 'kimi', aliases: [] }, workspaceIdentity: { id: 'kimi', aliases: [] } }],
    status: () => ({ window: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage: async (id, message, options) => {
      calls.push({ id, message });
      if (calls.length === 1) {
        started = options.onStart;
        return new Promise(resolve => { resolveFirst = resolve; });
      }
      options.onStart();
      return { text: '' };
    },
  };
  const heartbeat = new HomeHeartbeat({ config: cfg, manager, delivery: { hasPending: () => false },
    directory, now: () => new Date(nowMs), intervalMs: 60_000 });
  t.after(() => heartbeat.destroy());
  heartbeat.start();
  await new Promise(resolve => setImmediate(resolve));
  nowMs = at(10, 12).getTime();
  started();
  resolveFirst({ text: '' });
  await new Promise(resolve => setImmediate(resolve));
  nowMs = at(13).getTime();
  heartbeat.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.match(calls[1].message, /13:00 周日 kimi 2 小时 48 分/);
});
