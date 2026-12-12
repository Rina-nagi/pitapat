const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const SshConnection = require('../desktop/main/SshConnection');
const WindowsSshExecutable = require('../desktop/main/WindowsSshExecutable');
const DeviceService = require('../desktop/main/DeviceService');
const HubSelection = require('../desktop/main/HubSelection');
const DeviceLoginLink = require('../desktop/main/DeviceLoginLink');
const LoginCallbackForward = require('../desktop/main/LoginCallbackForward');
const startFailure = require('../desktop/main/startFailure');
const assertPrivateFile = require('./assert-private-file');
const perms = require('./permission-fixture');
const { loadServerProcess } = require('./server-process-fixture.cjs');

const SSH_WIN32_UNSUPPORTED = process.platform === 'win32'
  ? '这组夹具验证 Mac 控制连接或使用不能在 Windows 直接启动的假 ssh 脚本'
  : null;

// OpenSSH 在 bind() 之前先打「Local forwarding listening on …」，监听成功、建好监听 channel
// 之后才再打 channel 那行；产品只认后者，假 ssh 两行都照它打。channel 那行 9.2 起才带类型名，
// Windows 自带的 8.x 打的是老写法（WIN32_FORWARD_READY_PRE_9_2）。
const WIN32_FORWARD_READY = 'debug1: Local forwarding listening on 127.0.0.1 port 40022.\r\ndebug1: channel 0: new port-listener [port listener] (inactive timeout: 0)\r\n';
const WIN32_FORWARD_READY_PRE_9_2 = 'debug1: Local forwarding listening on 127.0.0.1 port 40022.\r\ndebug1: channel 0: new [port listener]\r\n';
const WIN32_FORWARD_LISTEN_LINE = 'debug1: Local forwarding listening on 127.0.0.1 port 40022.\r\n';

function coded(error, expected) {
  assert.equal(error.code, expected);
  return true;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

test('device registry persists only remote identity and preserves a corrupt source as backup', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-devices-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'devices.json');
  let sequence = 0;
  const registry = new DeviceRegistry({
    file,
    randomUUID: () => `device-${sequence += 1}`,
    now: () => 1_700_000_000_000,
  });

  const added = registry.add({ sshTarget: 'mouse-one', name: '' });
  assert.deepEqual(added, {
    id: 'device-1', name: 'mouse-one', sshTarget: 'mouse-one', enabled: true,
  });
  registry.rename(added.id, '书房');
  registry.setEnabled(added.id, false);
  assert.deepEqual(new DeviceRegistry({ file }).list(), [{
    id: 'device-1', name: '书房', sshTarget: 'mouse-one', enabled: false,
  }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [{
    id: 'device-1', name: '书房', sshTarget: 'mouse-one', enabled: false,
  }]);
  assert.throws(() => registry.add({ sshTarget: 'mouse-one' }), error => coded(error, 'duplicate_target'));
  for (const sshTarget of ['', '-oProxyCommand=touch-pwned', 'host name', 'host\nname', 'host\u0000name']) {
    assert.throws(() => registry.add({ sshTarget }), error => coded(error, 'invalid_target'));
  }

  fs.writeFileSync(file, '{broken', 'utf8');
  const recovered = new DeviceRegistry({ file, now: () => 1_700_000_000_001 });
  assert.deepEqual(recovered.list(), []);
  assert.equal(fs.existsSync(file), false);
  const backups = fs.readdirSync(root).filter(name => name.startsWith('devices.json.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(root, backups[0]), 'utf8'), '{broken');

  fs.writeFileSync(file, JSON.stringify([{
    id: 'local', name: '冒名远程', sshTarget: 'remote-local', enabled: true,
  }]), 'utf8');
  const reserved = new DeviceRegistry({ file, now: () => 1_700_000_000_002 });
  assert.deepEqual(reserved.list(), []);
  assert.equal(fs.existsSync(file), false);
  const reservedBackup = fs.readdirSync(root).find(name => (
    name === 'devices.json.corrupt-1700000000002'
  ));
  assert.ok(reservedBackup);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, reservedBackup), 'utf8'))[0].id, 'local');
});

test('local display name keeps its own file and refuses invalid or damaged preferences', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-local-name-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'devices.json');
  const preference = path.join(root, 'local-device-name.json');
  const registry = new DeviceRegistry({ file });
  const remote = registry.add({ sshTarget: 'fixture', name: '远端原名' });
  const before = fs.readFileSync(file);
  assert.equal(registry.localName(), null);
  assert.throws(() => registry.renameLocal('  '), error => coded(error, 'invalid_name'));
  assert.equal(fs.existsSync(preference), false);
  assert.equal(registry.renameLocal('  我的本机  '), '我的本机');
  assert.equal(new DeviceRegistry({ file }).localName(), '我的本机');
  if (process.platform !== 'win32') assert.equal(fs.statSync(preference).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(registry.list(), [remote]);
  assert.throws(() => registry.rename('local', '不是远端'), error => coded(error, 'local_device'));

  const renameSync = fs.renameSync;
  const failed = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === preference) throw Object.assign(new Error('fixture failure'), { code: 'EACCES' });
    return renameSync(from, to);
  });
  assert.throws(() => registry.renameLocal('不会保存'), error => coded(error, 'name_write_failed'));
  failed.mock.restore();
  assert.equal(registry.localName(), '我的本机');
  assert.deepEqual(fs.readdirSync(root).sort(), ['devices.json', 'local-device-name.json']);

  for (const broken of ['{broken', '42', '" "']) {
    fs.writeFileSync(preference, broken);
    assert.equal(registry.localName(), null, 'unreadable preference falls back for display');
    assert.throws(() => registry.renameLocal('不可覆盖'), error => coded(error, 'name_read_failed'));
    assert.equal(fs.readFileSync(preference, 'utf8'), broken);
  }
});

class FakeStream extends EventEmitter {}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new FakeStream();
    this.stderr = new FakeStream();
    this.killed = false;
  }

  finish(code = 0, stdout = '', stderr = '') {
    queueMicrotask(() => {
      if (stdout) this.stdout.emit('data', Buffer.from(stdout));
      if (stderr) this.stderr.emit('data', Buffer.from(stderr));
      this.emit('close', code, null);
    });
  }

  kill(signal = 'SIGTERM') {
    if (this.killed) return;
    this.killed = true;
    queueMicrotask(() => this.emit('close', 0, signal));
  }
}

function sshFixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-ssh-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const masters = [];
  let server = {
    port: 3210,
    tokenFile: "/tmp/token file';$(touch nope)\nnext",
  };
  let token = 'remote-secret-token';
  const spawnSsh = (command, args, options) => {
    const child = new FakeChild();
    calls.push({ command, args: [...args], options, child });
    if (args.includes('-N')) {
      masters.push(child);
      return child;
    }
    if (args.includes('check')) child.finish(0, 'Master running');
    else if (args.includes('forward')) child.finish(overrides.forwardCode || 0, '', overrides.forwardError || '');
    else if (args.includes('cancel')) child.finish(0);
    else {
      const command = args.at(-1);
      if (overrides.command?.(command, child)) return child;
      if (command.includes('last-start-failure.json')) {
        child.finish(overrides.startFailureCode ?? 44,
          overrides.startFailureOutput || '', overrides.startFailureError || '');
      } else if (command.includes('server.json')) {
        child.finish(overrides.serverCode ?? 0,
          overrides.serverOutput ?? JSON.stringify(server), overrides.serverError || '');
      } else {
        child.finish(overrides.tokenCode || 0,
          overrides.tokenOutput ?? JSON.stringify({ token }), overrides.tokenError || '');
      }
    }
    return child;
  };
  const events = [];
  let port = 41000;
  const connection = new SshConnection({
    id: 'device-one',
    sshTarget: 'user@mouse-one',
    socketDir: root,
    requiredCapabilities: ['files', 'standalone-tools'],
    spawn: spawnSsh,
    findOpenPort: overrides.findOpenPort || (async () => port++),
    fetch: overrides.fetch || (async () => ({
      ok: true,
      json: async () => ({ version: '0.2.0', capabilities: ['files'] }),
    })),
    onChange: device => events.push(device),
    now: overrides.now,
    retryBaseMs: overrides.retryBaseMs ?? 20,
    monitorMs: overrides.monitorMs ?? 20,
  });
  return {
    calls, connection, events, masters, root,
    setServer(value) { server = value; },
    setToken(value) { token = value; },
  };
}

test('tailnet SSH commands admit only fixed actions and integer ports on the existing master', async t => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t, { command(command, child) {
    if (!command.startsWith('tailscale ')) return false;
    child.finish(0, '{}'); return true;
  } });
  await state.connection.start();
  t.after(() => state.connection.stop());
  for (const args of [
    ['status', null, null], ['serve-status', null, null],
    ['on', 49100, 3210], ['off', 49100, null],
  ]) assert.equal((await state.connection.tailscale(...args)).code, 0);
  for (const args of [['on', '49100', 3210], ['on', 49100, '3210 bad'], ['status --json', null, null]]) {
    await assert.rejects(state.connection.tailscale(...args), /命令或端口无效/);
  }
  await state.connection.listeningPorts();
  const listen = state.calls.find(call => call.args.at(-1) === 'ss -H -lnt');
  assert.ok(listen);
  assert.equal(listen.options.shell, false);
  assert.ok(listen.args.includes('ControlMaster=no'));
  const calls = state.calls.filter(call => call.args.at(-1).startsWith('tailscale '));
  assert.deepEqual(calls.map(call => call.args.at(-1)), [
    'tailscale status --json', 'tailscale serve status --json',
    'tailscale serve --bg --https=49100 http://127.0.0.1:3210',
    'tailscale serve --https=49100 off',
  ]);
  assert.equal(state.masters.length, 1);
  assert.ok(calls.every(call => call.options.shell === false && call.args.includes('ControlMaster=no')));
});

test('tailnet SSH timeout stops only that command at five seconds and preserves the master', async t => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = sshFixture(t, { command(command, child) {
    if (command === 'tailscale status --json') return true;
    if (command === 'tailscale serve status --json') { child.finish(0, '{}'); return true; }
    return false;
  } });
  await state.connection.start();
  t.after(() => state.connection.stop());
  const pending = state.connection.tailscale('status', null, null);
  const child = state.calls.find(call => call.args.at(-1) === 'tailscale status --json').child;
  t.mock.timers.tick(4999);
  assert.equal(child.killed, false);
  t.mock.timers.tick(1);
  assert.equal((await pending).code, 124);
  assert.equal(child.killed, true);
  assert.equal(state.masters[0].killed, false);
  assert.equal((await state.connection.tailscale('serve-status', null, null)).code, 0);
});

test('hub SSH writes secrets through stdin and uses loopback L/R forwards on the existing master', async t => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  let input;
  const secret = 'synthetic-hub-device-secret';
  const file = "/tmp/hub config';$(touch nope)/hub-device-key.json";
  const state = sshFixture(t, { command(command, child) {
    if (command.includes('mktemp')) {
      child.stdin = new EventEmitter();
      child.stdin.end = value => { input = value; child.finish(); };
      return true;
    }
    if (command.includes('head -c') && command.includes('hub-device-key.json')) {
      child.finish(0, JSON.stringify({ token: secret })); return true;
    }
  } });
  state.setServer({ port: 3210, tokenFile: '/tmp/test-token.json', logFile: '/tmp/hub/server-log.jsonl' });
  await state.connection.start();
  t.after(() => state.connection.stop());
  assert.equal(state.connection.hubRuntime().logFile, '/tmp/hub/server-log.jsonl');
  await state.connection.writeFile(file, JSON.stringify({ token: secret }));
  assert.equal(JSON.parse(input).token, secret);
  assert.equal(JSON.parse(await state.connection.readFile(file)).token, secret);
  assert.equal(JSON.stringify(state.calls.map(call => call.args)).includes(secret), false);
  const write = state.calls.find(call => call.args.at(-1).includes('mktemp'));
  assert.equal(write.options.stdio[0], 'pipe');
  assert.match(write.args.at(-1), /umask 077/);
  assert.match(write.args.at(-1), /chmod 600/);
  const forwards = [];
  for (const direction of ['L', 'R']) {
    const handle = await state.connection.openForward(direction, 42100, 3210);
    forwards.push(handle);
    assert.equal(state.connection.forwardActive(handle), true);
    await state.connection.closeForward(handle);
  }
  const calls = state.calls.filter(call => ['forward', 'cancel'].includes(call.args[call.args.indexOf('-O') + 1]) && call.args.includes('127.0.0.1:42100:127.0.0.1:3210'));
  assert.deepEqual(calls.map(call => [call.args[call.args.indexOf('-O') + 1], call.args.includes('-L') ? 'L' : 'R']), [
    ['forward', 'L'], ['cancel', 'L'], ['forward', 'R'], ['cancel', 'R'],
  ]);
  assert.equal(state.masters.length, 1);
  await state.connection.stop();
  assert.ok(forwards.every(handle => !state.connection.forwardActive(handle)));
});

