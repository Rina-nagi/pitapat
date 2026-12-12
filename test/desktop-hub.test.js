const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID, createHash } = require('node:crypto');
const BOARD_TABLES = require('../src/lib/BoardMoveTables');
const { REQUEST_BYTES } = require('../src/lib/dm-attachments');
const HubService = require('../desktop/main/HubService');
const HubFiles = require('../desktop/main/HubFiles');
const PhoneServe = require('../desktop/main/PhoneServe');
const assertPrivateFile = require('./assert-private-file');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');

function fixture(t, ids = ['local', 'one'], { realPrivateFiles = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-hub-'));
  const userData = path.join(root, 'local');
  fs.mkdirSync(userData);
  const hubs = [];
  t.after(async () => {
    for (const hub of hubs) await hub.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const rows = ids.map(id => ({ id, name: id, state: 'ready', enabled: true,
    capabilities: ['device-keys'], homeBridge: { connected: true } }));
  const events = [], writes = [], restarts = [], forwards = [], requests = [], logs = [], actions = [];
  const keys = new Map(ids.map(id => [id, new Map()]));
  const health = new Map(ids.map(id => [id, { homeBridge: { connected: true } }]));
  const tailscaleCalls = [];
  const notInstalled = { state: 'not-installed', url: null, detail: '没有安装 Tailscale' };
  const phoneServe = {
    async tailnetStatus() { return notInstalled; },
    async status() { return notInstalled; },
    async waitForLaunchSync() {},
  };
  const connections = new Map();
  let failWrite = null, failRestart = null, issueBlocked = null, collide = 0;
  const disk = new Map(), attempts = [];
  for (const id of ids.filter(id => id !== 'local')) {
    const connection = {
      port: 3200 + connections.size,
      hubRuntime() { return { port: this.port, logFile: path.posix.join('/remote', id, 'server-log.jsonl') }; },
      connection() { return { baseUrl: `http://${id}.test:3200`, token: `desktop-${id}` }; },
      async tailscale(action, port, targetPort) {
        tailscaleCalls.push({ id, action, port, targetPort });
        return { code: 127, stdout: '', stderr: 'tailscale: command not found' };
      },
      async readFile(file) { return disk.get(file) ?? null; },
      async writeFile(file, content) {
        writes.push({ id, file, content });
        actions.push('write');
        if (failWrite === id && file.endsWith('/home-bridge.json')) { failWrite = null; throw new Error('disk refused'); }
        if (content === null) disk.delete(file); else disk.set(file, content);
      },
      async restartBackend() {
        restarts.push(id); actions.push('restart');
        return failRestart === id ? { ok: false, reason: 'not_a_service' } : { ok: true };
      },
      async openForward(direction, listenPort, targetPort) {
        attempts.push({ id, direction, listenPort, targetPort });
        if (direction === 'R' && collide-- > 0) throw Object.assign(new Error('remote port forwarding failed'), { code: 'tunnel_failed' });
        const handle = { id, direction, listenPort, targetPort, active: true };
        forwards.push(handle);
        return handle;
      },
      forwardActive(handle) { return handle.active; },
      async closeForward(handle) { handle.active = false; },
    };
    connections.set(id, connection);
  }
  const devices = {
    hubDevices: () => structuredClone(rows), hubSsh: id => connections.get(id),
    setHubService(value) { this.hub = value; },
    setLocalHomeBridge(value) { rows.find(row => row.id === 'local').homeBridge = value; },
  };
  const server = { port: 3100,
    connection() { return { baseUrl: `http://local.test:${this.port}`, token: 'desktop-local' }; },
    async restart() { restarts.push('local'); actions.push('restart'); if (failRestart === 'local') throw new Error('restart failed'); },
  };
  const epoch = randomUUID(), empty = { count: 0, digest: createHash('sha256').digest('hex') };
  const emptyBoard = Object.fromEntries(Object.keys(BOARD_TABLES).map(table => [table, empty]));
  const fetchRequest = async (value, options = {}) => {
    const url = new URL(value), id = url.hostname.split('.')[0], method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ id, method, route: url.pathname, body });
    if (url.pathname === '/healthz') return Response.json(health.get(id));
    if (url.pathname === '/api/group-names') return Response.json({ app: '一起的群' });
    if (url.pathname === '/api/home-bridge/retry') return Response.json({ ok: true });
    if (url.pathname === '/api/memory-move/export') return Response.json({ kind: 'mousecrew', windows: [] });
    if (url.pathname === '/api/archive-move/export') return Response.json({ kind: 'mousecrew', device: `fixture-${id}`, windows: [] });
    if (url.pathname === '/api/home-move/board/export') return Response.json({ epoch, manifest: emptyBoard });
    if (url.pathname === '/api/home-move/group/export') return Response.json({ epoch, manifest: { messages: empty }, requestBytes: REQUEST_BYTES });
    if (url.pathname === '/api/home-move/custody/export') return Response.json({ epoch, archive: [], memory: [] });
    const records = keys.get(id);
    if (url.pathname === '/api/device-keys' && method === 'GET') {
      return Response.json({ devices: [...records.values()].map(({ key, ...record }) => record) });
    }
    if (url.pathname === '/api/device-keys' && method === 'POST') {
      const journal = JSON.parse(fs.readFileSync(path.join(userData, 'hub.json'), 'utf8')).transaction;
      assert.ok(journal.issues.some(issue => issue.issueId === body.issueId));
      const record = { id: `key-${body.issueId}`, issueId: body.issueId, name: body.name, key: `secret-${body.issueId}`, createdAt: 'now' };
      records.set(record.id, record);
      if (issueBlocked) await issueBlocked;
      return Response.json(record);
    }
    if (method === 'DELETE') { records.delete(decodeURIComponent(url.pathname.split('/').at(-1))); return Response.json({ ok: true }); }
    throw new Error(`unexpected request ${method} ${url.pathname}`);
  };
  const calls = [];
  const makeFake = () => (process.platform === 'win32' ? createFakeWindowsPrivateFiles({ calls }).files : undefined);
  const makeHub = ({ realPrivateFiles = false } = {}) => {
    const hub = new HubService({ userData, devices, server, phoneServe, sendEvent: state => events.push(state),
      fetch: fetchRequest, logger: value => logs.push(value), privateFiles: realPrivateFiles ? undefined : makeFake() });
    hubs.push(hub);
    return hub;
  };
  const hub = makeHub({ realPrivateFiles });
  const files = new HubFiles({ userData, ssh: id => connections.get(id), privateFiles: realPrivateFiles ? undefined : makeFake() });
  return { root, userData, hub, makeHub, makeFake, privateFilesCalls: calls, rows, files, disk, writes, restarts, forwards, attempts, requests, keys, logs, events, actions, devices, server, connections,
    phoneServe, health, tailscaleCalls,
    failWrite(id) { failWrite = id; }, failRestart(id) { failRestart = id; }, clearRestartFailure() { failRestart = null; },
    blockIssue(promise) { issueBlocked = promise; }, collide(count) { collide = count; },
    read: id => files.read(id), journal: () => JSON.parse(fs.readFileSync(path.join(userData, 'hub.json'), 'utf8')) };
}

function row(state, id) { return state.devices.find(device => device.deviceId === id); }

test('archive move retries on the existing HubService beat after one online timeout without device events', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const h = fixture(t), original = h.hub.fetch;
  let fail = true, manifests = 0, imported = 0, committed = 0;
  h.hub.fetch = async (value, options) => {
    const route = new URL(value).pathname, body = JSON.parse(options?.body || '{}');
    if (route === '/api/archive-move/export') {
      if (body.windowId) return Response.json({ device: 'fixture-one', rows: [{ original: 1 }, { original: 2 }], done: true });
      manifests += 1;
      if (fail) { fail = false; throw new DOMException('single timeout', 'TimeoutError'); }
      return Response.json({ kind: 'mousecrew', device: 'fixture-one', windows: [{ windowId: 'window', count: 2 }] });
    }
    if (route === '/api/archive-move/import') { imported += body.rows.length; return Response.json({ imported: 2, duplicate: 0 }); }
    if (route === '/api/archive-move/commit') { committed += 1; return Response.json({ moved: 2 }); }
    return original(value, options);
  };
  await h.hub.set('local'); await h.hub.move.running;
  assert.equal(manifests, 1);
  assert.equal(h.journal().archiveMoves.one.status, 'blocked');
  t.mock.timers.tick(59999); await h.hub.move.running;
  assert.equal(manifests, 1);
  t.mock.timers.tick(1);
  const automatic = h.hub.move.running;
  assert.ok(automatic, 'the original interval, not a device event or manual retry, starts the next attempt');
  assert.equal(h.hub.move.run(), automatic, 'a simultaneous trigger shares the same running move');
  await automatic;
  assert.equal(manifests, 2); assert.equal(imported, 2); assert.equal(committed, 1);
  assert.equal(h.journal().archiveMoves.one.status, 'done');
  t.mock.timers.tick(60000); await h.hub.move.running;
  assert.equal(manifests, 2); assert.equal(committed, 1);
});

