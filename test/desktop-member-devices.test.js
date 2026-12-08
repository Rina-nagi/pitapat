const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { format } = require('node:util');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const DeviceService = require('../desktop/main/DeviceService');
const MemberKeyStore = require('../desktop/main/MemberKeyStore');
const MemberDeviceSync = require('../desktop/main/MemberDeviceSync');
const MemberOfferService = require('../desktop/main/MemberOfferService');
const tailnetMessage = require('../kit/core/tailnet/tailnetMessage');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

const key = 'x'.repeat(43);

test('member sync persists one private key, serves a real forward, and removes revoked devices', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-sync-'));
  const upstream = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, version: '1', capabilities: [] }));
    if (req.url === '/api/home-group') return res.writeHead(req.headers.authorization === `Bearer ${key}` ? 200 : 401).end('{}');
    return res.end(JSON.stringify({ source: 'member' }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${upstream.address().port}`;
  const server = { connection: () => ({}), deviceStatus: () => ({ state: 'offline' }), onStatus: () => () => {} };
  const logs = [], originals = {};
  for (const level of ['log', 'info', 'warn', 'error']) {
    originals[level] = console[level];
    console[level] = (...args) => logs.push(format(...args));
  }
  t.after(() => { for (const level of Object.keys(originals)) console[level] = originals[level]; });
  const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
  const window = { webContents: { isDestroyed: () => false }, isDestroyed: () => false }, events = [];
  const devices = new DeviceService({ registry, server, mainWindow: () => window, sendEvent: value => events.push(value),
    backendInstaller: { close() {} }, restartLocal() {} });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
  const keys = new MemberKeyStore({ userData: root, privateFiles });
  devices.setMemberKeyStore(keys);
  let offers = [{ id: 'offer-1', deviceId: 'device-a', name: 'member', address, viewKey: key }];
  let active = [{ id: 'device-a' }], fail = false;
  const deviceLink = { request: async (method, route) => {
    if (fail) throw new Error('offline');
    if (route === '/api/device-offers') return { offers: structuredClone(offers) };
    if (route === '/api/device-keys') return { devices: structuredClone(active) };
    if (method === 'DELETE') { offers = offers.filter(offer => !route.endsWith(offer.id)); return { ok: true }; }
    throw new Error('unexpected route');
  } };
  const sync = new MemberDeviceSync({ server, deviceLink, devices, registry, keys });
  t.after(async () => {
    await sync.destroy(); await devices.destroy(); upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve)); fs.rmSync(root, { recursive: true, force: true });
  });
  await sync.refresh();
  assert.equal(offers.length, 0);
  assert.equal(registry.list().length, 1);
  const record = registry.list()[0];
  assert.equal(record.role, 'member');
  assert.equal(fs.readFileSync(path.join(root, 'devices.json'), 'utf8').includes(key), false);
  assert.deepEqual(keys.read()['device-a'], { address, viewKey: key });
  const forward = devices.connections.get(record.id);
  for (let i = 0; i < 200 && forward.device().state !== 'ready'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(forward.device().state, 'ready');
  const member = devices.listDevices({ sender: window.webContents }).find(item => item.id === record.id);
  assert.equal(member.role, 'member');
  assert.equal(member.install, null);
  assert.equal(JSON.stringify(devices.listDevices({ sender: window.webContents })).includes(key), false);
  assert.ok(events.length > 0);
  assert.equal(JSON.stringify(events).includes(key), false);
  const connection = forward.connection();
  assert.equal(connection.token, key);
  assert.deepEqual(await (await fetch(`${connection.baseUrl}/api/agents/status`, {
    headers: { Authorization: `Bearer ${connection.token}` },
  })).json(), { source: 'member' });
  const updatedKey = 'y'.repeat(43);
  const updatedAddress = 'http://127.0.0.1:1';
  offers = [{ id: 'offer-2', deviceId: 'device-a', name: 'updated', address: updatedAddress, viewKey: updatedKey }];
  await sync.refresh();
  assert.equal(registry.list().length, 1);
  assert.equal(registry.list()[0].address, updatedAddress);
  assert.equal(registry.list()[0].name, 'updated');
  assert.deepEqual(keys.read()['device-a'], { address: updatedAddress, viewKey: updatedKey });
  assert.equal(offers.length, 0);
  const updatedForward = devices.connections.get(record.id);
  assert.notEqual(updatedForward, forward);
  assert.equal(updatedForward.address, updatedAddress);
  assert.equal(updatedForward.viewKey, updatedKey);
  active = []; fail = true;
  await sync.refresh();
  assert.equal(registry.list().length, 1);
  assert.deepEqual(keys.read()['device-a'], { address: updatedAddress, viewKey: updatedKey });
  fail = false;
  await sync.refresh();
  assert.equal(registry.list().length, 1);
  assert.equal(registry.list()[0].revoked, true);
  assert.equal(keys.read()['device-a'], undefined);
  assert.equal(updatedForward.stopped, true);
  assert.equal(devices.connections.has(record.id), false);
  await assert.rejects(fetch(`${connection.baseUrl}/healthz`));
  offers = [{ id: 'stale', deviceId: 'device-a', name: 'member', address, viewKey: key }];
  await sync.refresh();
  assert.equal(offers.length, 0);
  assert.equal(registry.list().length, 1);
  assert.equal(registry.list()[0].revoked, true);
  assert.deepEqual(keys.read(), {});
  assert.equal(logs.join('\n').includes(key), false);
  assert.equal(logs.join('\n').includes(updatedKey), false);
});

test('member local alias is authoritative in replies, lists and events across sync and reconnection', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-alias-'));
  const upstream = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, version: '1', capabilities: [] }));
    return res.writeHead(req.headers.authorization === `Bearer ${key}` ? 200 : 401).end('{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${upstream.address().port}`;
  const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
  const record = registry.upsertMember({ deviceKeyId: 'device-a', name: 'original-member', address });
  const keys = new MemberKeyStore({ userData: root,
    privateFiles: process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined });
  keys.write({ 'device-a': { address, viewKey: key } });
  const window = { webContents: { isDestroyed: () => false, mainFrame: {} }, isDestroyed: () => false };
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame }, events = [];
  const server = { connection: () => ({}), deviceStatus: () => ({ state: 'offline' }), onStatus: () => () => {} };
  const devices = new DeviceService({ registry, server, mainWindow: () => window, sendEvent: value => events.push(value), restartLocal() {} });
  let offers = [], active = [{ id: 'device-a' }];
  const sync = new MemberDeviceSync({ server, devices, registry, keys, deviceLink: { request: async (method, route) => {
    if (route === '/api/device-offers') return { offers: structuredClone(offers) };
    if (route === '/api/device-keys') return { devices: structuredClone(active) };
    if (method === 'DELETE') { offers = []; return { ok: true }; }
    throw new Error('unexpected route');
  } } });
  t.after(async () => {
    await sync.destroy(); await devices.destroy(); upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve)); fs.rmSync(root, { recursive: true, force: true });
  });
  devices.setMemberKeyStore(keys);
  const forward = devices.connections.get(record.id);
  for (let i = 0; i < 200 && forward.device().state !== 'ready'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(forward.device().state, 'ready'); assert.equal(forward.device().name, 'original-member');
  const shown = () => devices.listDevices(event).find(device => device.id === record.id);
  const checkAlias = () => {
    assert.equal(shown().name, 'local-alias');
    assert.equal(events.at(-1).find(device => device.id === record.id).name, 'local-alias');
    assert.equal(new DeviceRegistry({ file: registry.file }).list()[0].name, 'local-alias');
  };
  assert.equal(devices.renameDevice(event, record.id, 'local-alias').name, 'local-alias'); checkAlias();
  await sync.refresh(); assert.equal(devices.connections.get(record.id), forward); checkAlias();
  forward.setState({ state: 'offline', reason: 'unreachable' });
  assert.equal(shown().state, 'offline'); assert.equal(shown().reason, 'unreachable'); checkAlias();
  offers = [{ id: 'fresh-offer', deviceId: 'device-a', name: 'upstream-renamed', address, viewKey: key }];
  await sync.refresh();
  const reconnected = devices.connections.get(record.id);
  assert.notEqual(reconnected, forward); assert.equal(forward.stopped, true);
  for (let i = 0; i < 200 && reconnected.device().state !== 'ready'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(shown().state, 'ready'); checkAlias();
  active = []; await sync.refresh();
  assert.equal(shown().reason, 'revoked'); assert.equal(devices.connections.has(record.id), false); checkAlias();
});