for (const homeBridge of [null, { connected: true }, { connected: 'broken' }]) {
  test(`optional homeBridge health preserves the ready device (${JSON.stringify(homeBridge)})`, async t => {
    if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
    const state = sshFixture(t, { fetch: async () => ({ ok: true, json: async () => ({ version: '0.2.0', capabilities: ['files'], homeBridge }) }) });
    await state.connection.start();
    t.after(() => state.connection.stop());
    assert.equal(state.connection.device().state, 'ready');
    assert.deepEqual(state.connection.device().homeBridge, typeof homeBridge?.connected === 'boolean' ? homeBridge : null);
  });
}

test('callback forward binds both loopbacks and rolls back a failed second bind', async t => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t);
  await state.connection.start();
  const forward = await state.connection.openLocalForward(1455);
  await state.connection.closeLocalForward(forward);
  const operations = state.calls.filter(call => call.args.includes('-L')
    && call.args.some(arg => arg.includes(':1455:127.0.0.1:1455')));
  assert.deepEqual(operations.map(call => [call.args[call.args.indexOf('-O') + 1], call.args[call.args.indexOf('-L') + 1]]), [
    ['forward', '127.0.0.1:1455:127.0.0.1:1455'],
    ['forward', '[::1]:1455:127.0.0.1:1455'],
    ['cancel', '127.0.0.1:1455:127.0.0.1:1455'],
    ['cancel', '[::1]:1455:127.0.0.1:1455'],
  ]);
  const normal = state.connection.spawn;
  state.connection.spawn = (command, args, options) => {
    if (args.includes('forward') && args.includes('[::1]:1455:127.0.0.1:1455')) {
      const child = new FakeChild();
      state.calls.push({ command, args: [...args], options, child });
      child.finish(255);
      return child;
    }
    return normal(command, args, options);
  };
  const before = state.calls.length;
  await assert.rejects(state.connection.openLocalForward(1455), error => coded(error, 'forward_failed'));
  const rollback = state.calls.slice(before).filter(call => call.args.includes('-L'));
  assert.deepEqual(rollback.map(call => call.args[call.args.indexOf('-O') + 1]), ['forward', 'forward', 'cancel']);
  await state.connection.stop();
});

test('partial callback open reports the loopback whose rollback failed', async t => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t);
  await state.connection.start();
  const normal = state.connection.spawn;
  state.connection.spawn = (command, args, options) => {
    if ((args.includes('forward') && args.includes('[::1]:1455:127.0.0.1:1455'))
        || (args.includes('cancel') && args.includes('127.0.0.1:1455:127.0.0.1:1455'))) {
      const child = new FakeChild();
      state.calls.push({ command, args: [...args], options, child });
      child.finish(255);
      return child;
    }
    return normal(command, args, options);
  };
  await assert.rejects(state.connection.openLocalForward(1455), error => {
    assert.equal(error.code, 'forward_failed');
    assert.deepEqual(error.forward.specs, ['127.0.0.1:1455:127.0.0.1:1455']);
    assert.equal(error.forward.master, state.connection.master);
    return true;
  });
  await state.connection.stop();
});

test('failed partial forward is retried through the real login entry', async t => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t);
  await state.connection.start();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const normal = state.connection.spawn;
  let rollbackFailed = false;
  state.connection.spawn = (command, args, options) => {
    const secondBind = args.includes('forward') && args.includes('[::1]:1455:127.0.0.1:1455');
    const rollback = !rollbackFailed && args.includes('cancel') && args.includes('127.0.0.1:1455:127.0.0.1:1455');
    if (secondBind || rollback) {
      if (rollback) rollbackFailed = true;
      const child = new FakeChild();
      state.calls.push({ command, args: [...args], options, child });
      child.finish(255);
      return child;
    }
    return normal(command, args, options);
  };
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  let reads = 0;
  let opened = 0;
  const link = new DeviceLoginLink({
    devices: {
      listDevices: () => [{ id: 'remote', state: 'ready' }],
      connection: () => ({ baseUrl: 'http://device.test', token: 'fake' }),
      loginSshConnection: () => state.connection,
    },
    shell: { async openExternal() { opened++; } },
    fetchImpl: async () => { reads++; return { ok: true, json: async () => ({ active: { loginId: 'L' }, last: null, links: [url] }) }; },
  });
  await assert.rejects(link.open({}, 'remote', url), error => coded(error, 'forward_failed'));
  assert.equal(opened, 0);
  assert.equal(link.callbackForward.records.size, 1);
  t.mock.timers.tick(2_000);
  await tick();
  assert.equal(link.callbackForward.records.size, 0);
  assert.equal(reads, 1);
  const cancels = state.calls.filter(call => call.args.includes('cancel') && call.args.includes('127.0.0.1:1455:127.0.0.1:1455'));
  assert.equal(cancels.length, 2);
  await state.connection.stop();
});

test('callback cancel retries only the loopback that failed', async t => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t);
  await state.connection.start();
  const forward = await state.connection.openLocalForward(1455);
  const normal = state.connection.spawn;
  let failed = false;
  state.connection.spawn = (command, args, options) => {
    if (!failed && args.includes('cancel') && args.includes('[::1]:1455:127.0.0.1:1455')) {
      failed = true;
      const child = new FakeChild();
      state.calls.push({ command, args: [...args], options, child });
      child.finish(255);
      return child;
    }
    return normal(command, args, options);
  };
  const before = state.calls.length;
  await assert.rejects(state.connection.closeLocalForward(forward), error => coded(error, 'forward_failed'));
  await state.connection.closeLocalForward(forward);
  const canceled = state.calls.slice(before).filter(call => call.args.includes('cancel'));
  assert.deepEqual(canceled.map(call => call.args[call.args.indexOf('-L') + 1]), [
    '127.0.0.1:1455:127.0.0.1:1455', '[::1]:1455:127.0.0.1:1455', '[::1]:1455:127.0.0.1:1455',
  ]);
  await state.connection.stop();
});

test('bootstrap master loss becomes dropped with retry instead of staying connecting', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  let pendingRead;
  const state = sshFixture(t);
  const normalSpawn = state.connection.spawn;
  state.connection.spawn = (command, args, options) => {
    if (args.at(-1)?.includes('server.json')) {
      const child = new FakeChild();
      pendingRead = child;
      state.calls.push({ args: [...args], options, child });
      return child;
    }
    return normalSpawn(command, args, options);
  };

  const startup = state.connection.start();
  await tick();
  assert.equal(state.connection.device().stage, 'backend');
  state.masters[0].finish(255, '', 'connection dropped');
  await tick();
  if (!pendingRead.killed) pendingRead.finish(255);
  await startup;

  assert.equal(state.connection.device().state, 'offline');
  assert.equal(state.connection.device().reason, 'dropped');
  assert.ok(state.connection.device().retryAt);
  await state.connection.stop();
});

test('stop invalidates a startup waiting for a port before it can spawn again', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const port = deferred();
  const state = sshFixture(t, { findOpenPort: () => port.promise });
  const startup = state.connection.start();
  await tick();
  assert.equal(state.connection.device().stage, 'forward');

  await state.connection.stop();
  const callsAfterStop = state.calls.length;
  port.resolve(42002);
  await startup;

  assert.equal(state.calls.length, callsAfterStop);
  await state.connection.start();
  assert.equal(state.calls.length, callsAfterStop);
  await state.connection.retry();
  assert.equal(state.calls.length, callsAfterStop);
});

test('retry on a stopped connection does not re-enter start', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t);
  await state.connection.start();
  await state.connection.stop();
  let started = false;
  state.connection.start = () => {
    started = true;
    return Promise.resolve();
  };

  await state.connection.retry();

  assert.equal(started, false);
});

test('SSH connection walks fixed stages, keeps secrets out of events, and pins every ssh option', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t);
  assert.throws(() => state.connection.terminal('/remote/work'), error => (
    coded(error, 'device_offline')
  ));
  await state.connection.start();

  assert.deepEqual(state.events.map(event => event.stage).filter(Boolean), [
    'ssh', 'backend', 'forward', 'check',
  ]);
  assert.deepEqual(state.connection.device(), {
    state: 'ready', stage: null, reason: null, detail: null, retryAt: null,
    version: '0.2.0', capabilities: ['files'], missing: ['standalone-tools'],
    backendProtocol: null, protocolGap: null, unknownCapabilities: [], homeBridge: null,
  });
  assert.deepEqual(state.connection.connection(), {
    baseUrl: 'http://127.0.0.1:41000', token: 'remote-secret-token',
  });
  const terminal = state.connection.terminal('/remote/work');
  assert.equal(state.calls.every(call => call.command === terminal.executable), true);
  assert.equal(terminal.environmentPath, process.env.PATH);
  assert.equal(terminal.args.includes('-tt'), true);
  assert.equal(terminal.args.at(terminal.args.lastIndexOf('--') + 1), 'user@mouse-one');
  assert.equal(terminal.args.at(-1), `cd -- '/remote/work' && exec "$SHELL" -l`);
  assert.equal(state.connection.terminal('').args.at(-1), 'exec "$SHELL" -l');
  assert.doesNotMatch(JSON.stringify(state.events), /remote-secret-token|token file|touch nope/);
  const install = state.connection.installationTransport();
  assert.equal(install.args.includes(`ControlPath=${state.connection.socketPath}`), true);
  assert.equal(install.target, 'user@mouse-one');

  for (const { args, options } of state.calls) {
    assert.equal(options.shell, false);
    assert.equal(args.includes('-o'), true);
    assert.equal(args.includes('BatchMode=yes'), true);
    assert.equal(args.some(value => value.startsWith('ControlMaster=')), true);
    assert.equal(args.some(value => value.startsWith('ControlPath=')), true);
    assert.equal(args.some(value => /StrictHostKeyChecking=no/.test(value)), false);
    assert.equal(args.at(args.lastIndexOf('--') + 1), 'user@mouse-one');
  }
  const forward = state.calls.find(call => call.args.includes('forward'));
  assert.equal(forward.args.some(value => value === '127.0.0.1:41000:127.0.0.1:3210'), true);
  const tokenRead = state.calls.find(call => call.args.at(-1).includes('/tmp/token'));
  assert.match(tokenRead.args.at(-1), /'\/tmp\/token file'"'"';\$\(touch nope\)\nnext'/);
  assert.equal(path.dirname(state.connection.socketPath), state.root);
  assert.doesNotMatch(state.connection.socketPath, /user|mouse-one/);
  assertPrivateFile(state.root, () => assert.equal(fs.statSync(state.root).mode & 0o777, 0o700));

  await state.connection.stop();
  assert.equal(state.masters[0].killed, true);
  assert.equal(fs.existsSync(state.connection.socketPath), false);
});

test('one live SSH master admits terminals in backend-down and keeps offline closed', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t, { serverOutput: 'null', retryBaseMs: 60_000, monitorMs: 60_000 });
  await state.connection.start();
  assert.equal(state.connection.device().state, 'backend_down');
  assert.throws(() => state.connection.connection(), error => coded(error, 'device_offline'));
  assert.equal(
    state.connection.terminal('/remote/work').args.at(-1),
    `cd -- '/remote/work' && exec "$SHELL" -l`,
  );
  assert.equal(state.connection.terminal('').args.at(-1), 'exec "$SHELL" -l');

  state.masters[0].finish(255);
  await tick();
  assert.equal(state.connection.device().state, 'offline');
  assert.throws(() => state.connection.terminal(''), error => coded(error, 'device_offline'));
  await state.connection.stop();
});

