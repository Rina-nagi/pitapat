const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const DeviceService = require('../desktop/main/DeviceService');
const DeviceLoginLink = require('../desktop/main/DeviceLoginLink');

function setup(url, { local = false, fail = false } = {}) {
  const calls = [];
  const master = new EventEmitter();
  const ssh = {
    master,
    connection: () => devices.connection(),
    forwardActive: forward => ssh.master === forward.master,
    async openLocalForward(port) {
      calls.push(`open:${port}`);
      if (fail) throw new Error('state=secret');
      return { master };
    },
    async closeLocalForward() { calls.push('close'); },
  };
  const devices = {
    listDevices: () => [{ id: local ? 'local' : 'remote', state: 'ready' }],
    connection: () => ({ baseUrl: 'http://device.test', token: 'token' }),
    loginSshConnection: () => ssh,
  };
  const service = new DeviceLoginLink({
    devices,
    shell: { openExternal: async () => { calls.push('browser'); } },
    fetchImpl: async () => ({
      ok: true, json: async () => ({ active: { loginId: 'L' }, last: null, links: [url] }),
    }),
  });
  return { service, calls, master, id: local ? 'local' : 'remote' };
}

for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
  test(`remote callback ${host} forwards before browser`, async () => {
    const url = `https://login.test/?redirect_uri=${encodeURIComponent(`http://${host}:1455/auth`)}`;
    const f = setup(url);
    await f.service.open({}, f.id, url);
    await f.service.open({}, f.id, url);
    assert.deepEqual(f.calls, ['open:1455', 'browser', 'browser']);
    f.master.emit('close');
    assert.equal(f.service.callbackForward.records.size, 0);
  });
}

test('callback_url uses the same loopback forwarding path', async () => {
  const url = `https://login.test/?callback_url=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  assert.deepEqual(f.calls, ['open:1455', 'browser']);
  f.master.emit('close');
});

test('non-loopback and local links do not forward', async () => {
  for (const callback of ['https://platform.claude.com/auth', 'http://127.0.0.1.evil.test:1455/auth', 'http://example.com:1455/auth']) {
    const url = `https://login.test/?redirect_uri=${encodeURIComponent(callback)}`;
    const f = setup(url);
    await f.service.open({}, f.id, url);
    assert.deepEqual(f.calls, ['browser']);
  }
  const deviceCode = setup('https://login.test/device');
  await deviceCode.service.open({}, deviceCode.id, 'https://login.test/device');
  assert.deepEqual(deviceCode.calls, ['browser']);
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url, { local: true });
  await f.service.open({}, f.id, url);
  assert.deepEqual(f.calls, ['browser']);
});

test('ended login does not forward or open its remaining link', async () => {
  const url = `https://login.test/?state=secret&code=secret&redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  f.service.fetch = async () => ({ ok: true, json: async () => ({ active: null, last: null, links: [url] }) });
  await assert.rejects(f.service.open({}, f.id, url), error => {
    assert.equal(error.code, 'device_offline');
    assert.doesNotMatch(error.message, /state=|code=/);
    return true;
  });
  assert.deepEqual(f.calls, []);
});

test('callback with userinfo is not treated as loopback', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://127.0.0.1:1455@evil.com/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  assert.deepEqual(f.calls, ['browser']);
});

test('failed forwarding does not open the browser or expose the URL', async () => {
  const url = `https://login.test/?state=secret&redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url, { fail: true });
  await assert.rejects(f.service.open({}, f.id, url), error => {
    assert.equal(error.code, 'forward_failed');
    assert.doesNotMatch(error.message, /state=|code=/);
    return true;
  });
  assert.deepEqual(f.calls, ['open:1455']);
});