test('switching home records pending for B instead of A done and waits for manual enrollment', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  await h.hub.set('local'); await h.hub.move.running;
  assert.equal(h.journal().archiveMoves.two.homeDeviceId, 'local');
  assert.equal(h.journal().archiveMoves.two.status, 'done');
  h.rows[2].state = 'offline';
  await h.hub.set('one'); await h.hub.move.running;
  assert.equal(h.journal().archiveMoves.two.homeDeviceId, 'one');
  assert.equal(h.hub.selection.moveProgress('two').status, 'pending');
  assert.equal(h.journal().archiveMoves.two.reason, 'not_joined');
  const count = () => h.requests.filter(request => request.id === 'two' && request.route === '/api/archive-move/export').length;
  const before = count();
  h.rows[2].state = 'ready';
  await h.hub.changed(); await h.hub.move.running;
  assert.equal(h.journal().members.two.homeDeviceId, 'local');
  assert.equal(h.journal().archiveMoves.two.status, 'pending');
  assert.equal(count(), before, 'reconnection must not enroll or export the member into B');
  await h.hub.retry(); await h.hub.move.running;
  assert.equal(h.journal().members.two.homeDeviceId, 'one');
  assert.equal(h.journal().archiveMoves.two.homeDeviceId, 'one');
  assert.equal(h.journal().archiveMoves.two.status, 'done');
  assert.equal(count(), before + 1, 'the original manual enrollment is still the entry into B');
});

test('changed starts the archive move after member restart clears needsRestart, never before', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = fixture(t);
  h.failRestart('one');
  await h.hub.set('local'); await h.hub.move.running;
  const exports = () => h.requests.filter(request => request.id === 'one' && request.route === '/api/archive-move/export').length;
  assert.equal(h.journal().members.one.needsRestart, true);
  assert.equal(exports(), 0);
  h.clearRestartFailure();
  await h.hub.selection.restartMember('one');
  assert.equal(h.journal().members.one.needsRestart, false);
  await h.hub.changed(); await h.hub.move.running;
  assert.equal(exports(), 1);
  assert.equal(h.journal().archiveMoves.one.status, 'done');
});

test('set stops an in-flight archive move before configuring the next home or importing into the old home', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = fixture(t), original = h.hub.fetch, calls = [];
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const exporting = new Promise(resolve => { started = resolve; });
  h.hub.fetch = async (value, options) => {
    const url = new URL(value), body = JSON.parse(options?.body || '{}');
    if (!url.pathname.startsWith('/api/archive-move/')) return original(value, options);
    calls.push({ id: url.hostname.split('.')[0], route: url.pathname });
    if (url.pathname === '/api/archive-move/export') {
      if (body.windowId) return Response.json({ device: 'fixture-one', rows: [{ original: 1 }], done: true });
      if (url.hostname === 'one.test') { started(); await gate; }
      return Response.json({ kind: 'mousecrew', device: 'fixture-one', windows: [{ windowId: 'window', count: 1 }] });
    }
    if (url.pathname === '/api/archive-move/import') return Response.json({ imported: 1, duplicate: 0 });
    return Response.json({ moved: 1 });
  };
  await h.hub.set('local'); await exporting;
  const inflight = h.hub.move.running, configure = h.hub.selection.configure.bind(h.hub.selection);
  t.mock.method(h.hub.selection, 'configure', async (...args) => { await inflight; return configure(...args); });
  const switching = h.hub.set('one');
  release();
  await switching; await h.hub.move.running;
  assert.ok(calls.some(call => call.id === 'one' && call.route === '/api/archive-move/export'));
  assert.equal(calls.filter(call => call.id === 'local' && call.route === '/api/archive-move/import').length, 0);
  assert.equal(calls.filter(call => call.id === 'one' && call.route === '/api/archive-move/commit').length, 0);
  assert.equal(h.journal().homeDeviceId, 'one');
});

function tailnetFixture(h) {
  const statuses = new Map(h.rows.map(({ id }) => [id, {
    BackendState: 'Running', MagicDNSSuffix: 'tailnet.ts.net.',
    CurrentTailnet: { MagicDNSEnabled: true }, Self: { DNSName: `${id}.tailnet.ts.net.` },
    CertDomains: [`${id}.tailnet.ts.net`],
  }]));
  const serves = new Map(h.rows.filter(({ id }) => id !== 'local').map(({ id }) => [id, null]));
  const failures = new Map(), phone = { state: 'ready' }, phoneCalls = [];
  h.phoneServe.tailnetStatus = async () => statuses.get('local')
    ? PhoneServe.parseTailnetStatus(JSON.stringify(statuses.get('local'))) : { state: 'not-installed', url: null, detail: 'fake missing command' };
  h.phoneServe.status = async () => {
    phoneCalls.push('status');
    return { state: phone.state, url: ['ready', 'off', 'stale', 'conflict'].includes(phone.state)
      ? 'https://local.tailnet.ts.net/m/' : null, detail: 'fake phone Serve' };
  };
  for (const name of ['enable', 'applyServe', 'syncForLaunch']) h.phoneServe[name] = async () => {
    phoneCalls.push(name); throw new Error(`unexpected phone action ${name}`);
  };
  for (const [id, connection] of h.connections) connection.tailscale = async (action, port, targetPort) => {
    if (h.rows.find(row => row.id === id)?.state !== 'ready') throw Object.assign(new Error('fake SSH offline'), { code: 'device_offline' });
    h.tailscaleCalls.push({ id, action, port, targetPort });
    if (action === 'status') return statuses.has(id)
      ? { code: 0, stdout: JSON.stringify(statuses.get(id)), stderr: '' }
      : { code: 127, stdout: '', stderr: 'tailscale: command not found' };
    if (action === 'serve-status') return { code: 0, stdout: JSON.stringify(serves.get(id)), stderr: '' };
    if (action === 'on') {
      assert.deepEqual(h.journal().ports[id].serve, { port, targetPort });
      const failed = failures.get(id);
      if (failed?.length) return failed.shift();
      const config = serves.get(id) || {};
      config.TCP ||= {}; config.Web ||= {};
      config.TCP[port] = { HTTPS: true };
      const host = PhoneServe.normalizeDnsName(statuses.get(id).Self.DNSName);
      config.Web[`${host}:${port}`] = { Handlers: { '/': { Proxy: `http://127.0.0.1:${targetPort}` } } };
      serves.set(id, config);
    } else if (action === 'off') {
      assert.ok(h.journal().cleanup.some(item => item.homeDeviceId === id && item.serve?.port === port));
      const config = serves.get(id);
      if (config?.TCP) delete config.TCP[port];
      if (config?.Web) for (const key of Object.keys(config.Web)) if (key.endsWith(`:${port}`)) delete config.Web[key];
    } else throw new Error(`unexpected fake tailscale action ${action}`);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { statuses, serves, failures, phone, phoneCalls };
}

for (const homeId of ['local', 'one']) for (const memberId of ['local', 'two']) {
  for (const condition of ['same tailnet', 'missing', 'other tailnet', 'MagicDNS off']) {
    test(`tailnet route ${homeId} -> ${memberId}: ${condition}`, async t => {
      const h = fixture(t, ['local', 'one', 'two']), ts = tailnetFixture(h);
      if (condition === 'missing') ts.statuses.delete('two');
      if (condition === 'other tailnet') ts.statuses.get('two').MagicDNSSuffix = 'other.ts.net';
      if (condition === 'MagicDNS off') ts.statuses.get('two').CurrentTailnet.MagicDNSEnabled = false;
      if (memberId === 'local' && homeId !== 'local') {
        if (condition === 'missing') ts.statuses.delete('local');
        if (condition === 'other tailnet') ts.statuses.get('local').MagicDNSSuffix = 'other.ts.net';
        if (condition === 'MagicDNS off') ts.statuses.get('local').CurrentTailnet.MagicDNSEnabled = false;
      }
      const state = await h.hub.set(homeId);
      if (memberId === homeId) {
        assert.equal(row(state, memberId).route, 'self');
        assert.equal((await h.read(memberId)).config, null);
        return;
      }
      const direct = condition === 'same tailnet', record = h.journal().members[memberId];
      assert.equal(record.route, direct ? 'tailnet' : 'ssh');
      const config = JSON.parse((await h.read(memberId)).config);
      const port = homeId === 'local' ? null : h.journal().ports[homeId].serve?.port;
      const expected = homeId === 'local' ? 'https://local.tailnet.ts.net/' : `https://one.tailnet.ts.net:${port}/`;
      assert.equal(config.privateUrl, direct ? expected : `http://127.0.0.1:${memberId === 'local'
        ? h.journal().ports[homeId].local : h.journal().ports[homeId].members[memberId]}/`);
      assert.equal(config.publicUrl, config.privateUrl);
      assert.equal(row(state, memberId).route, direct ? 'tailnet' : homeId === 'local' || memberId === 'local' ? 'direct' : 'relay');
      if (direct) assert.equal(h.forwards.some(item => item.active && item.direction === 'R' && item.id === memberId), false);
      assert.equal(config.kind, 'mousecrew'); assert.equal(config.tokenFile, 'hub-device-key.json');
      assert.deepEqual(config.group, { room: 'group-dev', name: '一起的群', members: [] });
    });
  }
}

for (const state of ['not-installed', 'not-running', 'error', 'off', 'stale', 'ready', 'conflict']) {
  test(`local home phone Serve ${state}: only ready is tailnet and selection cannot enable it`, async t => {
    const h = fixture(t), ts = tailnetFixture(h); ts.phone.state = state;
    const result = await h.hub.set('local');
    assert.equal(h.journal().members.one.route, state === 'ready' ? 'tailnet' : 'ssh');
    assert.equal(row(result, 'one').route, state === 'ready' ? 'tailnet' : 'direct');
    assert.ok(ts.phoneCalls.every(call => call === 'status'));
    assert.equal(fs.existsSync(path.join(h.userData, 'phone-serve.json')), false);
    assert.equal(h.tailscaleCalls.some(call => call.action === 'on' || call.action === 'off'), false);
  });
}

for (const failure of ['permission', 'occupied', 'other', 'no certificates']) {
  test(`server Serve ${failure}: SSH with a specific home message, not blind port retries`, async t => {
    const h = fixture(t), ts = tailnetFixture(h);
    const outputs = { permission: 'Access denied\nTo not require root, use \'sudo tailscale set --operator=$USER\' once.',
      occupied: 'cannot serve web; already serving TCP', other: 'unexpected daemon response' };
    if (failure === 'no certificates') ts.statuses.get('one').CertDomains = [];
    else ts.failures.set('one', Array.from({ length: failure === 'occupied' ? 3 : 1 }, () =>
      ({ code: 1, stdout: '', stderr: outputs[failure] })));
    const result = await h.hub.set('one');
    assert.equal(h.journal().members.local.route, 'ssh');
    assert.equal(row(result, 'local').route, 'direct');
    const message = row(result, 'one').message;
    assert.match(message, failure === 'permission' ? /operator=\$USER/ : failure === 'occupied' ? /三个口/ : failure === 'no certificates' ? /HTTPS.*证书/ : /命令失败/);
    assert.equal(h.tailscaleCalls.filter(call => call.action === 'on').length, failure === 'no certificates' ? 0 : failure === 'occupied' ? 3 : 1);
  });
}

for (const action of ['switch', 'unset', 'remove']) {
  test(`server Serve ownership survives ${action}: close only the recorded matching port`, async t => {
    const h = fixture(t), ts = tailnetFixture(h);
    await h.hub.set('one');
    const port = h.journal().ports.one.serve.port, config = ts.serves.get('one');
    config.TCP[9443] = { HTTPS: true };
    config.Web['one.tailnet.ts.net:9443'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } };
    const other = structuredClone(config.Web['one.tailnet.ts.net:9443']);
    if (action === 'switch') await h.hub.set('local');
    else if (action === 'unset') await h.hub.set(null);
    else {
      await h.hub.beforeRemove('one');
      assert.ok(h.tailscaleCalls.some(call => call.action === 'off' && call.port === port));
      h.connections.delete('one'); h.rows.splice(h.rows.findIndex(item => item.id === 'one'), 1);
      await h.hub.changed();
    }
    assert.deepEqual(h.tailscaleCalls.filter(call => call.action === 'off'), [{ id: 'one', action: 'off', port, targetPort: null }]);
    assert.equal(config.TCP[port], undefined);
    assert.deepEqual(config.Web['one.tailnet.ts.net:9443'], other);
    assert.equal(h.journal().ports.one.serve, undefined);
    assert.equal(h.journal().cleanup.some(item => item.serve), false);
  });
}