test('backend restart resets failure, runs once, and immediately refreshes the same master', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const restartGate = deferred();
  const actions = [];
  let restartChild;
  const state = sshFixture(t, {
    monitorMs: 60_000,
    command(command, child) {
      if (command === 'systemctl --user show mousecrew-server.service -p LoadState') {
        child.finish(0, 'LoadState=loaded\n');
        return true;
      }
      if (command === 'systemctl --user reset-failed mousecrew-server.service') {
        actions.push('reset-failed');
        child.finish(0);
        return true;
      }
      if (command === 'systemctl --user restart mousecrew-server.service') {
        actions.push('restart');
        restartChild = child;
        restartGate.promise.then(() => child.finish(0));
        return true;
      }
      return false;
    },
  });
  state.setServer(null);
  await state.connection.start();
  assert.equal(state.connection.device().state, 'backend_down');

  const first = state.connection.restartBackend();
  for (let attempt = 0; attempt < 10 && !restartChild; attempt += 1) await tick();
  assert.ok(restartChild);
  const second = state.connection.restartBackend();
  let secondResult;
  second.then(result => { secondResult = result; });
  await tick();
  let concurrentError;
  try {
    assert.deepEqual(secondResult, { ok: false, reason: 'already_restarting' });
  } catch (error) {
    concurrentError = error;
  }
  state.setServer({ port: 4321, tokenFile: '/tmp/restarted-token' });
  state.setToken('restarted-token');
  restartGate.resolve();

  assert.deepEqual(await first, { ok: true });
  await second;
  if (concurrentError) throw concurrentError;
  assert.deepEqual(actions, ['reset-failed', 'restart']);
  assert.equal(state.connection.device().state, 'ready');
  assert.equal(state.connection.connection().token, 'restarted-token');
  assert.equal(state.masters.length, 1);
  await state.connection.stop();
});

test('backend restart reports service and systemd failures without retrying the command', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  for (const [show, expected] of [
    ['LoadState=not-found\n', { ok: false, reason: 'not_a_service' }],
    ['LoadState=masked\n', {
      ok: false, reason: 'restart_failed', detail: 'LoadState=masked',
    }],
  ]) {
    const state = sshFixture(t, {
      monitorMs: 60_000,
      command(command, child) {
        if (!command.startsWith('systemctl --user show ')) return false;
        child.finish(0, show);
        return true;
      },
    });
    await state.connection.start();
    assert.deepEqual(await state.connection.restartBackend(), expected);
    assert.equal(state.calls.filter(call => call.args.at(-1).includes(' reset-failed ')).length, 0);
    assert.equal(state.calls.filter(call => call.args.at(-1).includes(' restart ')).length, 0);
    await state.connection.stop();
  }

  const detail = `${'x'.repeat(250)}\nsecret second line`;
  const failed = sshFixture(t, {
    monitorMs: 60_000,
    command(command, child) {
      if (command.startsWith('systemctl --user show ')) child.finish(0, 'LoadState=loaded\n');
      else if (command.includes(' reset-failed ')) child.finish(1, '', detail);
      else return false;
      return true;
    },
  });
  await failed.connection.start();
  assert.deepEqual(await failed.connection.restartBackend(), {
    ok: false, reason: 'restart_failed', detail: 'x'.repeat(200),
  });
  assert.equal(failed.calls.filter(call => call.args.at(-1).includes(' reset-failed ')).length, 1);
  assert.equal(failed.calls.filter(call => call.args.at(-1).includes(' restart ')).length, 0);
  await failed.connection.stop();
});

test('ready backend restart uses its existing master and returns ready', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const actions = [];
  const state = sshFixture(t, {
    monitorMs: 60_000,
    command(command, child) {
      if (command.startsWith('systemctl --user show ')) child.finish(0, 'LoadState=loaded\n');
      else if (command.includes(' reset-failed ')) {
        actions.push('reset-failed');
        child.finish(0);
      } else if (command.includes(' restart ')) {
        actions.push('restart');
        child.finish(0);
      } else return false;
      return true;
    },
  });
  await state.connection.start();
  assert.equal(state.connection.device().state, 'ready');
  assert.deepEqual(await state.connection.restartBackend(), { ok: true });
  assert.deepEqual(actions, ['reset-failed', 'restart']);
  assert.equal(state.connection.device().state, 'ready');
  assert.equal(state.masters.length, 1);
  await state.connection.stop();
});

test('master loss during backend restart returns device_offline without retrying the restart', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  let restartChild;
  const state = sshFixture(t, {
    retryBaseMs: 60_000,
    monitorMs: 60_000,
    command(command, child) {
      if (command.startsWith('systemctl --user show ')) child.finish(0, 'LoadState=loaded\n');
      else if (command.includes(' reset-failed ')) child.finish(0);
      else if (command.includes(' restart ')) restartChild = child;
      else return false;
      return true;
    },
  });
  await state.connection.start();
  const restarting = state.connection.restartBackend();
  for (let attempt = 0; attempt < 10 && !restartChild; attempt += 1) await tick();
  state.masters[0].finish(255);
  await assert.rejects(restarting, error => coded(error, 'device_offline'));
  assert.equal(state.calls.filter(call => call.args.at(-1).includes(' restart ')).length, 1);
  await state.connection.stop();
});

test('backend tail returns bounded runtime and service logs with independent availability', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const activeRecord = JSON.stringify({
    at: '2026-11-02T00:00:00.000Z', version: '0.2.0', code: 'MODULE_NOT_FOUND',
    message: 'failed attempt while another backend is live', stack: 'Error: failed attempt',
  });
  const longLine = label => `${label}:${'x'.repeat(20_000)}`;
  const logLines = Array.from({ length: 65 }, (_, index) => longLine(`log-${index}`));
  const journalLines = Array.from({ length: 35 }, (_, index) => longLine(`journal-${index}`));
  const state = sshFixture(t, {
    monitorMs: 60_000,
    startFailureCode: 0,
    startFailureOutput: activeRecord,
    command(command, child) {
      if (command.startsWith('tail -n 60 ')) child.finish(0, `${logLines.join('\n')}\n`);
      else if (command.startsWith('systemctl --user show ')) child.finish(0, 'LoadState=loaded\n');
      else if (command.startsWith('journalctl --user ')) {
        child.finish(0, `${journalLines.join('\n')}\n`);
      } else return false;
      return true;
    },
  });
  state.setServer({
    port: 3210,
    tokenFile: '/tmp/token',
    logFile: "/tmp/log file';$(touch nope)",
  });
  await state.connection.start();
  const result = await state.connection.backendTail();
  assert.ok(Array.isArray(result.log.lines), JSON.stringify(result.log));
  assert.equal(result.log.lines.length, 60);
  assert.equal(result.log.lines[0].length, 2_000);
  assert.match(result.log.lines[0], /^log-5:/);
  assert.equal(result.log.lines.at(-1).length, 2_000);
  assert.match(result.log.lines.at(-1), /^log-64:/);
  assert.equal(result.service.state, 'installed');
  assert.ok(Array.isArray(result.service.journal.lines), JSON.stringify(result.service.journal));
  assert.equal(result.service.journal.lines.length, 30);
  assert.equal(result.service.journal.lines[0].length, 2_000);
  assert.match(result.service.journal.lines[0], /^journal-5:/);
  assert.equal(result.service.journal.lines.at(-1).length, 2_000);
  assert.match(result.service.journal.lines.at(-1), /^journal-34:/);
  assert.equal(result.startFailure, null);
  assert.equal(state.calls.some(call => call.args.at(-1).includes('last-start-failure.json')), false);
  const tailCall = state.calls.find(call => call.args.at(-1).startsWith('tail -n 60 '));
  assert.match(tailCall.args.at(-1), /'\/tmp\/log file'"'"';\$\(touch nope\)'$/);
  await state.connection.stop();

  const staleRuntime = sshFixture(t, {
    startFailureCode: 0,
    startFailureOutput: activeRecord,
    fetch: async () => ({ ok: false }),
    monitorMs: 60_000,
    command(command, child) {
      if (command.startsWith('tail -n 60 ')) child.finish(0, 'previous log\n');
      else if (command.startsWith('systemctl --user show ')) child.finish(0, 'LoadState=not-found\n');
      else return false;
      return true;
    },
  });
  staleRuntime.setServer({ port: 3210, tokenFile: '/tmp/token', logFile: '/tmp/server.log' });
  await staleRuntime.connection.start();
  assert.equal(staleRuntime.connection.device().state, 'backend_down');
  assert.deepEqual(await staleRuntime.connection.backendTail(), {
    log: { lines: ['previous log'] },
    service: { state: 'not_installed' },
    startFailure: {
      at: '2026-11-02T00:00:00.000Z', version: '0.2.0', kind: 'missing_dependency',
      code: 'MODULE_NOT_FOUND', message: 'failed attempt while another backend is live',
    },
  });
  assert.equal(
    staleRuntime.calls.some(call => call.args.at(-1).includes('last-start-failure.json')),
    true,
  );
  await staleRuntime.connection.stop();

  const unavailable = sshFixture(t, {
    serverCode: 44,
    monitorMs: 60_000,
    command(command, child) {
      if (!command.startsWith('systemctl --user show ')) return false;
      child.finish(0, 'LoadState=not-found\n');
      return true;
    },
  });
  await unavailable.connection.start();
  assert.deepEqual(await unavailable.connection.backendTail(), {
    log: { unavailable: 'no_runtime_record' },
    service: { state: 'not_installed' },
    startFailure: null,
  });
  await unavailable.connection.stop();

  const failedReads = sshFixture(t, {
    serverOutput: '{broken',
    monitorMs: 60_000,
    command(command, child) {
      if (command.startsWith('systemctl --user show ')) child.finish(1, '', 'show failed');
      else return false;
      return true;
    },
  });
  await failedReads.connection.start();
  assert.deepEqual(await failedReads.connection.backendTail(), {
    log: { unavailable: 'read_failed' }, service: { state: 'unknown' }, startFailure: null,
  });
  await failedReads.connection.stop();
});