test('browser errors do not reveal URL parameters', async () => {
  const url = `https://login.test/?state=secret&code=secret&redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  f.service.shell.openExternal = async () => { throw new Error(url); };
  await assert.rejects(f.service.open({}, f.id, url), error => {
    assert.equal(error.code, 'open_failed');
    assert.doesNotMatch(error.message, /state=|code=/);
    return true;
  });
  f.master.emit('close');
});

test('concurrent clicks for one login share the same forward', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  const ssh = f.service.devices.loginSshConnection();
  const original = ssh.openLocalForward;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  ssh.openLocalForward = async port => { await gate; return original(port); };
  const first = f.service.open({}, f.id, url);
  const second = f.service.open({}, f.id, url);
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'browser']);
  f.master.emit('close');
});

test('login ending while the forward opens prevents browser opening', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  let reads = 0;
  f.service.fetch = f.service.callbackForward.fetch = async () => ({
    ok: true,
    json: async () => ({ active: ++reads === 1 ? { loginId: 'L' } : null, last: null, links: [url] }),
  });
  await assert.rejects(f.service.open({}, f.id, url));
  assert.deepEqual(f.calls, ['open:1455', 'close']);
});

test('login completion cancels the previous forward', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: null }) });
  await manager._poll(f.id, record);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'close']);
  assert.equal(manager.records.size, 0);
});

test('backend restart reads the current connection and cancels the old forward', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  let connection = { baseUrl: 'http://device.test', token: 'old' };
  f.service.devices.connection = () => connection;
  f.service.devices.loginSshConnection().connection = () => connection;
  const reads = [];
  f.service.fetch = f.service.callbackForward.fetch = async (address, options) => {
    reads.push([address, options.headers.Authorization]);
    if (address !== `${connection.baseUrl}/api/login/state` || options.headers.Authorization !== `Bearer ${connection.token}`) {
      throw new Error('old backend');
    }
    return { ok: true, json: async () => ({ active: connection.token === 'old' ? { loginId: 'L' } : null, last: null, links: [url] }) };
  };
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  connection = { baseUrl: 'http://new-device.test', token: 'new' };
  await manager._poll(f.id, record);
  assert.deepEqual(reads.at(-1), ['http://new-device.test/api/login/state', 'Bearer new']);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'close']);
  assert.equal(manager.records.size, 0);
  f.master.emit('close');
});

test('polling a different login cancels the old forward', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: { loginId: 'next' } }) });
  await manager._poll(f.id, record);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'close']);
  assert.equal(manager.records.size, 0);
});

test('a new login cancels the old forward before opening another', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: { loginId: 'next' } }) });
  await manager.open(f.id, record.ssh, 'next', 1455);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'close', 'open:1455']);
  f.master.emit('close');
});

test('forward expires after fifteen minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  t.mock.timers.tick(15 * 60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'close']);
  assert.equal(f.service.callbackForward.records.size, 0);
  await f.service.open({}, f.id, url);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'close', 'open:1455', 'browser']);
  f.master.emit('close');
});

test('replacement of a master stops its timers and permits a new forward', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const record = f.service.callbackForward.records.get(f.id);
  f.master.emit('close');
  assert.equal(f.service.callbackForward.records.size, 0);
  assert.equal(record.pollTimer._destroyed, true);
  assert.equal(record.expiryTimer._destroyed, true);
  const ssh = f.service.devices.loginSshConnection();
  ssh.master = new EventEmitter();
  ssh.openLocalForward = async port => { f.calls.push(`open:${port}`); return { master: ssh.master }; };
  await f.service.open({}, f.id, url);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'open:1455', 'browser']);
  ssh.master.emit('close');
});

for (const action of ['disable', 'remove', 'destroy']) {
  test(`${action} stops callback timers with the SSH master`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mou512-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    class FakeSsh {
      constructor() { this.master = new EventEmitter(); }
      start() { return Promise.resolve(); }
      stop() { this.master.emit('close'); return Promise.resolve(); }
      device() { return { state: 'ready', capabilities: [], missing: [], unknownCapabilities: [] }; }
      connection() { return { baseUrl: 'http://device.test', token: 'fake' }; }
      async openLocalForward() { return { master: this.master }; }
      async closeLocalForward() {}
    }
    const contents = { isDestroyed: () => false, mainFrame: {} };
    const event = { sender: contents, senderFrame: contents.mainFrame };
    const devices = new DeviceService({
      registry: new DeviceRegistry({ file: path.join(root, 'devices.json') }),
      server: { connection: () => ({}), deviceStatus: () => ({ state: 'ready' }) },
      mainWindow: () => ({ webContents: contents, isDestroyed: () => false }),
      sendEvent() {}, restartLocal() {}, Connection: FakeSsh, socketRoot: path.join(root, 'sockets'),
    });
    const device = devices.addDevice(event, { sshTarget: 'fake' });
    const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
    const link = new DeviceLoginLink({ devices, shell: { async openExternal() {} },
      fetchImpl: async () => ({ ok: true, json: async () => ({ active: { loginId: 'L' }, last: null, links: [url] }) }) });
    await link.open(event, device.id, url);
    assert.equal(link.callbackForward.records.size, 1);
    const record = link.callbackForward.records.get(device.id);
    if (action === 'disable') await devices.setDeviceEnabled(event, device.id, false);
    if (action === 'remove') await devices.removeDevice(event, device.id);
    if (action === 'destroy') await devices.destroy();
    assert.equal(link.callbackForward.records.size, 0);
    assert.equal(record.pollTimer._destroyed, true);
    assert.equal(record.expiryTimer._destroyed, true);
    await devices.destroy();
  });
}

test('failed cancel retries without polling login and clears after success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  let reads = 0;
  let attempts = 0;
  manager.fetch = async () => { reads++; return { ok: true, json: async () => ({ active: null }) }; };
  record.ssh.closeLocalForward = async () => { if (++attempts === 1) throw new Error('cancel failed'); };
  await manager._poll(f.id, record);
  assert.equal(record.pendingClose, true);
  assert.equal(manager.records.size, 1);
  t.mock.timers.tick(2_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(reads, 1);
  assert.equal(manager.records.size, 0);
});

test('cancel still failing at expiry logs the port and clears all timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = `https://login.test/?state=secret&redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: null }) });
  let attempts = 0;
  record.ssh.closeLocalForward = async () => { attempts++; throw new Error('state=secret'); };
  const logs = [];
  t.mock.method(console, 'warn', message => logs.push(message));
  await manager._poll(f.id, record);
  t.mock.timers.tick(15 * 60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(attempts >= 2);
  assert.deepEqual(logs, ['无法撤销登录回跳端口 1455']);
  assert.equal(manager.records.size, 0);
  const before = attempts;
  t.mock.timers.tick(15 * 60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, before);
});

test('partial forward with failed rollback retries without opening browser or polling login', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  const ssh = f.service.devices.loginSshConnection();
  let reads = 0;
  f.service.fetch = f.service.callbackForward.fetch = async () => {
    reads++;
    return { ok: true, json: async () => ({ active: { loginId: 'L' }, last: null, links: [url] }) };
  };
  ssh.openLocalForward = async () => { throw Object.assign(new Error('rollback failed'), { forward: { master: f.master, specs: ['ipv4'] } }); };
  ssh.closeLocalForward = async forward => { f.calls.push(`cancel:${forward.specs[0]}`); };
  await assert.rejects(f.service.open({}, f.id, url), error => error.code === 'forward_failed');
  assert.equal(f.service.callbackForward.records.size, 1);
  assert.deepEqual(f.calls, []);
  t.mock.timers.tick(2_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['cancel:ipv4']);
  assert.equal(reads, 1);
  assert.equal(f.service.callbackForward.records.size, 0);
});