for (const unrecorded of [false, true]) {
  test(`server Serve ${unrecorded ? 'has no ownership record' : 'was repointed by somebody else'}: leave it and choose another port`, async t => {
    const h = fixture(t), ts = tailnetFixture(h); await h.hub.set('one');
    const port = h.journal().ports.one.serve.port;
    if (unrecorded) h.hub.selection.save(value => { delete value.ports.one.serve; });
    else ts.serves.get('one').Web[`one.tailnet.ts.net:${port}`].Handlers['/'].Proxy = 'http://127.0.0.1:9999';
    const previous = structuredClone(ts.serves.get('one').Web[`one.tailnet.ts.net:${port}`]);
    await h.hub.set('one');
    assert.notEqual(h.journal().ports.one.serve.port, port);
    assert.deepEqual(ts.serves.get('one').Web[`one.tailnet.ts.net:${port}`], previous);
    assert.equal(h.tailscaleCalls.some(call => call.action === 'off' && call.port === port), false);
  });
}

test('server backend port change retargets only its owned Serve; tailnet members keep exact bytes and retry their bridges', async t => {
  const h = fixture(t, ['local', 'one', 'two']), ts = tailnetFixture(h); await h.hub.set('one');
  const before = await h.read('two'), port = h.journal().ports.one.serve.port;
  const writes = h.writes.length, restarts = h.restarts.length, requests = h.requests.length;
  h.connections.get('one').port++;
  await h.hub.changed();
  assert.deepEqual(await h.read('two'), before);
  assert.equal(h.writes.length, writes); assert.equal(h.restarts.length, restarts);
  assert.equal(ts.serves.get('one').Web[`one.tailnet.ts.net:${port}`].Handlers['/'].Proxy, `http://127.0.0.1:${h.connections.get('one').port}`);
  assert.ok(h.requests.slice(requests).some(request => request.id === 'two' && request.route === '/api/home-bridge/retry'));
  assert.equal(h.forwards.length, 0); assert.equal(h.hub.keepAlive(), false);
});

for (const lost of ['one', 'two']) test(`tailnet survives ${lost} SSH loss without config changes or relay keepAlive`, async t => {
  const h = fixture(t, ['local', 'one', 'two']); tailnetFixture(h); await h.hub.set('one');
  const before = await h.read('two'), writes = h.writes.length, restarts = h.restarts.length;
  h.rows.find(item => item.id === lost).state = 'offline';
  await h.hub.changed();
  assert.equal(row(h.hub.snapshot(), 'two').state, 'connected');
  assert.equal(row(h.hub.snapshot(), 'two').route, 'tailnet');
  assert.deepEqual(await h.read('two'), before);
  assert.equal(h.writes.length, writes); assert.equal(h.restarts.length, restarts);
  assert.equal(h.forwards.length, 0); assert.equal(h.hub.keepAlive(), false);
});

for (const error of ['unauthorized', 'token_unreadable']) test(`tailnet fresh healthz ${error} cannot fall back to SSH`, async t => {
  const h = fixture(t); tailnetFixture(h);
  h.health.set('one', { homeBridge: { connected: false, error } });
  const state = await h.hub.set('local');
  assert.equal(row(state, 'one').reason, 'home_unreachable');
  assert.equal(h.journal().members.one.route, 'tailnet');
  assert.equal(h.restarts.filter(id => id === 'one').length, 1);
  assert.equal(h.forwards.length, 0);
  const oldKey = h.journal().members.one.keyId;
  h.health.set('one', { homeBridge: { connected: true } });
  await h.hub.retry();
  assert.notEqual(h.journal().members.one.keyId, oldKey);
  assert.equal(h.keys.get('local').has(oldKey), false);
  assert.equal(h.journal().members.one.route, 'tailnet');
  assert.equal(h.journal().members.one.needsRestart, false);
});