test('start failure parser classifies in contract order, redacts secrets, and fails closed', () => {
  const cases = [
    ['EADDRINUSE SQLITE_BUSY', 'port_in_use'],
    ['SyntaxError in /tmp/config.json SQLITE_BUSY', 'config_invalid'],
    ["SyntaxError: Expected property name in JSON", 'config_invalid'],
    ['startup refused: agent roster is invalid: runner pi needs pi config', 'config_invalid'],
    ['startup refused: 这台电脑上已经有后台在跑（后台版，PID 999，http://127.0.0.1:8787），先停掉它再打开桌面 App', 'server_active'],
    ['startup refused: 这台电脑上的桌面 App 正在跑（PID 999，http://127.0.0.1:8787），先停掉它再起后台版', 'unknown'],
    ['startup refused: home-bridge.json is unreadable or invalid JSON', 'config_invalid'],
    ['telegramFile must be a non-empty path when configured', 'unknown'],
    ['startup refused: telegramFile must be a non-empty path when configured', 'unknown'],
    ['startup refused: agents.json invalid', 'config_invalid'],
    ["startup refused: Expected property name in JSON", 'config_invalid'],
    ['SQLITE_BUSY SQLITE_CORRUPT', 'db_locked'],
    ['ERR_SQLITE_ERROR database is locked SQLITE_CORRUPT', 'db_locked'],
    ['startup refused: database table is locked', 'db_locked'],
    ['SQLITE_CORRUPT NODE_MODULE_VERSION', 'db_corrupt'],
    ['ERR_SQLITE_ERROR file is not a database NODE_MODULE_VERSION', 'db_corrupt'],
    [`startup refused: 库坏了（database disk image is malformed）。最近一份备份在 ${path.join(os.homedir(), 'Library', 'Application Support', 'mousecrew-desktop', 'data', 'mousecrew.db.daily-2026-11-12T04-12-33-123Z')}（2026-11-12 05:12）`, 'db_corrupt'],
    ['startup refused: 库坏了（file is not a database）。最近一份备份在 C:\\Users\\u\\AppData\\Roaming\\mousecrew\\data\\mousecrew.db.daily-2026-11-12T04-12-33-123Z（2026-11-12 05:12）', 'db_corrupt'],
    ['startup refused: 库坏了（database disk image is malformed）。最近一份备份在 /home/u/.config/mousecrew/data/mousecrew.db.daily-2026-11-12T04-12-33-123Z（2026-11-12 05:12）', 'db_corrupt'],
    ['startup refused: home_queue_unreadable EACCES', 'permission_denied'],
    ['NODE_MODULE_VERSION MODULE_NOT_FOUND', 'native_module_mismatch'],
    ['MODULE_NOT_FOUND EACCES', 'missing_dependency'],
    ['EACCES ENOSPC', 'permission_denied'],
    ['ENOSPC', 'disk_full'],
    ['something else', 'unknown'],
  ];
  for (const [text, expected] of cases) assert.equal(startFailure.classify(text), expected);

  assert.deepEqual(startFailure('{broken'), { unavailable: true });
  assert.deepEqual(startFailure(JSON.stringify({ at: 'now' })), { unavailable: true });
  assert.deepEqual(startFailure('x'.repeat(startFailure.MAX_BYTES + 1)), { unavailable: true });

  const secret = ['sk', 'abcdefghijklmnopqrst'].join('-');
  const shortSecret = ['sk', 'a'].join('-');
  const hex = '0123456789abcdef0123456789abcdef01234567';
  const bearerDouble = 'double secret value';
  const bearerSingle = 'single secret value';
  const bearerEscaped = 'escaped secret value';
  const parsed = startFailure(JSON.stringify({
    at: '2026-11-02T00:00:00.000Z', version: '0.2.0',
    code: `MODULE_NOT_FOUND KEY_${shortSecret} x${secret}`,
    message: `Cannot find module tok_${hex} 0x${hex} key${hex} ${hex}zz ${hex}_v2 Bearer "${bearerDouble}" Bearer '${bearerSingle}' Authorization: Bearer \\"${bearerEscaped}\\" ${shortSecret}\\secret-value /mnt/disk-usage/x xsk-a`,
    stack: 'Unexpected token \'h\', ..."assword": \nhunter2-ve"... is not valid JSON',
  }));
  assert.equal(parsed.kind, 'missing_dependency');
  const redacted = [parsed.code, parsed.message].join('\n');
  for (const value of [
    secret, `x${secret}`, `KEY_${shortSecret}`, `${shortSecret}\\secret-value`,
    hex, bearerDouble, bearerSingle, bearerEscaped,
  ]) {
    assert.equal(redacted.includes(value), false, `unredacted startup failure value: ${value}`);
  }
  assert.match(parsed.message, /Cannot find module/);
  assert.match(parsed.message, /\/mnt\/disk-usage\/x/);
  assert.match(parsed.message, /xsk-a/);
  assert.equal(
    startFailure.redact('/home/disk-usage-with-a-very-long-name/config.json'),
    '/home/disk-usage-with-a-very-long-name/config.json',
  );
});

test('start failure classifier recognizes real node:sqlite lock and corrupt errors', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-start-failure-sqlite-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const classifyError = (error, expected) => {
    const record = startFailure(JSON.stringify({
      at: '2026-11-02T00:00:00.000Z', version: '0.2.0', code: error.code,
      message: error.message, stack: error.stack,
    }));
    assert.equal(record.kind, expected);
    assert.equal(startFailure.classify(`startup refused: ${error.message}`), expected);
  };

  const dbFile = path.join(root, 'locked.db');
  const owner = new DatabaseSync(dbFile);
  owner.exec('CREATE TABLE example(x); BEGIN EXCLUSIVE');
  const second = new DatabaseSync(dbFile);
  let lockError;
  try {
    second.exec('PRAGMA journal_mode = WAL');
  } catch (error) {
    lockError = error;
  } finally {
    second.close();
    owner.exec('ROLLBACK');
    owner.close();
  }
  assert.equal(lockError?.code, 'ERR_SQLITE_ERROR');
  assert.match(lockError.message, /database is locked/i);
  classifyError(lockError, 'db_locked');
  t.diagnostic(`node:sqlite lock: ${lockError.code}: ${lockError.message}`);

  const brokenFile = path.join(root, 'broken.db');
  fs.writeFileSync(brokenFile, 'not a database'.repeat(100));
  let corrupt;
  let corruptError;
  try {
    corrupt = new DatabaseSync(brokenFile);
    corrupt.exec('PRAGMA journal_mode = WAL');
  } catch (error) {
    corruptError = error;
  } finally {
    corrupt?.close();
  }
  assert.equal(corruptError?.code, 'ERR_SQLITE_ERROR');
  assert.match(corruptError.message, /file is not a database/i);
  classifyError(corruptError, 'db_corrupt');
  t.diagnostic(`node:sqlite corrupt: ${corruptError.code}: ${corruptError.message}`);
});

test('SSH start failure read distinguishes a missing record from an unreadable parent', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-start-failure-ssh-'));
  const remoteHome = path.join(root, 'home');
  const dataDir = path.join(remoteHome, '.config', 'mousecrew');
  fs.mkdirSync(remoteHome);
  t.after(() => {
    try { fs.chmodSync(dataDir, 0o700); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  const connection = Object.create(SshConnection.prototype);
  connection._borrowArgs = () => [];
  connection._isCurrent = () => true;
  connection._run = async (_run, args, limit) => {
    const result = spawnSync('/bin/sh', ['-c', args.at(-1)], {
      env: { HOME: remoteHome, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
    });
    return {
      code: result.status, stdout: result.stdout || '',
      tooLarge: Buffer.byteLength(result.stdout || '') > limit,
    };
  };

  assert.equal(await connection._startFailureRecord({}), null);
  fs.mkdirSync(dataDir, { recursive: true });
  const record = {
    at: '2026-11-02T00:00:00.000Z', version: '0.2.0', code: 'EACCES',
    message: 'blocked', stack: 'Error: blocked',
  };
  const failureFile = path.join(dataDir, 'last-start-failure.json');
  fs.writeFileSync(failureFile, JSON.stringify(record));
  assert.equal((await connection._startFailureRecord({})).kind, 'permission_denied');
  perms.restrict(dataDir, 0o000);
  try {
    assert.deepEqual(await connection._startFailureRecord({}), { unavailable: true });
  } finally {
    perms.allow(dataDir, 0o700);
  }

  fs.unlinkSync(failureFile);
  fs.mkdirSync(failureFile);
  assert.deepEqual(await connection._startFailureRecord({}), { unavailable: true });
  fs.rmdirSync(failureFile);
  const fifo = spawnSync('mkfifo', [failureFile], { encoding: 'utf8' });
  assert.equal(fifo.status, 0, fifo.stderr);
  assert.deepEqual(await connection._startFailureRecord({}), { unavailable: true });
  fs.unlinkSync(failureFile);
});

test('SSH backend tail reads start failure independently of runtime and degrades bad records', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const record = {
    at: '2026-11-02T00:00:00.000Z', version: '0.2.0', code: 'EADDRINUSE',
    message: 'port failed', stack: 'Error: port failed',
  };
  const valid = sshFixture(t, {
    serverCode: 44,
    startFailureCode: 0,
    startFailureOutput: JSON.stringify(record),
    monitorMs: 60_000,
    command(command, child) {
      if (!command.startsWith('systemctl --user show ')) return false;
      child.finish(0, 'LoadState=not-found\n');
      return true;
    },
  });
  await valid.connection.start();
  assert.deepEqual(await valid.connection.backendTail(), {
    log: { unavailable: 'no_runtime_record' },
    service: { state: 'not_installed' },
    startFailure: {
      at: record.at, version: record.version, kind: 'port_in_use',
      code: record.code, message: record.message,
    },
  });
  await valid.connection.stop();

  const broken = sshFixture(t, {
    serverCode: 44,
    startFailureCode: 0,
    startFailureOutput: '{broken',
    monitorMs: 60_000,
    command(command, child) {
      if (!command.startsWith('systemctl --user show ')) return false;
      child.finish(1, '', 'failed');
      return true;
    },
  });
  await broken.connection.start();
  assert.deepEqual((await broken.connection.backendTail()).startFailure, { unavailable: true });
  await broken.connection.stop();

  for (const startFailureOutput of [
    'x'.repeat(startFailure.MAX_BYTES + 1),
    JSON.stringify({ at: record.at, version: record.version, code: record.code, message: 42, stack: '' }),
  ]) {
    const unreadable = sshFixture(t, {
      serverCode: 44,
      startFailureCode: 0,
      startFailureOutput,
      monitorMs: 60_000,
      command(command, child) {
        if (!command.startsWith('systemctl --user show ')) return false;
        child.finish(0, 'LoadState=not-found\n');
        return true;
      },
    });
    await unreadable.connection.start();
    assert.deepEqual((await unreadable.connection.backendTail()).startFailure, { unavailable: true });
    await unreadable.connection.stop();
  }
});

test('relative SSH PATH resolves to the same executable across terminal working directories', (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-relative-ssh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launcher = path.join(root, 'launcher');
  const home = path.join(root, 'home');
  const relativeBin = 'relative-bin';
  const launcherBin = path.join(launcher, relativeBin);
  const homeBin = path.join(home, relativeBin);
  fs.mkdirSync(launcherBin, { recursive: true });
  fs.mkdirSync(homeBin, { recursive: true });
  const masterSsh = path.join(launcherBin, 'ssh');
  fs.writeFileSync(masterSsh, '#!/bin/sh\nprintf "MASTER_SSH\\n"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(homeBin, 'ssh'), '#!/bin/sh\nprintf "OTHER_SSH\\n"\n', {
    mode: 0o700,
  });

  const originalCwd = process.cwd();
  const originalPath = process.env.PATH;
  let connection;
  try {
    process.chdir(launcher);
    process.env.PATH = `${relativeBin}${path.delimiter}/usr/bin${path.delimiter}/bin`;
    connection = new SshConnection({
      id: 'relative-path-device',
      sshTarget: 'fake-device',
      socketDir: path.join(root, 'sockets'),
      requiredCapabilities: [],
      spawn: () => { throw new Error('not used'); },
      findOpenPort: async () => 1,
      fetch: async () => ({ ok: false }),
      onChange: () => {},
    });
  } finally {
    process.chdir(originalCwd);
    process.env.PATH = originalPath;
  }

  connection.state.state = 'ready';
  connection.currentRun = {};
  connection.master = {};
  connection.localPort = 1;
  connection.token = 'test-only';
  const terminal = connection.terminal('/remote/work');
  const outputs = [launcher, home].map(cwd => {
    const result = spawnSync(terminal.executable, [], {
      cwd,
      env: { PATH: `${relativeBin}${path.delimiter}/usr/bin${path.delimiter}/bin` },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  });

  assert.equal(terminal.executable, fs.realpathSync(masterSsh));
  assert.deepEqual(outputs, ['MASTER_SSH', 'MASTER_SSH']);
});

test('fake ssh executes quoted remote cwd values literally before the login shell', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-remote-cwd-'));
  const socketDir = path.join(root, 'sockets');
  const fakeBin = path.join(__dirname, 'fake-ssh-bin');
  const loginShell = path.join(root, 'login-shell');
  fs.writeFileSync(loginShell, '#!/bin/sh\nprintf "%s\\n" "$PWD"\n', { mode: 0o700 });
  const childPath = `${fakeBin}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
  const originalPath = process.env.PATH;
  process.env.PATH = childPath;
  let connection;
  try {
    connection = new SshConnection({
      id: 'cwd-device',
      sshTarget: 'fake-device',
      socketDir,
      requiredCapabilities: [],
      spawn: () => { throw new Error('not used'); },
      findOpenPort: async () => 1,
      fetch: async () => ({ ok: false }),
      onChange: () => {},
    });
  } finally {
    process.env.PATH = originalPath;
  }
  connection.state.state = 'ready';
  connection.currentRun = {};
  connection.master = {};
  connection.localPort = 1;
  connection.token = 'test-only';
  const childEnv = {
    HOME: root,
    PATH: childPath,
    FAKE_SSH_REMOTE_HOME: root,
    FAKE_SSH_REMOTE_SHELL: loginShell,
  };
  const master = spawn(connection.sshExecutable, [
    ...connection._baseOptions(true), '-o', 'ControlPersist=no',
    '-N', '--', connection.sshTarget,
  ], { env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => {
    if (master.exitCode === null) {
      const closed = new Promise(resolve => master.once('close', resolve));
      master.kill('SIGTERM');
      await closed;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(connection.socketPath)) {
    if (Date.now() >= deadline) throw new Error('fake ssh master did not start');
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  const names = [
    'space path', "single'quote", '$(touch pwned-dollar)',
    '`touch pwned-backtick`', '; touch pwned-semicolon',
  ];
  for (const name of names) {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd);
    const terminal = connection.terminal(cwd);
    const result = spawnSync(terminal.executable, terminal.args, {
      cwd: root,
      env: childEnv,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), cwd);
  }
  for (const marker of ['pwned-dollar', 'pwned-backtick', 'pwned-semicolon']) {
    assert.equal(fs.existsSync(path.join(root, marker)), false, marker);
  }
});

test('SSH connection classifies startup failures without exposing ssh output', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const cases = [
    ['Permission denied (publickey).', 'needs_key'],
    ['Host key verification failed.', 'unknown_host'],
    ['Could not resolve hostname nowhere.invalid: nodename nor servname provided', 'unresolved'],
    ['connect to host mouse port 22: Connection refused', 'unreachable'],
  ];
  for (const [stderr, reason] of cases) {
    const state = sshFixture(t);
    state.connection.spawn = (_command, args, options) => {
      const child = new FakeChild();
      state.calls.push({ args, options, child });
      child.finish(255, '', stderr);
      return child;
    };
    await state.connection.start();
    const device = state.connection.device();
    assert.equal(device.state, 'offline');
    assert.equal(device.reason, reason);
    assert.match(device.detail, /无法|需要|确认|解析|连接/);
    assert.doesNotMatch(device.detail, /Permission denied|Host key|Could not resolve|Connection refused/);
  }
});

test('remote metadata is bounded, validates ports, and quotes every token path literally', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const quote = value => `'${value.replace(/'/g, `'"'"'`)}'`;
  for (const tokenFile of [
    '/tmp/with space', "/tmp/with'quote", '/tmp/with;semicolon', '/tmp/with$(command)',
    '/tmp/with\nnewline',
  ]) {
    const state = sshFixture(t);
    state.setServer({ port: 3210, tokenFile });
    await state.connection.start();
    assert.equal(state.connection.device().state, 'ready');
    const read = state.calls.find(call => call.args.at(-1).includes('head -c')
      && !call.args.at(-1).includes('server.json'));
    assert.equal(read.args.at(-1), `head -c 32769 -- ${quote(tokenFile)}`);
    await state.connection.stop();
  }

  for (const port of [0, 65536, 1.5, '3210']) {
    const state = sshFixture(t);
    state.setServer({ port, tokenFile: '/tmp/token' });
    await state.connection.start();
    assert.equal(state.connection.device().state, 'backend_down');
    assert.equal(state.connection.device().reason, 'no_backend');
    assert.equal(state.calls.some(call => call.args.includes('forward')), false);
    await state.connection.stop();
  }

  const oversized = sshFixture(t, { serverOutput: 'x'.repeat(40 * 1024) });
  await oversized.connection.start();
  assert.equal(oversized.connection.device().reason, 'no_backend');
  assert.ok(oversized.calls.find(call => call.args.at(-1).includes('server.json')).child.killed);
  await oversized.connection.stop();
});