test('partial forward with persistent rollback failure logs and clears at expiry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = `https://login.test/?state=secret&redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  const ssh = f.service.devices.loginSshConnection();
  ssh.openLocalForward = async () => { throw Object.assign(new Error('rollback failed'), { forward: { master: f.master, specs: ['ipv4'] } }); };
  let attempts = 0;
  ssh.closeLocalForward = async () => { attempts++; throw new Error('code=secret'); };
  const logs = [];
  t.mock.method(console, 'warn', message => logs.push(message));
  await assert.rejects(f.service.open({}, f.id, url), error => error.code === 'forward_failed');
  t.mock.timers.tick(15 * 60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(attempts >= 1);
  assert.deepEqual(logs, ['无法撤销登录回跳端口 1455']);
  assert.equal(f.service.callbackForward.records.size, 0);
  const before = attempts;
  t.mock.timers.tick(15 * 60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, before);
  assert.deepEqual(f.calls, []);
});

test('pending partial forward blocks another click until cancellation succeeds', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  const ssh = f.service.devices.loginSshConnection();
  let opens = 0;
  let cancels = 0;
  ssh.openLocalForward = async () => {
    if (++opens === 1) throw Object.assign(new Error('rollback failed'), { forward: { master: f.master, specs: ['ipv4'] } });
    return { master: f.master };
  };
  ssh.closeLocalForward = async () => { if (++cancels === 1) throw new Error('cancel failed'); };
  await assert.rejects(f.service.open({}, f.id, url), error => error.code === 'forward_failed');
  await assert.rejects(f.service.open({}, f.id, url), error => error.code === 'forward_failed');
  assert.equal(opens, 1);
  assert.deepEqual(f.calls, []);
  await f.service.open({}, f.id, url);
  assert.equal(opens, 2);
  assert.equal(cancels, 2);
  assert.deepEqual(f.calls, ['browser']);
  f.master.emit('close');
});