test('tailnet non-auth failure uses fresh healthz for 30 seconds, then persists one SSH route and does not oscillate', async t => {
  const h = fixture(t); tailnetFixture(h);
  h.health.set('one', { homeBridge: { connected: false, error: 'network' } });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const selecting = h.hub.set('local');
  for (let attempt = 0; attempt < 100 && !h.requests.some(request => request.id === 'one' && request.route === '/healthz'); attempt++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(h.requests.some(request => request.id === 'one' && request.route === '/healthz'));
  assert.equal(h.journal().members.one.route, 'tailnet');
  const tailnet = JSON.parse((await h.read('one')).config);
  assert.equal(tailnet.privateUrl, 'https://local.tailnet.ts.net/');
  t.mock.timers.tick(30000);
  const state = await selecting;
  assert.equal(h.journal().members.one.route, 'ssh');
  assert.equal(row(state, 'one').message, 'Tailscale 连不上家，已改走 SSH');
  assert.equal(h.restarts.filter(id => id === 'one').length, 2);
  const config = JSON.parse((await h.read('one')).config);
  assert.match(config.privateUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(config.privateUrl, config.publicUrl);
  assert.ok(h.forwards.some(forward => forward.direction === 'R' && forward.active));
  const writes = h.writes.length, restarts = h.restarts.length;
  await h.hub.changed();
  assert.equal(h.writes.length, writes); assert.equal(h.restarts.length, restarts);
  assert.equal(h.journal().members.one.route, 'ssh');
});

for (const [target, condition] of [['one', 'missing'], ['one', 'not running'], ['one', 'MagicDNS off'], ['local', 'not running']]) {
  test(`initial server-home decision rejects ${target} ${condition} without failing selection`, async t => {
    const h = fixture(t), ts = tailnetFixture(h);
    if (condition === 'missing') ts.statuses.delete(target);
    else if (condition === 'not running') ts.statuses.get(target).BackendState = 'NeedsLogin';
    else ts.statuses.get(target).CurrentTailnet.MagicDNSEnabled = false;
    const state = await h.hub.set('one');
    assert.equal(state.homeDeviceId, 'one'); assert.equal(row(state, 'local').state, 'connected');
    assert.equal(h.journal().members.local.route, 'ssh');
    assert.equal(h.tailscaleCalls.some(call => call.action === 'on'), false);
  });
}

for (const response of [{ code: 1, stdout: '', stderr: 'failed' }, { code: 124, stdout: '', stderr: 'timed out' },
  { code: 0, stdout: '{not JSON', stderr: '' }]) {
  test(`remote status code ${response.code} ${response.stdout ? 'invalid JSON' : 'command failure'} selects SSH, not failed selection`, async t => {
    const h = fixture(t); tailnetFixture(h);
    const connection = h.connections.get('one'), run = connection.tailscale.bind(connection);
    connection.tailscale = (action, port, targetPort) => action === 'status' ? Promise.resolve(response) : run(action, port, targetPort);
    const state = await h.hub.set('one');
    assert.equal(row(state, 'local').state, 'connected');
    assert.equal(h.journal().members.local.route, 'ssh');
    assert.ok(h.forwards.some(forward => forward.active && forward.direction === 'L'));
  });
}

for (const pending of [false, true]) test(`C004 offline deletion of ${pending ? 'a previous home with pending Serve' : 'the current home'} forgets control and explains manual closure`, async t => {
  const h = fixture(t, ['local', 'one', 'two']); tailnetFixture(h); await h.hub.set('one');
  const port = h.journal().ports.one.serve.port;
  h.rows.find(device => device.id === 'one').state = 'offline';
  if (pending) await h.hub.set('local');
  await h.hub.beforeRemove('one');
  h.connections.delete('one'); h.rows.splice(h.rows.findIndex(device => device.id === 'one'), 1);
  const calls = h.tailscaleCalls.length;
  await h.hub.changed(); await h.hub.retry();
  assert.equal(h.hub.snapshot().devices.some(device => device.deviceId === 'one'), false);
  assert.equal(h.journal().ports.one.serve, undefined);
  assert.equal(h.journal().cleanup.some(item => item.homeDeviceId === 'one' && item.serve), false);
  const command = `tailscale serve --https=${port} off`;
  assert.ok(row(h.hub.snapshot(), 'local').message.includes(command));
  assert.ok(row(h.hub.snapshot(), 'local').message.includes('one'));
  assert.ok(h.logs.some(message => message.includes(command)));
  assert.equal(h.tailscaleCalls.slice(calls).some(call => call.id === 'one'), false);
  await h.hub.set('local');
  assert.equal(h.hub.snapshot().devices.some(device => device.message?.includes(command)), false);
});

test('local backend port change keeps tailnet member bytes and never opens a forward', async t => {
  const h = fixture(t); tailnetFixture(h); await h.hub.set('local');
  const before = await h.read('one'), writes = h.writes.length, restarts = h.restarts.length;
  h.server.port++; await h.hub.changed();
  assert.deepEqual(await h.read('one'), before);
  assert.equal(h.writes.length, writes); assert.equal(h.restarts.length, restarts);
  assert.equal(h.forwards.length, 0);
});

test('turning off phone Serve moves the local home tailnet member to SSH without enabling Serve', async t => {
  const h = fixture(t), ts = tailnetFixture(h); await h.hub.set('local');
  ts.phone.state = 'off'; await h.hub.changed();
  assert.equal(h.journal().members.one.route, 'ssh');
  assert.ok(h.forwards.some(forward => forward.active && forward.direction === 'R'));
  assert.ok(ts.phoneCalls.every(call => call === 'status'));
});

test('server Serve disappeared and cannot be reopened: only its tailnet members fall back to SSH', async t => {
  const h = fixture(t), ts = tailnetFixture(h); await h.hub.set('one');
  ts.serves.set('one', null);
  ts.failures.set('one', [{ code: 1, stdout: '', stderr: 'Access denied: use operator=$USER' }]);
  await h.hub.changed();
  assert.equal(h.journal().members.local.route, 'ssh');
  assert.ok(h.forwards.some(forward => forward.active && forward.direction === 'L'));
  assert.match(row(h.hub.snapshot(), 'one').message, /operator/);
});

test('a late tailnet member catches up to the home new Serve port without a fresh key', async t => {
  const h = fixture(t, ['local', 'one', 'two']), ts = tailnetFixture(h); await h.hub.set('one');
  const port = h.journal().ports.one.serve.port, before = await h.read('two');
  h.rows.find(device => device.id === 'two').state = 'offline';
  ts.serves.get('one').Web[`one.tailnet.ts.net:${port}`].Handlers['/'].Proxy = 'http://127.0.0.1:9999';
  await h.hub.changed();
  const next = h.journal().ports.one.serve.port;
  assert.notEqual(next, port); assert.deepEqual(await h.read('two'), before);
  h.rows.find(device => device.id === 'two').state = 'ready'; await h.hub.changed();
  const after = await h.read('two');
  assert.equal(new URL(JSON.parse(after.config).privateUrl).port, String(next));
  assert.equal(after.key, before.key); assert.equal(h.journal().members.two.route, 'tailnet');
});

for (const scenario of ['missing Serve', 'foreign recorded port', 'unrecorded Serve']) {
  test(`C002 App recovery ${scenario}: reconcile ownership without issuing fresh keys`, async t => {
    const h = fixture(t, ['local', 'one', 'two']), ts = tailnetFixture(h);
    await h.hub.set('one'); await h.hub.destroy();
    const port = h.journal().ports.one.serve.port, key = (await h.read('two')).key;
    if (scenario === 'missing Serve') ts.serves.set('one', null);
    else if (scenario === 'foreign recorded port') {
      ts.serves.get('one').Web[`one.tailnet.ts.net:${port}`].Handlers['/'].Proxy = 'http://127.0.0.1:9999';
    } else h.hub.selection.save(value => { delete value.ports.one.serve; });
    const old = structuredClone(ts.serves.get('one')?.Web?.[`one.tailnet.ts.net:${port}`]);
    const keys = h.keys.get('one').size, calls = h.tailscaleCalls.length;
    const reopened = h.makeHub(); await reopened.changed();
    const next = h.journal().ports.one.serve.port;
    assert.equal(h.journal().version, 1); assert.equal(h.keys.get('one').size, keys);
    assert.equal((await h.read('two')).key, key);
    assert.equal(row(reopened.snapshot(), 'two').route, 'tailnet');
    assert.equal(h.forwards.length, 0);
    if (scenario === 'missing Serve') assert.equal(next, port);
    else {
      assert.notEqual(next, port);
      assert.deepEqual(ts.serves.get('one').Web[`one.tailnet.ts.net:${port}`], old);
      assert.equal(h.tailscaleCalls.slice(calls).some(call => call.action === 'off' && call.port === port), false);
    }
    assert.equal(new URL(JSON.parse((await h.read('two')).config).privateUrl).port, String(next));
  });
}

test('C002 pending close survives an offline home and App restart; it is never reopened as the current home', async t => {
  const h = fixture(t), ts = tailnetFixture(h); await h.hub.set('one');
  const port = h.journal().ports.one.serve.port;
  h.rows.find(row => row.id === 'one').state = 'offline';
  await h.hub.set(null);
  assert.equal(h.journal().ports.one.serve, undefined);
  assert.ok(h.journal().cleanup.some(item => item.serve?.port === port));
  await h.hub.destroy(); h.rows.find(row => row.id === 'one').state = 'ready';
  const calls = h.tailscaleCalls.length, reopened = h.makeHub(); await reopened.changed();
  assert.equal(h.journal().cleanup.some(item => item.serve), false);
  assert.equal(ts.serves.get('one').TCP[port], undefined);
  assert.deepEqual(h.tailscaleCalls.slice(calls).filter(call => ['on', 'off'].includes(call.action)),
    [{ id: 'one', action: 'off', port, targetPort: null }]);
});

for (const inFlight of [false, true]) {
  test(`C003 stale local Serve ${inFlight ? 'waits only for the existing launch sync' : 'without launch sync becomes SSH immediately'}`, async t => {
    const h = fixture(t), ts = tailnetFixture(h); await h.hub.set('local'); await h.hub.destroy();
    const command = path.join(h.root, 'fake-tailscale');
    fs.writeFileSync(command, '#!/bin/sh\nexit 97\n', { mode: 0o700 });
    fs.writeFileSync(path.join(h.userData, 'phone-serve.json'), JSON.stringify({ enabled: true, port: 1111 }), { mode: 0o600 });
    const calls = []; let proxyPort = 1111, release, started;
    const applying = new Promise(resolve => { started = resolve; });
    const phone = new PhoneServe({ userData: h.userData, port: () => h.server.port, commandPath: command,
      execFile(_command, args, _options, callback) {
        calls.push(args);
        if (args[0] === 'status') callback(null, JSON.stringify(ts.statuses.get('local')), '');
        else if (args[1] === 'status') callback(null, JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: {
          'local.tailnet.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${proxyPort}` } } },
        } }), '');
        else { release = () => { proxyPort = h.server.port; callback(null, '', ''); }; started(); }
      } });
    let applyCount = 0, syncCount = 0;
    const apply = phone.applyServe.bind(phone), sync = phone.syncForLaunch.bind(phone);
    phone.applyServe = (...args) => { applyCount++; return apply(...args); };
    phone.syncForLaunch = () => { syncCount++; return sync(); };
    assert.equal((await phone.status()).state, 'stale');
    for (const name of ['tailnetStatus', 'status', 'waitForLaunchSync']) h.phoneServe[name] = phone[name].bind(phone);
    h.rows.find(row => row.id === 'local').state = 'connecting';
    const count = calls.length, reopened = h.makeHub(); await reopened.changed();
    assert.equal(calls.length, count);
    h.rows.find(row => row.id === 'local').state = 'ready';
    const launching = inFlight ? phone.syncForLaunch() : null;
    if (inFlight) await applying;
    let finished = false;
    const changing = reopened.changed().then(() => { finished = true; });
    await new Promise(resolve => setImmediate(resolve));
    const wasWaiting = !finished;
    release?.();
    if (inFlight) assert.equal(wasWaiting, true);
    await launching; await changing;
    assert.equal(h.journal().members.one.route, inFlight ? 'tailnet' : 'ssh');
    assert.equal(applyCount, inFlight ? 1 : 0); assert.equal(syncCount, inFlight ? 1 : 0);
    assert.equal(calls.filter(args => args[0] === 'serve' && args[1] === '--bg').length, inFlight ? 1 : 0);
    assert.ok(ts.phoneCalls.every(call => call === 'status'));
  });
}