test('SSH connection retries local port collisions, refreshes a restarted backend, and recovers health', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  let healthy = false;
  const state = sshFixture(t, {
    fetch: async () => healthy
      ? { ok: true, json: async () => ({ ok: true, version: '0.3.0', capabilities: ['files', 'standalone-tools'] }) }
      : { ok: false, json: async () => ({}) },
  });
  await state.connection.start();
  assert.equal(state.connection.device().state, 'backend_down');
  assert.equal(state.connection.device().reason, 'backend_unhealthy');

  healthy = true;
  state.setServer({ port: 4321, tokenFile: '/tmp/new-token' });
  state.setToken('new-remote-token');
  await state.connection.retry();
  assert.equal(state.connection.device().state, 'ready');
  assert.deepEqual(state.connection.connection(), {
    baseUrl: 'http://127.0.0.1:41001', token: 'new-remote-token',
  });
  assert.equal(state.calls.some(call => call.args.includes('cancel')), true);

  state.setServer(null);
  await state.connection.retry();
  assert.equal(state.connection.device().reason, 'no_backend');
  state.setServer({ port: 5000, tokenFile: '/tmp/back-token' });
  state.setToken('back-token');
  await state.connection.retry();
  assert.equal(state.connection.device().state, 'ready');
  await state.connection.stop();

  const collision = sshFixture(t, { forwardCode: 255, forwardError: 'Port forwarding failed' });
  await collision.connection.start();
  assert.equal(collision.connection.device().reason, 'forward_failed');
  assert.equal(collision.calls.filter(call => call.args.includes('forward')).length, 3);
  await collision.connection.stop();
});

test('a dropped master schedules backoff and two immediate retries still start one replacement', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = sshFixture(t, { now: () => 1_700_000_000_000 });
  await state.connection.start();
  const firstPort = state.connection.connection().baseUrl;
  state.masters[0].finish(255, '', 'connection dropped');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.connection.device().state, 'offline');
  assert.equal(state.connection.device().reason, 'dropped');
  assert.equal(state.connection.device().retryAt, '2023-11-14T22:13:20.020Z');

  const firstRetry = state.connection.retry();
  const secondRetry = state.connection.retry();
  assert.equal(firstRetry, secondRetry);
  await firstRetry;
  assert.equal(state.masters.length, 2);
  assert.equal(state.connection.device().state, 'ready');
  assert.notEqual(state.connection.connection().baseUrl, firstPort);
  await state.connection.stop();
});

test('Windows SSH uses independent processes and preserves the connection across forward changes', async t => {
  let stage = 'starting';
  const deadline = setTimeout(() => {
    const message = `Windows SSH fixture timed out: ${stage}, state=${connection.device().state}, calls=${calls.length}`;
    console.error(message);
    throw new Error(message);
  }, 15_000);
  t.after(() => clearTimeout(deadline));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-win-ssh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => WindowsSshExecutable({ SystemRoot: 'Z:\\missing-windows' }), /找不到可执行的 SSH 程序/);
  const calls = [];
  let port = 3200;
  let token = 'first';
  let health = true;
  let now = 0;
  let collisions = 1;
  let allocated = 41000;
  const occupied = net.createServer();
  await new Promise((resolve, reject) => occupied.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const ports = [occupied.address().port];
  const connection = new SshConnection({
    id: 'one', sshTarget: 'mouse', socketDir: root, requiredCapabilities: [],
    platform: 'win32', windowsSshExecutable: () => 'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    findOpenPort: async () => ports.length ? ports.shift() : allocated++,
    onChange() {}, now: () => now, monitorMs: 60_000,
    fetch: async () => ({ ok: health, json: async () => ({ version: '1', capabilities: [] }) }),
    spawn(command, args, options) {
      const child = new FakeChild();
      calls.push({ command, args, options, child });
      if (args.includes('-N')) {
        if (args.includes('-L') && collisions > 0) {
          collisions -= 1;
          child.finish(255, '', 'Port forwarding failed');
          return child;
        }
        const signal = args.includes('-R') ? 'remote forward success' : args.includes('-L')
          ? WIN32_FORWARD_READY : 'Entering interactive session';
        queueMicrotask(() => child.stderr.emit('data', Buffer.from(signal)));
      } else if (args.at(-1).includes('server.json')) {
        child.finish(0, JSON.stringify({ port, tokenFile: '/tmp/token' }));
      } else {
        child.finish(0, JSON.stringify({ token }));
      }
      return child;
    },
  });
  await connection.start();
  stage = 'first ready';
  assert.equal(connection.device().state, 'ready');
  assert.equal(connection.localPort, 41001);
  assert.equal(calls.some(call => call.args.some(arg => arg.includes(`${occupied.address().port}:127.0.0.1:3200`))), false);
  const master = connection.master;
  const blockedCount = calls.length;
  await assert.rejects(connection.openForward('L', occupied.address().port, 4333), error => coded(error, 'tunnel_failed'));
  await assert.rejects(connection.openLocalForward(occupied.address().port), error => coded(error, 'forward_failed'));
  assert.equal(calls.length, blockedCount);
  const ipv6Occupied = net.createServer();
  await new Promise((resolve, reject) => ipv6Occupied.once('error', reject).listen(0, '::1', resolve));
  t.after(() => new Promise(resolve => ipv6Occupied.close(resolve)));
  await assert.rejects(connection.openLocalForward(ipv6Occupied.address().port), error => coded(error, 'forward_failed'));
  assert.equal(calls.length, blockedCount + 1);
  assert.equal(calls.at(-1).child.killed, true);
  const initialCount = calls.length;
  now = 5_000;
  stage = 'refresh';
  await connection._refreshOnce();
  assert.equal(calls.length, initialCount);
  stage = 'open forward';
  const forward = await connection.openForward('R', 4222, 4333);
  assert.equal(forward.master, master);
  assert.equal(connection.forwardActive(forward), true);
  stage = 'close forward';
  await connection.closeForward(forward);
  assert.equal(connection.forwardActive(forward), false);
  port = 3300;
  token = 'second';
  health = false;
  stage = 'refresh changed port';
  await connection._refreshOnce();
  assert.equal(connection.master, master);
  assert.equal(connection.remotePort, 3300);
  health = true;
  stage = 'restore health';
  await connection._refreshOnce();
  assert.equal(connection.device().state, 'ready');
  master.finish(255, '', 'connection dropped');
  await tick();
  assert.equal(connection.device().reason, 'dropped');
  stage = 'retry';
  await connection.retry();
  assert.equal(connection.device().state, 'ready');
  assert.notEqual(connection.master, master);
  assert.ok(calls.every(call => call.command.endsWith('System32\\OpenSSH\\ssh.exe')));
  assert.ok(calls.every(call => !call.args.includes('-O') && call.args.includes('--')));
  stage = 'stop';
  await connection.stop();
  assert.equal(connection.processes.size, 0);
});

test('Windows callback forward reopens after a child exits and reports reopening failure', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-callback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const children = [];
  let fail = false;
  const ssh = new SshConnection({
    id: 'one', sshTarget: 'mouse', socketDir: root, requiredCapabilities: [],
    platform: 'win32', windowsSshExecutable: () => 'fake-ssh', onChange() {}, findOpenPort: async () => 54321,
    spawn() {
      const child = new FakeChild();
      children.push(child);
      if (fail) child.finish(255);
      else queueMicrotask(() => child.stderr.emit('data', Buffer.from(WIN32_FORWARD_READY)));
      return child;
    },
  });
  ssh.currentRun = {};
  const master = new FakeChild();
  ssh.master = master;
  ssh.state.state = 'ready';
  ssh.localPort = 54321;
  ssh.token = 'fake';
  const manager = new LoginCallbackForward({
    fetchImpl: async () => ({ ok: true, json: async () => ({ active: { loginId: 'L' } }) }), timeoutMs: 100,
  });
  try {
    await manager.open('one', ssh, 'L', port);
    assert.equal(children.length, 2);
    children[0].finish(255);
    await tick();
    await manager.open('one', ssh, 'L', port);
    assert.equal(children.length, 4);
    assert.equal(children[1].killed, true);
    assert.equal(ssh.master, master);
    children[2].finish(255);
    await tick();
    fail = true;
    await assert.rejects(manager.open('one', ssh, 'L', port), error => coded(error, 'forward_failed'));
    assert.equal(children[3].killed, true);
    assert.equal(ssh.master, master);
  } finally {
    const record = manager.records.get('one');
    if (record) await manager._close('one', record);
    await ssh.stop();
  }
});