test('a click during cancellation waits for cleanup before reopening', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  record.ssh.closeLocalForward = async () => { f.calls.push('closing'); await gate; f.calls.push('close'); };
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: null }) });
  const closing = manager._poll(f.id, record);
  await new Promise(resolve => setImmediate(resolve));
  manager.fetch = f.service.fetch;
  const opening = f.service.open({}, f.id, url);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'closing']);
  release();
  await Promise.all([closing, opening]);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'closing', 'close', 'open:1455', 'browser']);
  f.master.emit('close');
});

test('a different login waits for cancellation before opening', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  record.ssh.closeLocalForward = async () => { f.calls.push('closing'); await gate; f.calls.push('close'); };
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: null }) });
  const closing = manager._poll(f.id, record);
  await new Promise(resolve => setImmediate(resolve));
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: { loginId: 'next' } }) });
  const opening = manager.open(f.id, record.ssh, 'next', 1455);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'closing']);
  release();
  await Promise.all([closing, opening]);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'closing', 'close', 'open:1455']);
  assert.equal(manager.records.get(f.id).loginId, 'next');
  f.master.emit('close');
});

test('master closes while cancellation is in flight without leaving timers', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  record.ssh.closeLocalForward = async () => { f.calls.push('closing'); await gate; };
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: null }) });
  const closing = manager._poll(f.id, record);
  await new Promise(resolve => setImmediate(resolve));
  f.master.emit('close');
  assert.equal(manager.records.size, 0);
  assert.equal(record.pollTimer._destroyed, true);
  assert.equal(record.expiryTimer._destroyed, true);
  release();
  await closing;
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'closing']);
});

test('a different login waits for opening then replaces the previous forward', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  const manager = f.service.callbackForward;
  const ssh = f.service.devices.loginSshConnection();
  const original = ssh.openLocalForward;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let opens = 0;
  ssh.openLocalForward = async port => { if (++opens === 1) await gate; return original(port); };
  let reads = 0;
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: { loginId: ++reads === 1 ? 'L' : 'next' } }) });
  const first = manager.open(f.id, ssh, 'L', 1455);
  const second = manager.open(f.id, ssh, 'next', 1455);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, []);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(f.calls, ['open:1455', 'close', 'open:1455']);
  assert.equal(manager.records.get(f.id).loginId, 'next');
  f.master.emit('close');
});

