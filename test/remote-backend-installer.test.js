const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const RemoteBackendInstaller = require('../desktop/main/RemoteBackendInstaller');
const SshInstallSession = require('../desktop/main/SshInstallSession');
const registerDeviceHandlers = require('../desktop/main/registerDeviceHandlers');

function fixture({ kind, version = '', state = 'backend_down', arch = 'x86_64', cache } = {}) {
  let batch = 0;
  let now = 0;
  let changes = 0;
  const commands = [];
  const byteEvents = [];
  let deviceState = state;
  const connection = {
    id: 'fixture-device', device: () => ({ state: deviceState, version }),
    installationTransport() {
      const captured = batch;
      return {
        executable: 'fixture-ssh', environmentPath: '/fixture', args: [], target: 'fixture-host',
        isCurrent: () => captured === batch,
        spawn(_executable, args) {
          const command = args.at(-1);
          const child = new EventEmitter();
          Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
          const inspect = command.includes('mark probe 1');
          commands.push(inspect ? 'inspect' : command.includes('exec flock -n') ? 'lock' : 'unexpected');
          queueMicrotask(() => {
            if (inspect) {
              const output = { probe: '1', system: `Linux ${arch}`, libc: 'glibc 2.38', manager: 'running', missing: '',
                user: 'fixture', linger: 'Linger=yes', path: '/fixture', root: '/fixture/root', realRoot: '/fixture/root',
                freeKb: '1000000', owner: kind, version, ownerStamp: kind === 'none' ? 'none' : `app:${version}` };
              child.stdout.write(Object.entries(output).flat().concat('').join('\0'));
            }
            child.emit('close', inspect ? 0 : SshInstallSession.lockBusy);
          });
          return child;
        },
        terminate(child) { child.emit('close', null); },
      };
    },
  };
  const installer = new RemoteBackendInstaller({ appVersion: '2.0.0', now: () => now,
    cache: cache || { async get() { throw new Error('取包测试终点'); } },
    onProgress: event => byteEvents.push([now, event]) });
  return { installer, connection, commands, byteEvents, changes: () => changes,
    advance: ms => { now += ms; },
    observe: () => installer.observe(connection, () => { changes++; }),
    reconnect: () => { batch++; },
    disconnect: () => { batch++; deviceState = 'offline'; },
    state: () => installer.state(connection.id, deviceState),
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

const gates = [
  ['none', { kind: 'none' }, 'none', 'install'],
  ['app 旧版', { kind: 'app', version: '1.9.9', state: 'ready' }, 'app', 'upgrade'],
  ['app 同版正常', { kind: 'app', version: '2.0.0', state: 'ready' }, 'app', null],
  ['app 同版未起', { kind: 'app', version: '2.0.0' }, 'app', 'install'],
  ['app 更新', { kind: 'app', version: '3.0.0' }, 'app', 'update_app'],
  ['self', { kind: 'self' }, 'self', null],
  ['unsupported', { kind: 'none', arch: 'aarch64' }, 'unsupported', null],
  ['unknown', { kind: 'unknown' }, 'unknown', null],
];

for (const [label, shape, kind, offer] of gates) {
  for (const action of ['install', 'upgrade']) {
    test(`资格表 · ${label} × ${action}：${offer === action ? '接受' : '零远程命令'}`, async t => {
      const f = fixture(shape);
      t.after(() => f.installer.close());
      f.observe();
      await tick();
      assert.deepEqual([f.state().kind, f.state().offer], [kind, offer]);
      assert.deepEqual(f.commands, ['inspect']);
      const reply = await f.installer.request(f.connection, action);
      assert.equal(reply.ok, false);
      if (offer !== action) assert.deepEqual(f.commands, ['inspect']);
      else if (shape.version === '2.0.0') {
        assert.match(reply.reason, /另一台电脑/);
        assert.deepEqual(f.commands, ['inspect', 'inspect', 'lock', 'inspect']);
      } else {
        assert.match(reply.reason, /取包测试终点/);
        assert.deepEqual(f.commands, ['inspect', 'inspect', 'inspect']);
      }
    });
  }
}

test('十分钟主连接不变只探查一次，换一个连接批次才重新探查', async t => {
  const f = fixture({ kind: 'none' });
  t.after(() => f.installer.close());
  f.observe();
  await tick();
  for (let i = 0; i < 20; ++i) { f.advance(30_000); f.observe(); }
  await tick();
  assert.deepEqual(f.commands, ['inspect']);
  f.reconnect();
  f.observe();
  await tick();
  assert.deepEqual(f.commands, ['inspect', 'inspect']);
});

test('同台 fetch 再点即拒；三分钟字节不走设备通知，停用取消当前下载', async t => {
  let fetchStart;
  const start = new Promise(resolve => { fetchStart = resolve; });
  const f = fixture({ kind: 'none', cache: { get(_version, signal, bytes) {
    fetchStart(bytes);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } } });
  t.after(() => f.installer.close());
  f.observe();
  await tick();
  const pending = f.installer.request(f.connection, 'install');
  const bytes = await start;
  const changed = f.changes();
  assert.deepEqual(f.state().progress, { step: 'fetch' });
  assert.match((await f.installer.request(f.connection, 'upgrade')).reason, /正在装后台/);
  for (let i = 1; i <= 1800; ++i) { f.advance(100); bytes(i, 2000); }
  assert.ok(f.byteEvents.length > 1);
  assert.ok(f.byteEvents.every(([time], index, all) => index === 0 || time - all[index - 1][0] >= 250));
  assert.deepEqual(f.byteEvents[0][1], { deviceId: f.connection.id, step: 'fetch', bytes: 1, total: 2000 });
  assert.equal(f.changes(), changed);
  await f.installer.cancel(f.connection.id);
  assert.match((await pending).reason, /取包没有完成.*停用/);
  assert.deepEqual(f.commands, ['inspect', 'inspect']);
  assert.equal(f.state().progress, null);
});

test('取包时 SSH 掉线不打断下载，下载后不换新连接偷偷送包', async t => {
  let fetched;
  let finish;
  const start = new Promise(resolve => { fetched = resolve; });
  const f = fixture({ kind: 'none', cache: { get(_version, signal) {
    fetched(signal);
    return new Promise(resolve => { finish = resolve; });
  } } });
  t.after(() => f.installer.close());
  f.observe();
  await tick();
  const pending = f.installer.request(f.connection, 'install');
  const signal = await start;
  f.disconnect();
  f.observe();
  assert.equal(signal.aborted, false);
  finish({ manifest: { size: 100, unpackedSize: 100 } });
  assert.match((await pending).reason, /SSH 连接已经断开/);
  assert.deepEqual(f.commands, ['inspect', 'inspect']);
});

test('App 退出时收掉取包任务，不拿远处安装锁', async t => {
  let started;
  const start = new Promise(resolve => { started = resolve; });
  const f = fixture({ kind: 'none', cache: { get(_version, signal) {
    started(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } } });
  t.after(() => f.installer.close());
  f.observe();
  await tick();
  const pending = f.installer.request(f.connection, 'install');
  const signal = await start;
  await f.installer.close();
  assert.equal(signal.aborted, true);
  assert.match((await pending).reason, /取包没有完成.*退出/);
  assert.deepEqual(f.commands, ['inspect', 'inspect']);
  assert.equal(f.state().progress, null);
});

test('设备 IPC 拒绝错误窗口，允许主窗口进入安装、升级原样返回普通对象', async () => {
  const handlers = new Map();
  const main = {};
  const connection = { id: 'fixture' };
  const calls = [];
  registerDeviceHandlers({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    deviceHandler: action => action,
    devices: { loginSshConnection(event, id) {
      if (event !== main) throw Object.assign(new Error('只有主窗口可以管理设备'), { code: 'forbidden' });
      assert.equal(id, connection.id);
      return connection;
    } }, backendInstaller: { request(target, action) { calls.push([target, action]); return { ok: true, reason: null }; } } });
  for (const action of ['install', 'upgrade']) {
    const handler = handlers.get(`devices:${action}-backend`);
    assert.deepEqual(await handler({}, connection.id), { ok: false, reason: '只有主窗口可以管理设备' });
    assert.deepEqual(await handler(main, connection.id), { ok: true, reason: null });
  }
  assert.deepEqual(calls, [[connection, 'install'], [connection, 'upgrade']]);
});