test('Windows local forward opens only after ssh has the listener, and a failed bind reports no tunnel', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-win-forward-ready-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const timers = [];
  const children = [];
  let bindFailed = false;
  const ssh = new SshConnection({
    id: 'one', sshTarget: 'mouse', socketDir: root, requiredCapabilities: [],
    platform: 'win32', windowsSshExecutable: () => 'fake-ssh', onChange() {}, findOpenPort: async () => 54321,
    setTimer(fn, ms) { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; },
    clearTimer(timer) { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); },
    spawn() {
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() => child.stderr.emit('data', Buffer.from(WIN32_FORWARD_LISTEN_LINE)));
      if (bindFailed) child.finish(255, '', 'bind: Address already in use');
      return child;
    },
  });
  ssh.currentRun = {};
  ssh.master = new FakeChild();
  ssh.state.state = 'ready';
  ssh.localPort = 54321;
  ssh.token = 'fake';
  t.after(() => ssh.stop());
  let settled = null;
  const pending = ssh.openForward('L', port, 4333);
  pending.then(() => { settled = 'opened'; }, error => { settled = error; });
  await tick();
  await tick();
  assert.equal(settled, null, 'ssh 只打了 bind 之前那句，不许当开好了');
  const cap = timers.find(timer => timer.ms === 8_000);
  assert.ok(cap, '还在等 ssh 建好 listener，没提前判成成功');
  cap.fn();
  await assert.rejects(pending, error => coded(error, 'tunnel_failed'));
  assert.equal(children[0].killed, true);
  bindFailed = true;
  await assert.rejects(ssh.openForward('L', port, 4333), error => coded(error, 'tunnel_failed'));
  assert.equal(children.length, 2);
});

test('Windows local forward also opens when the bundled pre-9.2 OpenSSH prints the old listener line', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-win-forward-old-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const children = [];
  const ssh = new SshConnection({
    id: 'one', sshTarget: 'mouse', socketDir: root, requiredCapabilities: [],
    platform: 'win32', windowsSshExecutable: () => 'fake-ssh', onChange() {}, findOpenPort: async () => 54321,
    spawn() {
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() => child.stderr.emit('data', Buffer.from(WIN32_FORWARD_READY_PRE_9_2)));
      return child;
    },
  });
  ssh.currentRun = {};
  ssh.master = new FakeChild();
  ssh.state.state = 'ready';
  ssh.localPort = 54321;
  ssh.token = 'fake';
  t.after(() => ssh.stop());
  const forward = await ssh.openForward('L', port, 4333);
  assert.equal(forward.child, children[0]);
  assert.equal(children[0].killed, false);
});

test('device service on Windows adds the device and starts its connection', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-devices-win32-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contents = { isDestroyed: () => false, mainFrame: {} };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  let connections = 0;
  class FakeSsh {
    constructor() { connections += 1; }
    start() { return Promise.resolve(); }
    device() { return { state: 'connecting' }; }
  }
  const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
  const devices = new DeviceService({
    registry,
    server: { connection: () => ({}), deviceStatus: () => ({ state: 'ready' }) },
    mainWindow: () => ({ webContents: contents, isDestroyed: () => false }),
    sendEvent() {}, restartLocal() {}, Connection: FakeSsh,
    socketRoot: path.join(root, 'sockets'), platform: 'win32',
  });
  const added = devices.addDevice(event, { sshTarget: 'fake' });
  assert.equal(added.sshTarget, 'fake');
  assert.equal(registry.list().length, 1);
  assert.equal(connections, 1);
});

test('device service owns local state, persistence, and main-window authorization', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-device-service-local-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localLogFile = path.join(root, 'server-log.jsonl');
  fs.writeFileSync(localLogFile, `${Array.from({ length: 65 }, (_, index) => `local-${index}`).join('\n')}\n`);
  const window = { isDestroyed: () => false, webContents: new EventEmitter() };
  window.webContents.isDestroyed = () => false;
  window.webContents.mainFrame = {};
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const outside = { sender: new EventEmitter(), senderFrame: {} };
  let localStatus = { state: 'starting', detail: null, version: null, capabilities: [] };
  let statusListener;
  const server = {
    connection: () => ({ baseUrl: 'http://127.0.0.1:3000', token: 'local-token' }),
    deviceStatus: () => localStatus,
    backendLogFile: () => localLogFile,
    onStatus(listener) { statusListener = listener; return () => { statusListener = null; }; },
  };
  let localRestarts = 0;
  const events = [];
  const service = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(root, 'devices.json'), randomUUID: () => 'remote-1' }),
    server,
    mainWindow: () => window,
    sendEvent: devices => events.push(devices),
    restartLocal: async () => { localRestarts += 1; },
    socketRoot: path.join(root, 'short'),
  });
  service.start();

  assert.equal(service.listDevices(event)[0].id, 'local');
  assert.equal(service.listDevices(event)[0].name, '这台电脑');
  assert.equal(service.listDevices(event)[0].state, 'connecting');
  assert.deepEqual(service.connection(event), {
    baseUrl: 'http://127.0.0.1:3000', token: 'local-token',
  });
  assert.deepEqual(await service.restartBackend(event, 'local'), { ok: true, via: 'menu' });
  assert.equal(localRestarts, 1);
  const localTail = service.backendTail(event, 'local');
  assert.equal(localTail.log.lines.length, 60);
  assert.equal(localTail.log.lines[0], 'local-5');
  assert.equal(localTail.log.lines.at(-1), 'local-64');
  assert.deepEqual(localTail.service, { state: 'not_installed' });
  assert.equal(localTail.startFailure, null);

  localStatus = {
    state: 'ready', detail: null, version: '0.2.0', capabilities: ['files'],
    failure: { at: '2026-11-02T00:00:00.000Z', kind: 'config_invalid', message: 'bad config' },
  };
  statusListener(localStatus);
  const local = events.at(-1)[0];
  assert.equal(local.state, 'ready');
  assert.deepEqual(local.missing, ['standalone-tools', 'logs', 'agent-status-detail', 'agent-restart-wake']);
  assert.deepEqual(service.backendTail(event, 'local').startFailure, localStatus.failure);
  assert.doesNotMatch(JSON.stringify(events), /local-token|remote-token/);

  for (const call of [
    () => service.listDevices(outside),
    () => service.addDevice(outside, { sshTarget: 'two' }),
    () => service.renameDevice(outside, 'local', '不能改'),
    () => service.renameDevice({ ...event, senderFrame: {} }, 'local', '不能改'),
  ]) assert.throws(call, error => coded(error, 'forbidden'));
  const nameFile = path.join(root, 'local-device-name.json');
  assert.equal(fs.existsSync(nameFile), false, 'other windows cannot write the name');
  const eventCount = events.length;
  let hubChanges = 0;
  service.setHubService({ changed: () => { hubChanges++; }, beforeDisconnect() {} });
  assert.equal(hubChanges, 1);
  assert.deepEqual(service.renameDevice(event, 'local', '  本机新名  '), { ...local, name: '本机新名' });
  assert.deepEqual(service.listDevices(event)[0], { ...local, name: '本机新名' });
  assert.deepEqual(service.hubDevices()[0], local);
  assert.equal(hubChanges, 1);
  assert.equal(events.length, eventCount + 1);
  assert.equal(events.at(-1)[0].name, '本机新名');
  fs.writeFileSync(nameFile, '{broken');
  assert.equal(service.listDevices(event)[0].name, '这台电脑');
  assert.throws(() => service.renameDevice(event, 'local', '拒绝覆盖'), error => coded(error, 'name_read_failed'));
  assert.equal(events.length, eventCount + 1);
  for (const call of [
    () => service.removeDevice(event, 'local'),
    () => service.setDeviceEnabled(event, 'local', false),
  ]) await assert.rejects(call, error => coded(error, 'local_device'));

  fs.unlinkSync(localLogFile);
  assert.deepEqual(service.backendTail(event, 'local').log, { unavailable: 'no_runtime_record' });
  fs.mkdirSync(localLogFile);
  assert.deepEqual(service.backendTail(event, 'local').log, { unavailable: 'read_failed' });
  await service.destroy();
});

test('a long local display name does not change the name registered when switching home', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-home-display-'));
  let service;
  t.after(async () => {
    try { await service?.destroy(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
  const contents = { mainFrame: {}, isDestroyed: () => false };
  service = new DeviceService({ registry,
    server: { connection() {}, deviceStatus: () => ({ state: 'ready' }) },
    mainWindow: () => ({ webContents: contents, isDestroyed: () => false }),
    sendEvent() {}, restartLocal() {}, socketRoot: path.join(root, 'sockets'),
  });
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const pickHome = async label => {
    const names = [];
    const selection = new HubSelection({ file: path.join(root, `${label}.json`),
      privateFiles: null,
      files: { read: async () => ({ config: null, key: null }), owned: () => true, write: async () => {},
        fingerprints: () => ({ configFingerprint: 'config', keyFingerprint: 'key' }) },
      devices: () => [...service.hubDevices(), { id: 'test-home', state: 'ready' }],
      request: async (_, method, route, body) => {
        if (route === '/api/group-names') return { app: '测试群' };
        if (route === '/api/device-keys' && method === 'GET') return { devices: [] };
        assert.deepEqual([method, route], ['POST', '/api/device-keys']);
        names.push(body.name);
        if (body.name.length > 200) throw new Error('device name too long');
        return { id: 'test-member', key: 'test-placeholder' };
      },
      findOpenPort: async () => 12345, restart: async () => {}, logger() {},
      planRoutes: async () => ({ members: new Map([['local', { route: 'ssh', url: 'http://127.0.0.1:12345/' }]]) }),
    });
    const result = await selection.configure('test-home', ['local', 'test-home']);
    return { names, rolledBack: result.rolledBack, errors: [...result.errors], home: selection.snapshot().homeDeviceId };
  };
  const control = await pickHome('default');
  assert.deepEqual(control, { names: ['这台电脑'], rolledBack: false, errors: [], home: 'test-home' });
  const alias = '机'.repeat(201);
  assert.equal(service.renameDevice(event, 'local', alias).name, alias);
  assert.equal(service.listDevices(event)[0].name, alias);
  assert.equal(new DeviceRegistry({ file: registry.file }).localName(), alias);
  assert.deepEqual(await pickHome('renamed'), control);
});

test('device service owns one remote connection and refuses outsiders for it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-device-service-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localLogFile = path.join(root, 'server-log.jsonl');
  fs.writeFileSync(localLogFile, `${Array.from({ length: 65 }, (_, index) => `local-${index}`).join('\n')}\n`);
  const window = { isDestroyed: () => false, webContents: new EventEmitter() };
  window.webContents.isDestroyed = () => false;
  window.webContents.mainFrame = {};
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const outside = { sender: new EventEmitter(), senderFrame: {} };
  let localStatus = { state: 'starting', detail: null, version: null, capabilities: [] };
  let statusListener;
  const server = {
    connection: () => ({ baseUrl: 'http://127.0.0.1:3000', token: 'local-token' }),
    deviceStatus: () => localStatus,
    backendLogFile: () => localLogFile,
    onStatus(listener) { statusListener = listener; return () => { statusListener = null; }; },
  };
  const connections = [];
  let localRestarts = 0;
  class FakeConnection {
    constructor(options) {
      this.options = options;
      this.started = 0;
      this.stopped = 0;
      this.retried = 0;
      this.status = { state: 'connecting', stage: 'ssh', reason: null, detail: null, retryAt: null, version: null, capabilities: [], missing: [] };
      connections.push(this);
    }
    start() { this.started += 1; return Promise.resolve(); }
    stop() { this.stopped += 1; return Promise.resolve(); }
    retry() { this.retried += 1; return Promise.resolve(); }
    device() { return { ...this.status }; }
    connection() { return { baseUrl: 'http://127.0.0.1:4000', token: 'remote-token' }; }
    terminal(cwd) {
      return { executable: '/fake/ssh', environmentPath: '/fake', args: [cwd] };
    }
    restartBackend() { return Promise.resolve({ ok: true }); }
    backendTail() {
      return Promise.resolve({
        log: { lines: ['remote log'] },
        service: { state: 'installed', journal: { lines: ['remote journal'] } },
        startFailure: null,
      });
    }
  }
  const events = [];
  const service = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(root, 'devices.json'), randomUUID: () => 'remote-1' }),
    server,
    mainWindow: () => window,
    sendEvent: devices => events.push(devices),
    restartLocal: async () => { localRestarts += 1; },
    Connection: FakeConnection,
    socketRoot: path.join(root, 'short'),
  });
  service.start();

  const remote = service.addDevice(event, { sshTarget: 'mouse-one', name: '一号' });
  assert.equal(remote.id, 'remote-1');
  assert.equal(connections.length, 1);
  assert.equal(connections[0].started, 1);
  await service.retryDevice(event, remote.id);
  await service.retryDevice(event, remote.id);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].retried, 2);
  connections[0].status = { ...connections[0].status, state: 'ready', stage: null };
  assert.deepEqual(service.connection(event, remote.id), {
    baseUrl: 'http://127.0.0.1:4000', token: 'remote-token',
  });
  assert.deepEqual(service.terminalConnection(event, remote.id, '/remote/work'), {
    executable: '/fake/ssh', environmentPath: '/fake', args: ['/remote/work'],
  });
  assert.deepEqual(await service.restartBackend(event, remote.id), { ok: true });
  assert.deepEqual(await service.backendTail(event, remote.id), {
    log: { lines: ['remote log'] },
    service: { state: 'installed', journal: { lines: ['remote journal'] } },
    startFailure: null,
  });

  for (const call of [
    () => service.renameDevice(outside, remote.id, '二号'),
    () => service.retryDevice(outside, remote.id),
    () => service.connection(outside, remote.id),
    () => service.terminalConnection(outside, remote.id, '/remote/work'),
    () => service.backendTail(outside, remote.id),
  ]) assert.throws(call, error => coded(error, 'forbidden'));
  await assert.rejects(service.restartBackend(outside, remote.id), error => coded(error, 'forbidden'));
  for (const call of [
    () => service.removeDevice(outside, remote.id),
    () => service.setDeviceEnabled(outside, remote.id, false),
  ]) await assert.rejects(call, error => coded(error, 'forbidden'));

  await service.setDeviceEnabled(event, remote.id, false);
  assert.equal(connections[0].stopped, 1);
  assert.equal(service.listDevices(event)[1].state, 'disabled');
  assert.throws(() => service.terminalConnection(event, remote.id, '/remote/work'), error => (
    coded(error, 'device_offline')
  ));
  await assert.rejects(service.restartBackend(event, remote.id), error => coded(error, 'device_offline'));
  assert.throws(() => service.backendTail(event, remote.id), error => coded(error, 'device_offline'));
  await service.setDeviceEnabled(event, remote.id, true);
  assert.equal(connections.length, 2);
  await service.removeDevice(event, remote.id);
  assert.equal(service.listDevices(event).length, 1);
  assert.throws(() => service.terminalConnection(event, remote.id, '/remote/work'), error => (
    coded(error, 'unknown_device')
  ));
  await assert.rejects(service.restartBackend(event, remote.id), error => coded(error, 'unknown_device'));
  assert.throws(() => service.backendTail(event, remote.id), error => coded(error, 'unknown_device'));
  assert.doesNotMatch(JSON.stringify(events), /local-token|remote-token/);
  await service.destroy();
});