test('restoring an existing member does not log its key', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-restore-'));
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
  const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
  const address = 'http://127.0.0.1:1';
  const record = registry.upsertMember({ deviceKeyId: 'device-a', name: 'member', address });
  const keys = new MemberKeyStore({ userData: root, privateFiles });
  keys.write({ 'device-a': { address, viewKey: key } });
  const logs = [], originals = {};
  for (const level of ['log', 'info', 'warn', 'error']) {
    originals[level] = console[level];
    console[level] = (...args) => logs.push(format(...args));
  }
  t.after(() => { for (const level of Object.keys(originals)) console[level] = originals[level]; });
  const server = { connection: () => ({}), deviceStatus: () => ({ state: 'offline' }), onStatus: () => () => {} };
  const devices = new DeviceService({ registry, server, mainWindow: () => null, sendEvent() {}, restartLocal() {} });
  t.after(async () => { await devices.destroy(); fs.rmSync(root, { recursive: true, force: true }); });
  devices.setMemberKeyStore(keys);
  const forward = devices.connections.get(record.id);
  assert.ok(forward);
  assert.equal(forward.viewKey, key);
  await forward.start();
  assert.equal(logs.join('\n').includes(key), false);
});

test('restart never sends a partially updated key to an old address', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-address-'));
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
  const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
  const record = registry.upsertMember({ deviceKeyId: 'device-a', name: 'member', address: 'https://old.example' });
  const keys = new MemberKeyStore({ userData: root, privateFiles });
  keys.write({ 'device-a': { address: 'https://new.example', viewKey: key } });
  const server = { connection: () => ({}), deviceStatus: () => ({ state: 'offline' }), onStatus: () => () => {} };
  const devices = new DeviceService({ registry, server, mainWindow: () => null, sendEvent() {}, restartLocal() {} });
  t.after(async () => { await devices.destroy(); fs.rmSync(root, { recursive: true, force: true }); });
  devices.setMemberKeyStore(keys);
  assert.equal(devices.connections.has(record.id), false);
  let updated;
  devices.updateMember = async (value, viewKey) => { updated = { value, viewKey }; };
  let cards = [{ id: 'offer', deviceId: 'device-a', name: 'member', address: 'https://new.example', viewKey: key }];
  const sync = new MemberDeviceSync({ server, devices, registry, keys, deviceLink: { request: async (method, route) => {
    if (route === '/api/device-offers') return { offers: structuredClone(cards) };
    if (route === '/api/device-keys') return { devices: [{ id: 'device-a' }] };
    if (method === 'DELETE') { cards = []; return { ok: true }; }
    throw new Error('unexpected route');
  } } });
  t.after(() => sync.destroy());
  await sync.refresh();
  assert.equal(registry.reload()[0].address, 'https://new.example');
  assert.equal(updated.value.address, 'https://new.example');
  assert.equal(updated.viewKey, key);
  assert.equal(cards.length, 0);
});