for (const homeId of ['local', 'one']) test(`running Tailscale loss at ${homeId} waits on the saved route instead of automatically switching`, async t => {
  const h = fixture(t, ['local', 'one', 'two']), ts = tailnetFixture(h); await h.hub.set(homeId);
  ts.statuses.get(homeId).BackendState = 'Stopped';
  if (homeId === 'local') ts.phone.state = 'not-running';
  h.rows.find(row => row.id === 'two').homeBridge = { connected: false, error: 'network' };
  const before = await h.read('two'), writes = h.writes.length, restarts = h.restarts.length;
  await h.hub.changed();
  assert.equal(row(h.hub.snapshot(), 'two').state, 'waiting');
  assert.equal(h.journal().members.two.route, 'tailnet');
  assert.deepEqual(await h.read('two'), before);
  assert.equal(h.writes.length, writes); assert.equal(h.restarts.length, restarts);
});

test('retry rejudges only the failed tailnet member and keeps its key; connected members are untouched', async t => {
  const h = fixture(t, ['local', 'one', 'two']), ts = tailnetFixture(h); h.failRestart('two');
  await h.hub.set('local');
  const before = await h.read('one'), twoKey = (await h.read('two')).key;
  const writes = h.writes.length, restarts = h.restarts.length, keys = h.keys.get('local').size;
  ts.statuses.get('two').CurrentTailnet.MagicDNSEnabled = false; h.clearRestartFailure();
  const result = await h.hub.retry();
  assert.equal(h.journal().members.two.route, 'ssh');
  assert.equal(row(result, 'one').route, 'tailnet');
  assert.deepEqual(await h.read('one'), before); assert.equal((await h.read('two')).key, twoKey);
  assert.ok(h.writes.slice(writes).every(write => write.id === 'two'));
  assert.deepEqual(h.restarts.slice(restarts), ['two']);
  assert.equal(h.keys.get('local').size, keys);
});

test('old version-one hub data without route or Serve is restored as SSH without migration', async t => {
  const h = fixture(t, ['local', 'one', 'two']); await h.hub.set('one'); await h.hub.move.run(); await h.hub.destroy();
  h.hub.selection.save(value => { for (const member of Object.values(value.members)) delete member.route; });
  const file = path.join(h.userData, 'hub.json'), before = fs.readFileSync(file, 'utf8');
  const writes = h.writes.length, restarts = h.restarts.length, calls = h.tailscaleCalls.length;
  const reopened = h.makeHub(); await reopened.changed();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(row(reopened.snapshot(), 'two').route, 'relay');
  assert.equal(h.writes.length, writes); assert.equal(h.restarts.length, restarts);
  assert.equal(h.tailscaleCalls.length, calls);
  assert.ok(h.forwards.some(forward => forward.active && forward.direction === 'L'));
  assert.ok(h.forwards.some(forward => forward.active && forward.direction === 'R'));
});

test('select local home: write all members before restart, persist the selection, and connect through reverse forwarding', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  const state = await h.hub.set('local');
  assert.equal(state.homeDeviceId, 'local');
  assert.equal(state.busy, false);
  assert.equal(row(state, 'local').state, 'home');
  assert.equal(row(state, 'one').state, 'connected');
  assert.equal(row(state, 'two').state, 'connected');
  assert.deepEqual(h.restarts, ['one', 'two']);
  assert.ok(h.actions.indexOf('restart') > h.actions.lastIndexOf('write'));
  assert.ok(h.forwards.every(forward => forward.direction === 'R' && forward.targetPort === h.server.port));
  const member = await h.read('one'), config = JSON.parse(member.config);
  assert.equal(config.kind, 'mousecrew');
  assert.equal(config.privateUrl, config.publicUrl);
  assert.equal(config.group.name, '一起的群');
  assert.deepEqual(config.group.members, []);
  assert.equal(JSON.parse(member.key).token, [...h.keys.get('local').values()][0].key);
  assert.equal(h.journal().homeDeviceId, 'local');
  assertPrivateFile(path.join(h.userData, 'hub.json'), () => {
    assert.equal(fs.statSync(path.join(h.userData, 'hub.json')).mode & 0o777, 0o600);
  });
  assert.ok(h.events.some(event => event.busy && row(event, 'one').state === 'joining'));
  assert.equal(h.hub.keepAlive(), true);
  for (const record of h.keys.get('local').values()) {
    assert.equal(JSON.stringify(state).includes(record.key), false);
    assert.equal(h.logs.join('\n').includes(record.key), false);
  }
});

test('select server home: local member uses a fixed local forward and ordinary-member close policy', async t => {
  const h = fixture(t);
  const state = await h.hub.set('one');
  assert.equal(row(state, 'local').route, 'direct');
  assert.equal(row(state, 'one').role, 'home');
  assert.deepEqual(h.restarts, ['local']);
  const forward = h.forwards.find(item => item.direction === 'L');
  assert.equal(forward.id, 'one');
  assert.equal(forward.targetPort, h.connections.get('one').port);
  const local = await h.read('local');
  assert.equal(JSON.parse(local.config).privateUrl, `http://127.0.0.1:${forward.listenPort}/`);
  assertPrivateFile(path.join(h.userData, 'hub-device-key.json'), () => {
    assert.equal(fs.statSync(path.join(h.userData, 'hub-device-key.json')).mode & 0o777, 0o600);
  });
  assert.equal(h.hub.keepAlive(), false);
});

test('two servers use L then R through this computer and keep it alive as relay', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  const state = await h.hub.set('one');
  assert.equal(row(state, 'two').route, 'relay');
  const local = h.forwards.find(item => item.direction === 'L' && item.active);
  const reverse = h.forwards.find(item => item.direction === 'R' && item.active);
  assert.equal(reverse.id, 'two');
  assert.equal(reverse.targetPort, local.listenPort);
  assert.equal(h.hub.keepAlive(), true);
});

test('offline member fails without a write while the other members still join', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  h.rows.find(device => device.id === 'two').state = 'offline';
  const state = await h.hub.set('local');
  assert.equal(row(state, 'one').state, 'connected');
  assert.equal(row(state, 'two').reason, 'device_offline');
  assert.equal(row(state, 'two').state, 'failed');
  assert.equal(h.writes.some(write => write.id === 'two'), false);
});

test('retrying a failed member leaves the connected member forwarding, bridge and state untouched', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  h.rows[2].state = 'offline';
  await h.hub.set('local');
  const forward = h.forwards.find(item => item.id === 'one' && item.direction === 'R');
  const retries = h.requests.filter(request => request.id === 'one' && request.route === '/api/home-bridge/retry').length;
  const events = h.events.length;
  h.rows[2].state = 'ready';
  const state = await h.hub.retry();
  assert.equal(row(state, 'two').state, 'connected');
  assert.equal(row(state, 'one').state, 'connected');
  assert.equal(forward.active, true);
  assert.equal(h.attempts.filter(attempt => attempt.id === 'one' && attempt.direction === 'R').length, 1);
  assert.equal(h.requests.filter(request => request.id === 'one' && request.route === '/api/home-bridge/retry').length, retries);
  assert.ok(h.events.slice(events).every(event => row(event, 'one').state === 'connected'));
});

test('Nth member write failure restores all old bytes and revokes every issuance without restarting anyone', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  h.failWrite('two');
  const state = await h.hub.set('local');
  assert.equal(state.homeDeviceId, null);
  assert.deepEqual(await h.read('one'), { config: null, key: null });
  assert.deepEqual(await h.read('two'), { config: null, key: null });
  assert.equal(h.keys.get('local').size, 0);
  assert.deepEqual(h.restarts, []);
  assert.equal(h.journal().transaction, null);
});

for (const deviceId of ['local', 'one']) {
  test(`hand-written config on ${deviceId} is never overwritten`, async t => {
    const h = fixture(t, ['local', 'one', 'two']);
    await h.files.write(deviceId, { config: '{"hand-written":true}', key: null });
    const writes = h.writes.length;
    if (deviceId === 'local') {
      await assert.rejects(h.hub.set('two'), { code: 'locked' });
      assert.equal((await h.hub.get()).locked.reason, 'hand_written_config');
      assert.equal(h.writes.length, writes);
      assert.equal(h.keys.get('two').size, 0);
    } else {
      const state = await h.hub.set('local');
      assert.equal(row(state, 'one').reason, 'hand_written_config');
      assert.equal(row(state, 'two').state, 'connected');
      assert.equal(h.writes.slice(writes).some(write => write.id === 'one'), false);
    }
    assert.equal((await h.read(deviceId)).config, '{"hand-written":true}');
  });
}

test('hand-written local config reports its home kind so the phone page can tell an external home from a linked one', async t => {
  const cases = [['{"privateUrl":"https://home.example"}', 'external'], ['{"kind":"mousecrew"}', 'mousecrew'], ['{"kind":"other"}', null], ['not json', null], ['[]', null], ['null', null], ['"text"', null], ['5', null]];
  for (const [config, homeKind] of cases) {
    const h = fixture(t, ['local', 'one']);
    await h.files.write('local', { config, key: null });
    const locked = (await h.hub.get()).locked;
    assert.equal(locked.reason, 'hand_written_config');
    assert.equal(locked.homeKind, homeKind, config);
  }
});