test('backendTail of a local FIFO reports read_failed instead of blocking on the read', async (t) => {
  if (process.platform === 'win32') {
    return t.skip('Windows 上造不出会把读卡住的 FIFO（mkfifo 不在 PATH；Git 带的 MSYS fifo，原生 Node 看不见）');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-device-fifo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localLogFile = path.join(root, 'server-log.jsonl');
  const window = { isDestroyed: () => false, webContents: new EventEmitter() };
  window.webContents.isDestroyed = () => false;
  window.webContents.mainFrame = {};
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const service = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(root, 'devices.json') }),
    server: {
      connection: () => ({}),
      deviceStatus: () => ({ state: 'ready' }),
      backendLogFile: () => localLogFile,
      onStatus: () => () => {},
    },
    mainWindow: () => window,
    sendEvent() {},
    restartLocal: async () => {},
    socketRoot: path.join(root, 'short'),
  });
  service.start();
  const fifo = spawnSync('mkfifo', [localLogFile], { encoding: 'utf8' });
  assert.equal(fifo.status, 0, fifo.stderr);
  assert.deepEqual(service.backendTail(event, 'local').log, { unavailable: 'read_failed' });
  await service.destroy();
});

test('device mutations preserve the last owner and serialize remove through destroy', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-device-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const window = { isDestroyed: () => false, webContents: new EventEmitter() };
  window.webContents.isDestroyed = () => false;
  window.webContents.mainFrame = {};
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const stopGates = [deferred(), deferred()];
  const connections = [];
  class SlowConnection {
    constructor() {
      this.started = 0;
      this.stopped = 0;
      this.stopGate = stopGates[connections.length];
      connections.push(this);
    }
    start() { this.started += 1; return Promise.resolve(); }
    stop() { this.stopped += 1; return this.stopGate.promise; }
    retry() { return Promise.resolve(); }
    device() {
      return { state: 'ready', stage: null, reason: null, detail: null, retryAt: null,
        version: 'fake', capabilities: [], missing: [] };
    }
    connection() { return { baseUrl: 'http://127.0.0.1:4000', token: 'remote-token' }; }
  }
  const service = new DeviceService({
    registry: new DeviceRegistry({
      file: path.join(root, 'devices.json'), randomUUID: () => 'remote-race',
    }),
    server: {
      connection: () => ({}), deviceStatus: () => ({ state: 'ready' }), onStatus: () => () => {},
    },
    mainWindow: () => window,
    sendEvent: () => {},
    restartLocal: async () => {},
    Connection: SlowConnection,
    socketRoot: path.join(root, 'short'),
  });
  const remote = service.addDevice(event, { sshTarget: 'mouse-race' });

  const disabling = service.setDeviceEnabled(event, remote.id, false);
  const enabling = service.setDeviceEnabled(event, remote.id, true);
  await tick();
  stopGates[0].resolve();
  await Promise.all([disabling, enabling]);

  assert.equal(service.registry.list()[0].enabled, true);
  assert.equal(connections.length, 2);
  assert.equal(connections[1].started, 1);
  assert.equal(service.connections.get(remote.id), connections[1]);

  const removing = service.removeDevice(event, remote.id);
  const reenabling = service.setDeviceEnabled(event, remote.id, true);
  const rejectedEnable = assert.rejects(reenabling, error => coded(error, 'unknown_device'));
  const destroying = service.destroy();
  let destroyed = false;
  destroying.then(() => { destroyed = true; });
  await tick();
  assert.equal(destroyed, false);
  stopGates[1].resolve();
  await Promise.all([removing, rejectedEnable, destroying]);

  assert.deepEqual(service.registry.list(), []);
  assert.equal(service.connections.size, 0);
});

function ownedSshServiceFixture(t, { noBackend = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-device-owner-'));
  const children = [];
  const connections = [];
  class OwnedChild extends EventEmitter {
    constructor(master) {
      super();
      this.master = master;
      this.stdout = new FakeStream();
      this.stderr = new FakeStream();
      this.closed = false;
      this.holdKill = false;
    }
    finish(code = 0, stdout = '') {
      if (this.closed) return;
      queueMicrotask(() => {
        if (this.closed) return;
        if (stdout) this.stdout.emit('data', Buffer.from(stdout));
        this.closed = true;
        this.emit('close', code);
      });
    }
    kill() {
      if (!this.holdKill) this.finish(255);
      return true;
    }
  }
  class OwnedConnection extends SshConnection {
    constructor(options) {
      super({
        ...options,
        findOpenPort: async () => 42001,
        spawn: (_command, args) => {
          const child = new OwnedChild(args.includes('-N'));
          children.push(child);
          if (child.master) return child;
          if (args.includes('check') || args.includes('forward') || args.includes('cancel')) {
            child.finish();
          } else if (args.at(-1).includes('server.json')) {
            child.finish(noBackend ? 1 : 0, noBackend ? '' : JSON.stringify({
              port: 32001, tokenFile: '/fake/token',
            }));
          } else {
            child.finish(0, JSON.stringify({ token: 'fake-only-token' }));
          }
          return child;
        },
        fetch: async () => ({
          ok: true,
          json: async () => ({
            ok: true, version: 'fake', capabilities: ['files', 'standalone-tools'],
          }),
        }),
        setTimer: (fn, ms) => ({ fn, ms, unref() {} }),
        clearTimer() {},
      });
      connections.push(this);
    }
  }
  const contents = { isDestroyed: () => false, mainFrame: {} };
  const window = { isDestroyed: () => false, webContents: contents };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const service = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(root, 'devices.json') }),
    server: {
      connection: () => ({}), deviceStatus: () => ({ state: 'ready' }), onStatus: () => () => {},
    },
    mainWindow: () => window,
    sendEvent: () => {},
    restartLocal: async () => {},
    Connection: OwnedConnection,
    socketRoot: path.join(root, 'sockets'),
  });
  const remote = service.addDevice(event, { sshTarget: 'fake-only' });
  t.after(async () => {
    for (const child of children) {
      child.holdKill = false;
      child.kill();
    }
    await Promise.all(connections.map(connection => connection.stop()));
    await service.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { children, connections, event, remote, service };
}

function sshLifecycleMatrixFixture(t, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-ssh-ledger-'));
  const children = [];
  const timers = [];
  const terminationTimers = [];
  let now = 0;
  let masterNumber = 0;
  let maxLiveMasters = 0;
  let serverReads = 0;
  let forwardAttempts = 0;
  let healthChecks = 0;

  const liveMasters = () => children.filter(child => child.master && !child.closed);
  class LedgerChild extends EventEmitter {
    constructor(master) {
      super();
      this.master = master;
      this.number = master ? masterNumber : null;
      this.stdout = new FakeStream();
      this.stderr = new FakeStream();
      this.closed = false;
      this.killSignals = [];
    }
    finish(code = 0, stdout = '', stderr = '') {
      if (this.closed) return;
      queueMicrotask(() => {
        if (this.closed) return;
        if (stdout) this.stdout.emit('data', Buffer.from(stdout));
        if (stderr) this.stderr.emit('data', Buffer.from(stderr));
        this.closed = true;
        this.emit('close', code);
      });
    }
    kill(signal = 'SIGTERM') {
      this.killSignals.push(signal);
      const resistsTerm = this.master && this.number === 1
        && (scenario === 'term_resistant' || scenario === 'timeout');
      if (!resistsTerm || signal === 'SIGKILL') this.finish(255);
      return true;
    }
  }

  const spawn = (_command, args) => {
    const master = args.includes('-N');
    if (master) masterNumber += 1;
    const child = new LedgerChild(master);
    children.push(child);
    if (master) {
      maxLiveMasters = Math.max(maxLiveMasters, liveMasters().length);
      if (scenario === 'master_start' && child.number === 1) {
        child.finish(255, '', 'connection refused');
      }
      return child;
    }
    if (args.includes('check')) {
      child.finish(scenario === 'timeout' && masterNumber === 1 ? 255 : 0);
    } else if (args.includes('forward')) {
      forwardAttempts += 1;
      child.finish(scenario === 'forward' && forwardAttempts === 1 ? 255 : 0);
    } else if (args.includes('cancel')) {
      child.finish();
    } else if (args.at(-1).includes('server.json')) {
      serverReads += 1;
      const fails = scenario === 'metadata' && serverReads === 1;
      child.finish(fails ? 255 : 0, fails ? '' : JSON.stringify({
        port: 32001, tokenFile: '/fake/token',
      }));
    } else {
      child.finish(0, JSON.stringify({ token: 'fake-only-token' }));
    }
    return child;
  };

  class MatrixConnection extends SshConnection {
    constructor(options) {
      super({
        ...options,
        findOpenPort: async () => 42001,
        spawn,
        fetch: async () => {
          healthChecks += 1;
          return {
            ok: !(scenario === 'health' && healthChecks === 1),
            json: async () => ({
              ok: true, version: 'fake', capabilities: ['files', 'standalone-tools'],
            }),
          };
        },
        now: () => now,
        retryBaseMs: 20,
        monitorMs: 20,
        setTimer: (fn, ms) => {
          const timer = { fn, ms, cleared: false, fired: false, unref() {} };
          if (ms === 100 && scenario === 'timeout' && masterNumber === 1) {
            queueMicrotask(() => {
              if (timer.cleared) return;
              timer.fired = true;
              now += ms;
              fn();
            });
          } else if (ms === 250) {
            if (scenario === 'term_resistant') terminationTimers.push(timer);
            else {
              queueMicrotask(() => {
                if (timer.cleared) return;
                timer.fired = true;
                now += ms;
                fn();
              });
            }
          } else {
            timers.push(timer);
          }
          return timer;
        },
        clearTimer: timer => { timer.cleared = true; },
      });
    }
  }

  const contents = { isDestroyed: () => false, mainFrame: {} };
  const window = { isDestroyed: () => false, webContents: contents };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const service = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(root, 'devices.json') }),
    server: {
      connection: () => ({}), deviceStatus: () => ({ state: 'ready' }), onStatus: () => () => {},
    },
    mainWindow: () => window,
    sendEvent: () => {},
    restartLocal: async () => {},
    Connection: MatrixConnection,
    socketRoot: path.join(root, 'sockets'),
  });
  const remote = service.addDevice(event, { sshTarget: 'fake-only' });
  const connection = service.connections.get(remote.id);
  const startup = connection.startPromise;

  const runRetry = async () => {
    const timer = timers.find(item => !item.cleared && !item.fired);
    assert.ok(timer, `${scenario} must schedule a retry or monitor`);
    timer.fired = true;
    timer.fn();
    await tick();
    if (connection.startPromise) await connection.startPromise;
    if (connection.refreshPromise) await connection.refreshPromise;
    await tick();
  };

  const finish = async (mode) => {
    if (mode === 'retry_disconnect') await runRetry();
    let finishing;
    if (mode === 'remove') finishing = service.removeDevice(event, remote.id);
    else if (mode === 'destroy') finishing = service.destroy();
    else finishing = service.setDeviceEnabled(event, remote.id, false);

    if (scenario === 'term_resistant') {
      for (let attempt = 0; attempt < 20 && terminationTimers.length === 0; attempt += 1) {
        await tick();
      }
      const master = liveMasters()[0];
      assert.ok(master);
      assert.equal(connection.processes.has(master), true);
      const timer = terminationTimers.find(item => !item.cleared && !item.fired);
      assert.ok(timer);
      timer.fired = true;
      now += timer.ms;
      timer.fn();
    }

    await finishing;
    await tick();
  };

  t.after(async () => {
    for (const child of children) child.finish(255);
    await tick();
    await service.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    children,
    connection,
    finish,
    liveMasters,
    maxLiveMasters: () => maxLiveMasters,
    async settleFailure() {
      await startup;
      if (scenario === 'dropped') {
        liveMasters()[0].finish(255);
        await tick();
      }
    },
  };
}