test('failed offer or device list leaves records, keys and pending offers unchanged', async t => {
  for (const [failedRoute, existing] of [['/api/device-offers', true], ['/api/device-keys', true], ['/api/device-keys', false]]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-read-failure-'));
    const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
    const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
    const keys = new MemberKeyStore({ userData: root, privateFiles });
    if (existing) {
      registry.upsertMember({ deviceKeyId: 'device-a', name: 'member', address: 'https://member.example' });
      keys.write({ 'device-a': { address: 'https://member.example', viewKey: key } });
    }
    const read = file => fs.existsSync(file) ? fs.readFileSync(file) : null;
    const before = [read(registry.file), read(keys.file)];
    let changed = 0, failing = true;
    let offers = [{ id: 'offer', deviceId: 'device-a', name: 'new', address: 'https://member.example', viewKey: key }];
    const devices = { reconcileMemberConnections: async () => { changed++; }, removeMember: async () => { changed++; },
      updateMember: async () => { changed++; } };
    const server = { deviceStatus: () => ({ state: 'offline' }), onStatus: () => () => {} };
    const deviceLink = { request: async (method, route) => {
      if (failing && route === failedRoute) throw new Error('offline');
      if (method === 'DELETE') { changed++; offers = []; return; }
      if (route === '/api/device-offers') return { offers: structuredClone(offers) };
      return { devices: [{ id: 'device-a' }] };
    } };
    const sync = new MemberDeviceSync({ server, deviceLink, devices, registry, keys });
    try {
      await sync.refresh();
      assert.equal(changed, 0);
      assert.equal(offers.length, 1);
      assert.deepEqual([read(registry.file), read(keys.file)], before);
      if (!existing) {
        failing = false;
        await sync.refresh();
        assert.equal(registry.reload()[0].deviceKeyId, 'device-a');
        assert.deepEqual(keys.read()['device-a'], { address: 'https://member.example', viewKey: key });
        assert.deepEqual(offers, []);
      }
    } finally {
      await sync.destroy(); fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('sync removes orphan keys and registrations without a key or fresh offer', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-orphans-'));
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
  const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
  const keys = new MemberKeyStore({ userData: root, privateFiles });
  keys.write({ orphan: { address: 'https://orphan.example', viewKey: key } });
  registry.upsertMember({ deviceKeyId: 'missing', name: 'member', address: 'https://member.example' });
  const server = { deviceStatus: () => ({ state: 'offline' }), onStatus: () => () => {} };
  const devices = { reconcileMemberConnections: async () => {}, removeMember: async record => registry.remove(record.id) };
  const deviceLink = { request: async (_method, route) => route === '/api/device-offers'
    ? { offers: [] } : { devices: [{ id: 'missing' }] } };
  const sync = new MemberDeviceSync({ server, deviceLink, devices, registry, keys });
  t.after(async () => { await sync.destroy(); fs.rmSync(root, { recursive: true, force: true }); });
  await sync.refresh();
  assert.deepEqual(keys.read(), {});
  assert.deepEqual(registry.reload(), []);
});

for (const [target, method, occurrence, after] of [
  ['keys', 'write', 1, false], ['keys', 'write', 1, true],
  ['registry', 'upsertMember', 1, false], ['registry', 'upsertMember', 1, true],
  ['keys', 'read', 2, false], ['registry', 'reload', 2, false],
  ['devices', 'updateMember', 1, false], ['devices', 'updateMember', 1, true],
]) {
  test(`sync recovers ${target}.${method} failure ${after ? 'after' : 'before'} call ${occurrence}`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-failure-'));
    const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
    const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
    const keys = new MemberKeyStore({ userData: root, privateFiles });
    const devices = { reconcileMemberConnections: async () => {}, removeMember: async record => registry.remove(record.id),
      updateMember: async () => {} };
    let cards = [{ id: 'offer', deviceId: 'device-a', name: 'a', address: 'https://member.example', viewKey: key }];
    const server = { deviceStatus: () => ({ state: 'offline' }), onStatus: () => () => {} };
    const deviceLink = { request: async (verb, route) => {
      if (route === '/api/device-offers') return { offers: structuredClone(cards) };
      if (route === '/api/device-keys') return { devices: [{ id: 'device-a' }] };
      if (verb === 'DELETE') { cards = []; return { ok: true }; }
      throw new Error('unexpected route');
    } };
    const sync = new MemberDeviceSync({ server, deviceLink, devices, registry, keys });
    t.after(async () => { await sync.destroy(); fs.rmSync(root, { recursive: true, force: true }); });
    const object = { keys, registry, devices }[target];
    const original = object[method].bind(object);
    const warn = console.warn, messages = [];
    console.warn = (...args) => { messages.push(args.join(' ')); };
    t.after(() => { console.warn = warn; });
    let calls = 0;
    object[method] = (...args) => {
      calls++;
      if (calls !== occurrence) return original(...args);
      if (after) {
        const value = original(...args);
        if (value && typeof value.then === 'function') return value.then(() => { throw new Error(`injected ${key}`); });
      }
      throw new Error(`injected ${key}`);
    };
    await sync.refresh();
    assert.ok(messages.length > 0);
    assert.equal(messages.join('\n').includes(key), false);
    assert.equal(cards.length, 1);
    object[method] = original;
    await sync.refresh();
    assert.equal(cards.length, 0);
    const records = registry.reload();
    assert.equal(records.length, 1);
    assert.equal(records[0].deviceKeyId, 'device-a');
    assert.deepEqual(keys.read(), { 'device-a': { address: 'https://member.example', viewKey: key } });
  });
}

test('launch waits for the existing door sync and exits without sending after destroy', async () => {
  let release, statuses = 0, offers = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const service = new MemberOfferService({
    phoneServe: { waitForLaunchSync: () => pending, status: async () => { statuses++; return { state: 'ready', url: 'https://member.test/m/' }; } },
    deviceLink: { request: async method => { if (method === 'GET') return { linked: true }; offers++; } },
  });
  const launch = service.launch();
  assert.equal(statuses, 0);
  service.destroy();
  release();
  await launch;
  assert.equal(statuses, 0);
  assert.equal(offers, 0);
});

test('join opens only off or stale doors; launch never opens a door', async () => {
  for (const state of ['ready', 'off', 'stale', 'conflict', 'not-running', 'not-installed', 'error']) {
    let opens = 0, sent = 0;
    const phoneServe = { waitForLaunchSync: async () => {}, status: async () => ({ state, url: 'https://example.test/m/', detail: `reason-${state}` }),
      enable: async () => { opens++; return { state: 'ready', url: 'https://example.test/m/' }; } };
    const deviceLink = { request: async (method, route, body) => {
      if (method === 'GET') return { linked: true };
      sent++; assert.deepEqual(body, { address: 'https://example.test' });
    } };
    const service = new MemberOfferService({ phoneServe, deviceLink });
    const result = await service.join();
    assert.equal(opens, ['off', 'stale'].includes(state) ? 1 : 0);
    assert.equal(result.code, ['ready', 'off', 'stale'].includes(state) ? 'offered' : 'door_unavailable');
    if (result.code === 'door_unavailable') assert.equal(result.message, `reason-${state}`);
    const before = opens;
    await service.launch();
    assert.equal(opens, before);
    assert.equal(sent, (['ready', 'off', 'stale'].includes(state) ? 1 : 0) + (state === 'ready' ? 1 : 0));
  }
  for (const state of ['ready', 'off', 'stale', 'conflict', 'not-running', 'not-installed', 'error']) {
    let opens = 0, statuses = 0, sends = 0;
    const service = new MemberOfferService({ phoneServe: { waitForLaunchSync: async () => {},
      status: async () => { statuses++; return { state }; }, enable: async () => { opens++; } },
    deviceLink: { request: async method => { if (method === 'GET') return { linked: false }; sends++; } } });
    await service.launch();
    assert.equal(statuses, 0);
    assert.equal(opens, 0);
    assert.equal(sends, 0);
  }
  for (const state of ['off', 'stale']) {
    let sends = 0;
    const service = new MemberOfferService({ phoneServe: { status: async () => ({ state }),
      enable: async () => ({ state: 'error', detail: 'failed to open' }) },
    deviceLink: { request: async () => { sends++; } } });
    assert.deepEqual(await service.join(), { code: 'door_unavailable', message: 'failed to open' });
    assert.equal(sends, 0);
  }
  const service = new MemberOfferService({ phoneServe: { status: async () => ({ state: 'ready', url: 'https://example.test/m/' }) },
    deviceLink: { request: async () => { throw new Error('offline'); } } });
  assert.equal((await service.join()).code, 'offer_failed');
});

test('each tailnet code for an offer reaches the result with its own sentence and the code', async () => {
  for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
    const service = new MemberOfferService({
      phoneServe: { status: async () => ({ state: 'ready', url: 'https://example.test/m/' }) },
      deviceLink: { request: async () => { throw Object.assign(new Error('request failed'), { code }); } },
    });
    assert.deepEqual(await service.join(),
      { code: 'offer_failed', message: `卡没递到主设备：${tailnetMessage(code)}。`, reason: code });
  }
});