test('restart failures preserve valid configuration; retry only restarts that member without issuing or writing again', async t => {
  const h = fixture(t);
  h.failRestart('one');
  let state = await h.hub.set('local');
  assert.equal(row(state, 'one').reason, 'not_a_service');
  const member = await h.read('one'), writes = h.writes.length, requests = h.requests.length;
  h.clearRestartFailure();
  state = await h.hub.retry();
  assert.equal(row(state, 'one').state, 'connected');
  assert.deepEqual(await h.read('one'), member);
  assert.equal(h.writes.length, writes);
  assert.equal(h.requests.slice(requests).some(request => request.method === 'POST' && request.route === '/api/device-keys'), false);
});

for (const nextHome of [null, 'one']) {
  test(`removed member restart survives ${nextHome === null ? 'unsetting' : 'promotion'} and retry only restarts`, async t => {
    const h = fixture(t);
    await h.hub.set('local');
    h.failRestart('one');
    const failed = await h.hub.set(nextHome);
    assert.equal(row(failed, 'one').reason, 'not_a_service');
    assert.deepEqual(await h.read('one'), { config: null, key: null });
    assert.equal(h.journal().members.one?.needsRestart, true);
    const restarts = h.restarts.length, writes = h.writes.length, requests = h.requests.length;
    h.clearRestartFailure();
    const retried = await h.hub.retry();
    assert.deepEqual(h.restarts.slice(restarts), ['one']);
    assert.equal(h.writes.length, writes);
    assert.equal(h.requests.slice(requests).some(request => request.method === 'POST' && request.route === '/api/device-keys'), false);
    assert.equal(h.journal().members.one, undefined);
    assert.equal(retried.homeDeviceId, nextHome);
    if (nextHome === null) assert.deepEqual(retried.devices, []);
    else assert.equal(row(retried, 'one').state, 'home');
  });

  test(`removed member restart resumes after ${nextHome === null ? 'unsetting' : 'promotion'} committed before restart`, async t => {
    const h = fixture(t);
    await h.hub.set('local');
    const restart = h.hub.selection.restartMember.bind(h.hub.selection);
    h.hub.selection.restartMember = async id => {
      if (id === 'one') throw new Error('interrupted before the restart call');
      await restart(id);
    };
    await h.hub.set(nextHome);
    assert.equal(h.journal().members.one?.needsRestart, true);
    const restarts = h.restarts.length, writes = h.writes.length, requests = h.requests.length;
    await h.hub.destroy();
    const resumed = h.makeHub();
    await resumed.changed();
    assert.deepEqual(h.restarts.slice(restarts), ['one']);
    assert.deepEqual(await h.read('one'), { config: null, key: null });
    assert.equal(h.journal().members.one, undefined);
    assert.equal(h.writes.length, writes);
    assert.equal(h.requests.slice(requests).some(request => request.method === 'POST' && request.route === '/api/device-keys'), false);
    assert.equal(resumed.snapshot().homeDeviceId, nextHome);
  });
}

test('a second selection fails busy immediately rather than joining the in-progress queue', async t => {
  const h = fixture(t);
  let release;
  h.blockIssue(new Promise(resolve => { release = resolve; }));
  const first = h.hub.set('local');
  await assert.rejects(h.hub.set('one'), { code: 'busy' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.hub.snapshot().busy, true);
  release();
  assert.equal((await first).homeDeviceId, 'local');
});

test('unknown, offline, and old home choices fail before changing any files', async t => {
  const h = fixture(t);
  await assert.rejects(h.hub.set('absent'), { code: 'unknown_device' });
  h.rows[1].state = 'offline';
  await assert.rejects(h.hub.set('one'), { code: 'device_offline' });
  h.rows[1].state = 'ready'; h.rows[1].capabilities = ['files'];
  await assert.rejects(h.hub.set('one'), { code: 'backend_too_old' });
  assert.equal(h.writes.length, 0);
  assert.equal(fs.existsSync(path.join(h.userData, 'hub.json')), false);
});

test('switching A to B removes B old member files, turns A into a member and revokes A old keys', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  const state = await h.hub.set('one');
  assert.equal(state.homeDeviceId, 'one');
  assert.equal(h.keys.get('local').size, 0);
  assert.equal(h.keys.get('one').size, 1);
  assert.deepEqual(await h.read('one'), { config: null, key: null });
  assert.equal(JSON.parse((await h.read('local')).config).kind, 'mousecrew');
  assert.equal(h.restarts.at(-1), 'one');
});

test('switch home still revokes the old home key when a skipped member became hand-written', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  await h.hub.set('local');
  const before = await h.read('two');
  const changed = { ...before, config: before.config + ' ' };
  await h.files.write('two', changed);
  const state = await h.hub.set('one');
  assert.equal(row(state, 'two').reason, 'hand_written_config');
  assert.deepEqual(await h.read('two'), changed);
  assert.equal(h.keys.get('local').size, 0);
  await h.hub.destroy();
  const resumed = h.makeHub();
  await resumed.changed();
  assert.equal(row(resumed.snapshot(), 'two').reason, 'hand_written_config');
});

test('an unconfigured member remains retryable after reopening instead of waiting forever', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  h.rows[2].state = 'offline';
  await h.hub.set('local');
  await h.hub.destroy();
  h.rows[2].state = 'ready';
  const resumed = h.makeHub();
  await resumed.changed();
  assert.equal(row(resumed.snapshot(), 'two').state, 'failed');
  assert.equal(row(resumed.snapshot(), 'two').reason, 'key_failed');
  assert.equal(row(await resumed.retry(), 'two').state, 'connected');
});

test('hub record with wide permissions is repaired without preventing startup or losing selection', async t => {
  const h = fixture(t, undefined, { realPrivateFiles: true });
  await h.hub.set('local');
  await h.hub.move.run();
  await h.hub.destroy();
  const file = path.join(h.userData, 'hub.json'), contents = fs.readFileSync(file, 'utf8');
  if (process.platform === 'win32') new WindowsAclFixture().grantRead(file, 'S-1-5-32-545');
  else fs.chmodSync(file, 0o644);
  let resumed;
  assert.doesNotThrow(() => { resumed = h.makeHub({ realPrivateFiles: true }); });
  await resumed.changed();
  assert.equal(resumed.snapshot().homeDeviceId, 'local');
  assert.equal(row(resumed.snapshot(), 'one').state, 'connected');
  assertPrivateFile(file, () => {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
  assert.equal(fs.readFileSync(file, 'utf8'), contents);
  if (process.platform === 'win32') assert.ok(h.logs.some(message => /收紧.*普通用户/.test(message)));
  else assert.ok(h.logs.some(message => /0600/.test(message)));
});

test('hub record with corrupt contents is preserved and starts without claiming old member configuration', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  await h.hub.destroy();
  const member = await h.read('one'), writes = h.writes.length;
  const corrupt = '{"version":1, not-json';
  fs.writeFileSync(path.join(h.userData, 'hub.json'), corrupt, { mode: 0o600 });
  let resumed;
  assert.doesNotThrow(() => { resumed = h.makeHub(); });
  assert.equal(resumed.snapshot().homeDeviceId, null);
  assert.equal(resumed.keepAlive(), false);
  const backups = fs.readdirSync(h.userData).filter(name => name.startsWith('hub.json.corrupt-'));
  assert.equal(backups.length, 1);
  const backup = path.join(h.userData, backups[0]);
  assert.equal(fs.readFileSync(backup, 'utf8'), corrupt);
  assertPrivateFile(backup, () => {
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
  });
  assert.ok(h.logs.some(message => message.includes(backup)));
  const state = await resumed.set('local');
  assert.equal(row(state, 'one').reason, 'hand_written_config');
  assert.deepEqual(await h.read('one'), member);
  assert.equal(h.writes.length, writes);
});

test('select null removes only app-owned files, revokes keys and restarts affected members', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  const restarts = h.restarts.length;
  const state = await h.hub.set(null);
  assert.equal(state.homeDeviceId, null);
  assert.deepEqual(await h.read('one'), { config: null, key: null });
  assert.equal(h.keys.get('local').size, 0);
  assert.deepEqual(h.restarts.slice(restarts), ['one']);
  assert.equal(h.hub.keepAlive(), false);
});

test('unfinished unsetting stays retryable after reopening when the offline member returns', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  h.rows[1].state = 'offline';
  await h.hub.set(null);
  assert.notEqual((await h.read('one')).config, null);
  await h.hub.destroy();
  h.rows[1].state = 'ready';
  const resumed = h.makeHub();
  await resumed.changed();
  assert.equal(row(resumed.snapshot(), 'one').state, 'failed');
  await resumed.retry();
  assert.deepEqual(await h.read('one'), { config: null, key: null });
  assert.deepEqual(h.journal().members, {});
  assert.deepEqual(resumed.snapshot().devices, []);
});

test('restart the App: use persisted selection and existing files without issuing, writing or restarting again', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  await h.hub.move.run();
  const before = await h.read('one'), writes = h.writes.length, restarts = h.restarts.length;
  await h.hub.destroy();
  const resumed = h.makeHub();
  await resumed.changed();
  assert.equal(resumed.snapshot().homeDeviceId, 'local');
  assert.equal(row(resumed.snapshot(), 'one').state, 'connected');
  assert.deepEqual(await h.read('one'), before);
  assert.equal(h.writes.length, writes);
  assert.equal(h.restarts.length, restarts);
  assert.ok(h.forwards.at(-1).active);
  assert.equal(h.requests.at(-1).route, '/api/home-bridge/retry');
});