test('one SSH ledger covers every failure and cleanup combination', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const scenarios = [
    'master_start', 'term_resistant', 'metadata', 'forward', 'health', 'dropped', 'timeout',
  ];
  const cleanups = ['disconnect', 'remove', 'destroy', 'retry_disconnect'];
  for (const scenario of scenarios) {
    for (const cleanup of cleanups) {
      await t.test(`${scenario} -> ${cleanup}`, async (t) => {
        const state = sshLifecycleMatrixFixture(t, scenario);
        await state.settleFailure();
        await state.finish(cleanup);

        assert.equal(state.children.filter(child => !child.closed).length, 0);
        assert.equal(state.connection.processes.size, 0);
        assert.ok(state.maxLiveMasters() <= 1);
      });
    }
  }
});

test('remove owns a queued retry and cannot leave a deleted connection alive', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = ownedSshServiceFixture(t);
  const connection = state.connections[0];
  await connection.startPromise;
  assert.equal(connection.device().state, 'ready');

  const firstMaster = connection.master;
  firstMaster.holdKill = true;
  const removing = state.service.removeDevice(state.event, state.remote.id);
  await tick();
  assert.ok(connection.stopPromise);
  const retrying = Promise.resolve().then(() => (
    state.service.retryDevice(state.event, state.remote.id)
  ));
  firstMaster.finish(255);

  await removing;
  await assert.rejects(retrying, error => coded(error, 'unknown_device'));
  await tick();
  assert.deepEqual(state.service.registry.list(), []);
  assert.equal(state.service.connections.size, 0);
  assert.equal(state.children.filter(child => child.master && !child.closed).length, 0);
  await state.service.destroy();
  assert.equal(state.children.filter(child => child.master && !child.closed).length, 0);
});

test('enabling an existing backend-down connection reuses its one live master', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const state = ownedSshServiceFixture(t, { noBackend: true });
  const connection = state.connections[0];
  await connection.startPromise;
  assert.equal(connection.device().state, 'backend_down');
  assert.equal(state.children.filter(child => child.master && !child.closed).length, 1);

  await state.service.setDeviceEnabled(state.event, state.remote.id, true);
  await tick();
  if (connection.startPromise) await connection.startPromise;
  if (connection.refreshPromise) await connection.refreshPromise;
  assert.equal(state.children.filter(child => child.master && !child.closed).length, 1);

  await state.service.setDeviceEnabled(state.event, state.remote.id, false);
  assert.equal(state.children.filter(child => child.master && !child.closed).length, 0);
  assert.equal(state.service.connections.size, 0);
});

test('preload exposes cloneable device replies and removable full-table events', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'preload', 'index.js'), 'utf8');
  const calls = [];
  const listeners = new Map();
  const removed = [];
  let api;
  vm.runInNewContext(source, {
    Error,
    TypeError,
    process: { argv: [] },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: {
        invoke: async (...args) => {
          calls.push(args);
          if (args[0] === 'devices:retry') {
            return { ok: false, error: { code: 'device_offline', message: '设备尚未连接' } };
          }
          return { ok: true, value: args[0] === 'devices:list' ? [{ id: 'local' }] : undefined };
        },
        on: (channel, listener) => listeners.set(channel, listener),
        removeListener: (...args) => removed.push(args),
      },
    }),
  });

  assert.deepEqual(await api.listDevices(), { ok: true, value: [{ id: 'local' }] });
  assert.deepEqual(await api.addDevice({ sshTarget: 'mouse-one', name: '一号' }), { ok: true, value: undefined });
  assert.deepEqual(await api.renameDevice('one', '新名字'), { ok: true, value: undefined });
  assert.deepEqual(await api.removeDevice('one'), { ok: true, value: undefined });
  assert.deepEqual(await api.setDeviceEnabled('one', false), { ok: true, value: undefined });
  assert.deepEqual(await api.retryDevice('one'), {
    ok: false, error: { code: 'device_offline', message: '设备尚未连接' },
  });
  assert.deepEqual(await api.restartBackend('one'), { ok: true, value: undefined });
  assert.deepEqual(await api.backendTail('one'), { ok: true, value: undefined });
  assert.equal(api.onServerStatus, undefined);
  assert.deepEqual(await api.connection('local'), { ok: true, value: undefined });
  assert.deepEqual(await api.connection('one'), { ok: true, value: undefined });
  assert.deepEqual(calls, [
    ['devices:list'],
    ['devices:add', { sshTarget: 'mouse-one', name: '一号' }],
    ['devices:rename', 'one', '新名字'],
    ['devices:remove', 'one'],
    ['devices:set-enabled', 'one', false],
    ['devices:retry', 'one'],
    ['devices:restart-backend', 'one'],
    ['devices:backend-tail', 'one'],
    ['connection', 'local'],
    ['connection', 'one'],
  ]);
  let received;
  const unsubscribe = api.onDevicesEvent(devices => { received = devices; });
  listeners.get('devices:event')({}, [{ id: 'local' }, { id: 'one' }]);
  assert.deepEqual(received, [{ id: 'local' }, { id: 'one' }]);
  unsubscribe();
  assert.equal(removed[0][0], 'devices:event');
  assert.throws(() => api.onDevicesEvent(null), /callback must be a function/);
});

test('desktop and server-side service names stay identical', () => {
  const desktopSource = fs.readFileSync(
    path.join(__dirname, '..', 'desktop', 'main', 'SshConnection.js'), 'utf8',
  );
  const desktopUnit = desktopSource.match(/const SERVICE_UNIT = '([^']+)'/)?.[1];
  const { UNIT_NAME } = require('../src/lib/system-service');
  assert.equal(desktopUnit, UNIT_NAME);
});

test('ServerProcess keeps health metadata beside its unchanged legacy status', async () => {
  const { ServerProcess } = loadServerProcess({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ ok: true, version: '0.4.0', capabilities: ['files', 'files'] }),
    }),
  });
  const server = new ServerProcess({ attachWindow() {}, detachWindow() {} });
  const child = new EventEmitter();
  server.port = 3210;
  server.process = child;
  server.ensureWindow = () => {};
  const states = [];
  server.onStatus(status => states.push(status));

  await server.waitForHealth(child);

  assert.deepEqual({ ...server.status }, { state: 'ready', detail: null, startingSince: null });
  assert.deepEqual({
    ...server.deviceStatus(), capabilities: [...server.deviceStatus().capabilities],
  }, {
    state: 'ready', detail: null, startingSince: null, version: '0.4.0', capabilities: ['files'], failure: null,
  });
  assert.equal(states.at(-1).version, '0.4.0');
});

test('ssh connection assesses backend protocol and capabilities through the shared table', async (t) => {
  if (SSH_WIN32_UNSUPPORTED) return t.skip(SSH_WIN32_UNSUPPORTED);
  const { APP_PROTOCOL_VERSION } = require('../desktop/main/assessBackend');
  const serve = (health) => async () => ({ ok: true, json: async () => ({ ok: true, version: '0.3.0', ...health }) });

  // the backend is newer than this App → the App is the outdated side
  let state = sshFixture(t, { fetch: serve({ protocol: APP_PROTOCOL_VERSION + 1, capabilities: ['files', 'standalone-tools'] }) });
  await state.connection.start();
  assert.equal(state.connection.device().state, 'ready');
  assert.equal(state.connection.device().protocolGap, 'app_old');
  assert.equal(state.connection.device().backendProtocol, APP_PROTOCOL_VERSION + 1);
  assert.deepEqual(state.connection.device().missing, []);
  await state.connection.stop();

  // a backend without the field (pre-protocol) is just old: missing drives, gap stays null
  state = sshFixture(t, { fetch: serve({ capabilities: ['files'] }) });
  await state.connection.start();
  assert.equal(state.connection.device().state, 'ready');
  assert.equal(state.connection.device().protocolGap, null);
  assert.equal(state.connection.device().backendProtocol, null);
  assert.deepEqual(state.connection.device().missing, ['standalone-tools']);
  await state.connection.stop();

  // an explicit older protocol number → the backend is the outdated side
  state = sshFixture(t, { fetch: serve({ protocol: APP_PROTOCOL_VERSION - 1, capabilities: ['files', 'standalone-tools'] }) });
  await state.connection.start();
  assert.equal(state.connection.device().state, 'ready');
  assert.equal(state.connection.device().protocolGap, 'backend_old');
  assert.equal(state.connection.device().backendProtocol, APP_PROTOCOL_VERSION - 1);
  assert.deepEqual(state.connection.device().missing, []);
  await state.connection.stop();

  // same protocol + a capability this App does not know → reported, nothing is old
  state = sshFixture(t, { fetch: serve({ protocol: APP_PROTOCOL_VERSION, capabilities: ['files', 'standalone-tools', 'time-travel'] }) });
  await state.connection.start();
  assert.equal(state.connection.device().protocolGap, null);
  assert.deepEqual(state.connection.device().missing, []);
  assert.deepEqual(state.connection.device().unknownCapabilities, ['time-travel']);
  await state.connection.stop();

  // both wrong: newer protocol AND a missing required capability
  state = sshFixture(t, { fetch: serve({ protocol: APP_PROTOCOL_VERSION + 1, capabilities: ['files'] }) });
  await state.connection.start();
  assert.equal(state.connection.device().protocolGap, 'app_old');
  assert.deepEqual(state.connection.device().missing, ['standalone-tools']);
  await state.connection.stop();

  // same protocol, everything known → clean
  state = sshFixture(t, { fetch: serve({ protocol: APP_PROTOCOL_VERSION, capabilities: ['files', 'standalone-tools'] }) });
  await state.connection.start();
  assert.equal(state.connection.device().protocolGap, null);
  assert.deepEqual(state.connection.device().missing, []);
  assert.deepEqual(state.connection.device().unknownCapabilities, []);
  await state.connection.stop();
});