test('a changed SSH master during opening discards the result', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  const ssh = f.service.devices.loginSshConnection();
  ssh.openLocalForward = async () => { ssh.master = new EventEmitter(); return { master: f.master }; };
  await assert.rejects(f.service.open({}, f.id, url), error => error.code === 'forward_failed');
  assert.deepEqual(f.calls, []);
  assert.equal(f.service.callbackForward.records.size, 0);
});

test('non-loopback link is independent of an opening forward', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const other = 'https://login.test/device';
  const f = setup(url);
  f.service.fetch = f.service.callbackForward.fetch = async () => ({
    ok: true, json: async () => ({ active: { loginId: 'L' }, last: null, links: [url, other] }),
  });
  const ssh = f.service.devices.loginSshConnection();
  const original = ssh.openLocalForward;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  ssh.openLocalForward = async port => { await gate; return original(port); };
  const opening = f.service.open({}, f.id, url);
  await new Promise(resolve => setImmediate(resolve));
  await f.service.open({}, f.id, other);
  assert.deepEqual(f.calls, ['browser']);
  release();
  await opening;
  assert.deepEqual(f.calls, ['browser', 'open:1455', 'browser']);
  f.master.emit('close');
});

test('a failed state read keeps the forward until the next check', async () => {
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const record = manager.records.get(f.id);
  manager.fetch = async () => { throw new Error('offline'); };
  await manager._poll(f.id, record);
  assert.equal(manager.records.size, 1);
  f.master.emit('close');
  assert.equal(manager.records.size, 0);
});

async function nextCheck(t) {
  t.mock.timers.tick(2_000);
  await new Promise(resolve => setImmediate(resolve));
}

test('a failed state read schedules the next check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  let reads = 0;
  manager.fetch = async () => {
    if (++reads === 1) throw new Error('offline');
    return { ok: true, json: async () => ({ active: null }) };
  };
  await nextCheck(t);
  assert.equal(reads, 1);
  assert.deepEqual(f.calls, ['open:1455', 'browser']);
  assert.equal(manager.records.size, 1);
  await nextCheck(t);
  assert.equal(reads, 2);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'close']);
  assert.equal(manager.records.size, 0);
});

test('a failed connection read while polling keeps the forward and checks again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  await f.service.open({}, f.id, url);
  const manager = f.service.callbackForward;
  const ssh = f.service.devices.loginSshConnection();
  const original = ssh.connection;
  let lookups = 0;
  ssh.connection = () => {
    if (++lookups === 1) throw new Error('backend unavailable');
    return original();
  };
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: null }) });
  await nextCheck(t);
  assert.equal(lookups, 1);
  assert.deepEqual(f.calls, ['open:1455', 'browser']);
  assert.equal(manager.records.size, 1);
  await nextCheck(t);
  assert.equal(lookups, 2);
  assert.deepEqual(f.calls, ['open:1455', 'browser', 'close']);
  assert.equal(manager.records.size, 0);
});

test('a failed connection read while opening keeps the forward and polls', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = `https://login.test/?redirect_uri=${encodeURIComponent('http://localhost:1455/auth')}`;
  const f = setup(url);
  const manager = f.service.callbackForward;
  const ssh = f.service.devices.loginSshConnection();
  const original = ssh.connection;
  let lookups = 0;
  ssh.connection = () => {
    if (++lookups === 1) throw new Error('backend unavailable');
    return original();
  };
  await manager.open(f.id, ssh, 'L', 1455);
  assert.equal(lookups, 1);
  assert.deepEqual(f.calls, ['open:1455']);
  assert.equal(manager.records.size, 1);
  manager.fetch = async () => ({ ok: true, json: async () => ({ active: null }) });
  await nextCheck(t);
  assert.equal(lookups, 2);
  assert.deepEqual(f.calls, ['open:1455', 'close']);
  assert.equal(manager.records.size, 0);
});