for (const homeId of ['local', 'one']) {
  test(`${homeId} home backend port change retargets its forwarding without rewriting member config`, async t => {
    const h = fixture(t);
    await h.hub.set(homeId);
    await h.hub.move.running;
    const memberId = homeId === 'local' ? 'one' : 'local';
    const before = await h.read(memberId), writes = h.writes.length;
    if (homeId === 'local') h.server.port = 3901; else h.connections.get('one').port = 3902;
    await h.hub.changed();
    const forward = h.forwards.at(-1);
    assert.equal(forward.targetPort, homeId === 'local' ? 3901 : 3902);
    assert.deepEqual(await h.read(memberId), before);
    assert.equal(h.writes.length, writes);
    assert.equal(h.requests.at(-1).route, '/api/home-bridge/retry');
  });
}

for (const offlineId of ['one', 'two']) {
  test(`relay SSH loss at ${offlineId} waits without rewriting and reconnect restores forwards`, async t => {
    const h = fixture(t, ['local', 'one', 'two']);
    await h.hub.set('one');
    const before = await h.read('two'), writes = h.writes.length;
    h.rows.find(device => device.id === offlineId).state = 'offline';
    await h.hub.changed();
    assert.equal(row(h.hub.snapshot(), 'two').state, 'waiting');
    assert.deepEqual(await h.read('two'), before);
    h.rows.find(device => device.id === offlineId).state = 'ready';
    await h.hub.changed();
    assert.equal(row(h.hub.snapshot(), 'two').state, 'connected');
    assert.equal(h.writes.length, writes);
  });
}

test('relay App exit closes forwards but keeps configuration; reopening restores both halves', async t => {
  const h = fixture(t, ['local', 'one', 'two']);
  await h.hub.set('one');
  const before = await h.read('two');
  await h.hub.destroy();
  assert.ok(h.forwards.every(forward => !forward.active));
  assert.deepEqual(await h.read('two'), before);
  const resumed = h.makeHub();
  await resumed.changed();
  assert.ok(h.forwards.some(forward => forward.active && forward.direction === 'L'));
  assert.ok(h.forwards.some(forward => forward.active && forward.direction === 'R'));
});

test('reverse fixed-port collision chooses another port and rewrites then restarts only that member', async t => {
  const h = fixture(t);
  h.collide(1);
  const state = await h.hub.set('local');
  assert.equal(row(state, 'one').state, 'connected');
  assert.equal(h.restarts.filter(id => id === 'one').length, 2);
  assert.equal(JSON.parse((await h.read('one')).config).privateUrl, `http://127.0.0.1:${h.forwards.at(-1).listenPort}/`);
  assert.equal(h.attempts.filter(attempt => attempt.direction === 'R').length, 2);
});

test('interrupted reverse-port rewrite restores config, persisted port and actual forwarding together', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  const before = await h.read('one'), port = h.journal().ports.local.members.one;
  h.hub.selection.findOpenPort = async () => port === 45000 ? 45001 : 45000;
  await h.hub.tunnels.closeDevice('one');
  h.collide(1);
  const write = h.hub.files.write.bind(h.hub.files);
  h.hub.files.write = async (id, contents) => {
    await write(id, contents);
    throw new Error('interrupted after member write, before hub commit');
  };
  await h.hub.changed();
  assert.ok(h.journal().transaction, 'port rewrite must be journaled before the member write');
  await h.hub.destroy();
  const resumed = h.makeHub();
  await resumed.changed();
  const configPort = Number(new URL(JSON.parse((await h.read('one')).config).privateUrl).port);
  const persistedPort = h.journal().ports.local.members.one;
  const forward = h.forwards.findLast(item => item.id === 'one' && item.direction === 'R' && item.active);
  assert.equal(persistedPort, port);
  assert.equal(configPort, persistedPort);
  assert.equal(forward.listenPort, persistedPort);
  assert.deepEqual(await h.read('one'), before);
  assert.equal(h.journal().transaction, null);
  assert.equal(row(resumed.snapshot(), 'one').state, 'connected');
});

test('three refused reverse ports stop with the ambiguous SSH message and never try a fourth', async t => {
  const h = fixture(t);
  h.collide(10);
  const state = await h.hub.set('local');
  assert.equal(row(state, 'one').state, 'failed');
  assert.equal(row(state, 'one').reason, 'tunnel_failed');
  assert.equal(row(state, 'one').message, '这台不让在它上面开转发端口（可能 sshd 关了反向转发，也可能口都被占了）');
  const attempts = h.attempts.filter(attempt => attempt.direction === 'R');
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts.map(attempt => attempt.listenPort)).size, 3);
  await h.hub.changed();
  assert.equal(h.attempts.length, 3);
});

test('remove member cleans its files and key before it disappears', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  await h.hub.beforeRemove('one');
  assert.deepEqual(await h.read('one'), { config: null, key: null });
  assert.equal(h.keys.get('local').size, 0);
  assert.ok(h.forwards.every(forward => !forward.active));
});

test('remove home is the same as selecting null', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  await h.hub.beforeRemove('local');
  assert.equal(h.hub.snapshot().homeDeviceId, null);
  assert.deepEqual(await h.read('one'), { config: null, key: null });
  assert.equal(h.keys.get('local').size, 0);
});

test('disabling a member closes its forwards without changing configuration; enabling restores them', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  const before = await h.read('one'), writes = h.writes.length;
  await h.hub.beforeDisconnect('one');
  h.rows[1].state = 'disabled';
  await h.hub.changed();
  assert.ok(h.forwards.every(forward => !forward.active));
  assert.deepEqual(await h.read('one'), before);
  h.rows[1].state = 'ready';
  await h.hub.changed();
  assert.equal(row(h.hub.snapshot(), 'one').state, 'connected');
  assert.equal(h.writes.length, writes);
});

test('revoked home key is failed home_unreachable; retry issues a replacement and revokes the stale key', async t => {
  const h = fixture(t);
  await h.hub.set('local');
  const before = JSON.parse((await h.read('one')).key).token;
  h.rows[1].homeBridge = { connected: false, error: 'unauthorized' };
  await h.hub.changed();
  assert.equal(row(h.hub.snapshot(), 'one').reason, 'home_unreachable');
  h.rows[1].homeBridge = { connected: true };
  const state = await h.hub.retry();
  assert.equal(row(state, 'one').state, 'connected');
  assert.notEqual(JSON.parse((await h.read('one')).key).token, before);
  assert.equal(h.keys.get('local').size, 1);
});

test('crash journal recognizes a key-only partial write and recovers by exact issueId, preserving same-name keys', async t => {
  const h = fixture(t);
  const ours = randomUUID(), peer = randomUUID();
  h.keys.get('local').set('lost-response', { id: 'lost-response', name: 'one', issueId: ours, key: 'ours' });
  h.keys.get('local').set('peer-key', { id: 'peer-key', name: 'one', issueId: peer, key: 'peer' });
  const before = { config: null, key: null }, after = { config: '{"kind":"mousecrew"}', key: '{"token":"ours"}' };
  h.disk.set(h.files.paths('one').key, after.key);
  fs.writeFileSync(path.join(h.userData, 'hub.json'), JSON.stringify({ version: 1, homeDeviceId: null,
    ports: {}, members: {}, cleanup: [], transaction: { homeDeviceId: 'local',
      issues: [{ homeDeviceId: 'local', issueId: ours }], entries: [{ deviceId: 'one', before, after }] } }), { mode: 0o600 });
  const resumed = h.makeHub();
  await resumed.changed();
  assert.equal(resumed.snapshot().locked, null);
  assert.equal(resumed.snapshot().homeDeviceId, null);
  assert.deepEqual(await h.read('one'), before);
  assert.equal(h.keys.get('local').has('lost-response'), false);
  assert.equal(h.keys.get('local').has('peer-key'), true);
  assert.equal(h.journal().transaction, null);
  assert.deepEqual(h.restarts, []);
});

function mainFixture() {
  const events = new Map(), handlers = new Map();
  let ready, quits = 0, activates = 0, current = { homeDeviceId: null, devices: [] };
  const contents = {}, frame = {};
  class Inert {
    async prepare() {}
    launch() {}
    stop() {}
    cancelCompression() {}
    destroy() {}
  }
  class Server extends Inert {
    constructor() { super(); this.window = { webContents: contents }; }
    ensureWindow() { activates++; }
  }
  class Devices extends Inert {
    setLinkService() {}
    setMemberKeyStore() {}
    hubDevices() { return []; }
    listDevices(event) {
      if (event.sender !== contents || event.senderFrame !== frame) throw Object.assign(new Error('只允许主窗口'), { code: 'invalid_sender' });
      return [];
    }
  }
  class Hub {
    snapshot() { return current; }
    keepAlive() { return HubService.prototype.keepAlive.call(this); }
    get() { return current; }
    set(id) { throw Object.assign(new Error(`找不到这台设备：${id}`), { code: 'unknown_device' }); }
    retry() { return current; }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../desktop/main/index.js'), 'utf8'), {
    process: { env: {} }, URL,
    require(name) {
      if (name === 'electron') return { app: { getPath: () => '/fixture', getVersion: () => '0.2.0', requestSingleInstanceLock: () => true,
        setName() {}, setPath() {}, setAboutPanelOptions() {},
        whenReady: () => ({ then(callback) { ready = callback; } }), on: (name, listener) => events.set(name, listener), quit() { quits++; } },
        ipcMain: { handle: (name, listener) => handlers.set(name, listener) }, Menu: { setApplicationMenu() {} }, dialog: {}, shell: {} };
      if (name === 'node:path') return path;
      if (name === 'node:fs') return { mkdirSync() {} };
      if (name === './AppIdentity') return require('../desktop/main/AppIdentity');
      if (name === './appInstallVersion') return require('../desktop/main/appInstallVersion');
      if (name === './AppLoginItem') return class { sync() {} read() {} set() {} };
      if (name === './registerAppSettingsHandlers') return require('../desktop/main/registerAppSettingsHandlers');
      if (name === './HubService') return Hub;
      if (name === './DeviceLinkService') return class {
        setMemberOffer() {}
        createCode() { return { ok: true, value: { linkCode: 'fixture-code', expiresAt: 1 } }; }
        status() { return { ok: true, value: { linked: false } }; }
        join(code, name) { return { ok: true, value: { code, name } }; }
        retry() { return { ok: false, error: { code: 'not_connected', message: '未接上' } }; }
        leave() { return { ok: true, value: { needsRestart: true } }; }
      };
      if (name === './RemotePhoneDoor') return class { changed() {} };
      if (name === './DeviceService') return Devices;
      if (name === './registerDeviceHandlers') return require('../desktop/main/registerDeviceHandlers');
      if (name === './registerProfileHandlers') return require('../desktop/main/registerProfileHandlers');
      if (name === './registerCallHandlers') return require('../desktop/main/registerCallHandlers');
      if (name === './openMicrophoneSettings') return require('../desktop/main/openMicrophoneSettings');
      if (name === './registerLoginLinkHandlers') return require('../desktop/main/registerLoginLinkHandlers');
      if (name === './CallWindow') return class { devicesChanged() {} hangUp() {} };
      if (name === './ServerProcess') return Server;
      if (name === './buildMenu' || name === '../../kit/import/buildCompressPrompt') return () => null;
      if (name === './prepareUserDataDirectory') return () => {};
      if (name === './browserIpc') return () => {};
      return Inert;
    },
  });
  return { events, handlers, ready: () => ready(), sender: { sender: contents, senderFrame: frame },
    state(value) { current = value; }, quits: () => quits, activates: () => activates };
}

for (const failure of ['first selection rollback', 'unset with offline member']) {
  test(`no home after ${failure} exits through the real main window-closed callback`, async t => {
    const h = fixture(t, ['local', 'one', 'two']);
    if (failure === 'first selection rollback') h.failWrite('two');
    else {
      await h.hub.set('local');
      h.rows[2].state = 'offline';
    }
    const state = await h.hub.set(failure === 'first selection rollback' ? 'local' : null);
    assert.equal(state.homeDeviceId, null);
    assert.ok(state.devices.some(device => device.state === 'failed'));
    assert.ok(state.devices.every(device => device.route !== 'relay'));
    assert.equal(h.hub.keepAlive(), false);
    const main = mainFixture();
    await main.ready();
    main.state(state);
    main.events.get('window-all-closed')();
    assert.equal(main.quits(), 1);
  });
}

for (const [label, state, expected] of [
  ['local home', { homeDeviceId: 'local', devices: [] }, 0],
  ['server relay', { homeDeviceId: 'one', devices: [{ route: 'relay' }] }, 0],
  ['ordinary member', { homeDeviceId: 'one', devices: [{ route: 'direct' }] }, 1],
  ['no home', { homeDeviceId: null, devices: [] }, 1],
]) {
  test(`real main lifecycle wiring closes the last window as ${label} with ${expected ? 'exit' : 'no exit'}`, async () => {
    const main = mainFixture();
    await main.ready(); main.state(state);
    main.events.get('window-all-closed')();
    assert.equal(main.quits(), expected);
    main.events.get('activate')();
    assert.equal(main.activates(), 1);
    if (!expected) {
      let prevented = false;
      main.events.get('before-quit')({ preventDefault() { prevented = true; } });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(prevented, true);
      assert.equal(main.quits(), 1);
    }
  });
}

test('hub IPC enforces the main sender before touching the owner and preserves structured failure codes', async () => {
  const main = mainFixture();
  await main.ready();
  for (const channel of ['hub:get', 'hub:set', 'hub:retry']) {
    const denied = await main.handlers.get(channel)({ sender: {}, senderFrame: {} }, 'absent');
    assert.equal(denied.ok, false); assert.equal(denied.error.code, 'invalid_sender');
  }
  const result = await main.handlers.get('hub:set')(main.sender, 'absent');
  assert.equal(result.ok, false); assert.equal(result.error.code, 'unknown_device');
  assert.match(result.error.message, /找不到这台设备/);
});

test('preload hub calls resolve structured results and provide removable secret-free events', async () => {
  let bridge;
  const calls = [], listeners = new Map();
  const result = { ok: false, error: { code: 'unknown_device', message: '找不到这台设备' } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../desktop/preload/index.js'), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld(_name, value) { bridge = value; } }, ipcRenderer: {
      invoke: (...args) => { calls.push(args); return Promise.resolve(result); },
      on: (name, listener) => listeners.set(name, listener), removeListener: name => listeners.delete(name),
    } }),
  });
  assert.equal(await bridge.getHub(), result);
  assert.equal(await bridge.setHub('absent'), result);
  assert.equal(await bridge.retryHub(), result);
  assert.deepEqual(calls, [['hub:get'], ['hub:set', 'absent'], ['hub:retry']]);
  const states = [];
  const off = bridge.onHubEvent(state => states.push(state));
  listeners.get('hub:event')({ secret: 'not sent' }, { homeDeviceId: 'local' });
  assert.deepEqual(states, [{ homeDeviceId: 'local' }]);
  off(); assert.equal(listeners.has('hub:event'), false);
});

test('the injected checker is asked at the hub file checkpoints', {
  skip: process.platform !== 'win32' && 'the fake checker is only injected on win32',
}, async t => {
  const h = fixture(t);
  const reads = target => h.privateFilesCalls.filter(call => call.operation === 'read'
    && call.paths.includes(path.resolve(target))).length;
  const files = new HubFiles({ userData: h.userData, ssh: id => h.connections.get(id), privateFiles: h.makeFake() });
  await files.write('local', { config: '{"home":"bridge"}', key: '{"device":"key"}' });
  assert.equal(reads(h.userData), 1, 'userData was checked before the local write');
  assert.equal(reads(path.join(h.userData, 'home-bridge.json')), 1, 'the local bridge config was checked after it was written');
  assert.equal(reads(path.join(h.userData, 'hub-device-key.json')), 1, 'the local device key was checked after it was written');
  const hub = h.makeHub();
  await hub.selection.ports('one');
  assert.equal(reads(h.userData), 2, 'the selection save re-checked userData');
  h.makeHub();
  assert.ok(reads(path.join(h.userData, 'hub.json')) >= 1, 'a reopened hub checked hub.json');
});

test('link-owned local configuration uses the linked-device lock message', async t => {
  const h = fixture(t);
  await h.files.write('local', { config: '{"kind":"mousecrew"}', key: '{"token":"secret"}' });
  const request = h.hub.request.bind(h.hub);
  h.hub.request = (id, method, route, body) => route === '/api/device-link'
    ? Promise.resolve({ linked: true }) : request(id, method, route, body);
  const linked = await h.hub.get();
  assert.equal(linked.locked.reason, 'hand_written_config');
  assert.equal(linked.locked.message, '已关联到主设备，要换先退出连接');
  h.hub.request = (id, method, route, body) => route === '/api/device-link'
    ? Promise.resolve({ linked: false }) : request(id, method, route, body);
  const manual = await h.hub.get();
  assert.match(manual.locked.message, /手写/);
});

test('link IPC accepts only the main window and returns ordinary result objects', async () => {
  const h = mainFixture(); await h.ready();
  for (const [channel, args] of [
    ['device-link:create-code', []], ['device-link:cancel-member', ['unknown']],
    ['device-link:status', []], ['device-link:join', ['code', 'member']],
    ['device-link:retry', []], ['device-link:leave', []],
  ]) {
    const handler = h.handlers.get(channel);
    assert.equal((await handler({}, ...args)).error.code, 'forbidden');
    const result = await handler(h.sender, ...args);
    assert.equal(typeof result.ok, 'boolean');
    assert.doesNotThrow(() => structuredClone(result));
  }
});

test('snapshot carries a partial archive move on the member row and emits it when the record changes', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = fixture(t), original = h.hub.fetch;
  h.hub.fetch = async (value, options) => {
    const route = new URL(value).pathname, body = JSON.parse(options?.body || '{}');
    if (route === '/api/archive-move/export') {
      return Response.json(body.windowId
        ? { device: 'fixture-one', rows: [{ original: 1 }], done: true }
        : { kind: 'mousecrew', device: 'fixture-one', windows: [{ windowId: 'w', name: '一号', count: 1 }] });
    }
    if (route === '/api/archive-move/import') {
      return Response.json({ code: 'not_registered', error: '家里还没有这台设备的那扇窗口' }, { status: 409 });
    }
    return original(value, options);
  };
  await h.hub.set('local'); await h.hub.move.running;
  const record = row(h.hub.snapshot(), 'one').archiveMove;
  assert.equal(record.status, 'partial');
  assert.equal(record.reason, 'windows_refused');
  assert.deepEqual(record.windows, [{ windowId: 'w', name: '一号', reason: 'not_registered' }]);
  assert.ok(Number.isFinite(Date.parse(record.at)));
  assert.equal(row(h.hub.snapshot(), 'local').archiveMove, null);
  assert.ok(h.events.some(state => row(state, 'one')?.archiveMove?.status === 'partial'),
    'the write emitted a snapshot carrying the move');
});
