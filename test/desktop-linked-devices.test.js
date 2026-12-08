const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const DeviceService = require('../desktop/main/DeviceService');
const DeviceLinkService = require('../desktop/main/DeviceLinkService');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');

async function waitFor(check) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('state did not arrive');
}

test('linked device follows last successful local status and protects other devices and keys', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-devices-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, version: '1', capabilities: [] }));
    if (req.url === '/api/home-group') return res.writeHead(req.headers.authorization === 'Bearer test-view-key' ? 200 : 401).end('{}');
    return res.writeHead(401).end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, mainFrame: {} } };
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  let statusListener, status = { linked: false }, failure = null, statusCalls = 0;
  const registryFile = path.join(root, 'devices.json');
  const registryData = JSON.stringify([{ id: 'link-device-one', name: 'Other', sshTarget: 'dummy', enabled: false }]);
  fs.writeFileSync(registryFile, registryData);
  const registry = new DeviceRegistry({ file: registryFile });
  const events = [];
  const service = new DeviceService({ registry, server: {
    connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'local-secret' }),
    deviceStatus: () => ({ state: 'ready' }), onStatus: callback => { statusListener = callback; return () => {}; },
  }, mainWindow: () => window, sendEvent: value => events.push(value), restartLocal: async () => {},
    backendInstaller: { close() {} }, socketRoot: path.join(root, 'socket') });
  const linkService = { async request(_method, route) {
    if (route === '/api/device-link') { statusCalls += 1; if (failure) throw Object.assign(new Error(), { code: failure }); return status; }
    return { address: `http://127.0.0.1:${server.address().port}`, mainName: '公司', viewKey: 'test-view-key' };
  } };
  t.after(async () => { await service.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
  const linkedDevice = () => service.listDevices(event).find(item => item.kind === 'link');
  service.setLinkService(linkService);
  await service.linkRefresh;
  assert.deepEqual(service.listDevices(event).map(item => item.id), ['local', 'link-device-one']);
  failure = 'local_backend_unavailable';
  await service.refreshLink();
  assert.deepEqual(service.listDevices(event).map(item => item.id), ['local', 'link-device-one']);
  failure = null;
  status = { linked: true, deviceId: 'device-one' };
  statusListener({ state: 'ready' });
  await service.linkRefresh;
  await waitFor(() => linkedDevice()?.state === 'ready');
  const linked = linkedDevice();
  const firstLink = service.link;
  t.after(() => firstLink.stop());
  assert.equal(linked.kind, 'link'); assert.equal(linked.role, 'main'); assert.equal(linked.name, '公司');
  assert.equal(linked.id, 'link-device-one-link');
  assert.equal(linked.install, null);
  assert.equal(service.listDevices(event).find(item => item.id === 'link-device-one').install, null);
  assert.deepEqual(service.hubDevices().map(item => item.id), ['local', 'link-device-one']);
  const connection = service.connection(event, linked.id);
  assert.equal(connection.token, 'test-view-key');
  assert.equal(JSON.stringify(service.listDevices(event)).includes('test-view-key'), false);
  assert.equal(JSON.stringify(events).includes('test-view-key'), false);
  assert.equal(fs.readFileSync(registryFile, 'utf8'), registryData);
  service.renameDevice(event, linked.id, '本机显示名');
  assert.equal(linkedDevice().name, '本机显示名');
  await service.refreshLink();
  assert.equal(linkedDevice().name, '本机显示名');
  assert.equal(fs.readFileSync(registryFile, 'utf8'), registryData);
  for (const action of [() => service.terminalConnection(event, linked.id), () => service.backendTail(event, linked.id),
    () => service.loginSshConnection(event, linked.id), () => service.hubSsh(linked.id)]) {
    assert.throws(action, { code: 'link_device' });
  }
  for (const action of [() => service.removeDevice(event, linked.id), () => service.setDeviceEnabled(event, linked.id, false),
    () => service.restartBackend(event, linked.id)]) await assert.rejects(action, { code: 'link_device' });
  failure = 'local_backend_unavailable';
  await service.refreshLink();
  assert.equal(linkedDevice().id, linked.id);
  assert.deepEqual(service.listDevices(event).filter(item => item.kind !== 'link').map(item => item.id), ['local', 'link-device-one']);
  assert.equal((await fetch(`${connection.baseUrl}/healthz`)).status, 200);
  failure = null; status = { linked: false };
  await service.refreshLink();
  assert.equal(linkedDevice(), undefined);
  await assert.rejects(fetch(`${connection.baseUrl}/healthz`));
  status = { linked: true, deviceId: 'device-two' };
  await service.refreshLink();
  await waitFor(() => linkedDevice()?.state === 'ready');
  assert.notEqual(linkedDevice().id, linked.id);
  const next = service.connection(event, linkedDevice().id);
  failure = 'files_changed';
  await service.refreshLink();
  assert.deepEqual(service.listDevices(event).map(item => item.id), ['local', 'link-device-one']);
  assert.equal(fs.readFileSync(registryFile, 'utf8'), registryData);
  await assert.rejects(fetch(`${next.baseUrl}/healthz`));
  failure = null; status = { linked: true, deviceId: 'device-three' };
  await service.refreshLink();
  await waitFor(() => linkedDevice()?.state === 'ready');
  const last = service.connection(event, linkedDevice().id);
  await service.destroy();
  await assert.rejects(fetch(`${last.baseUrl}/healthz`));
  assert.ok(statusCalls >= 6);
});

for (const localState of ['not_linked', 'files_changed']) {
  for (const remoteState of ['200', '401', 'refused']) {
    test(`${localState} with remote ${remoteState} never contacts the main device`, async t => {
      let requests = 0, detailsCalls = 0;
      const server = http.createServer((_req, res) => { requests += 1; res.writeHead(Number(remoteState)).end('{}'); });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      if (remoteState === 'refused') await new Promise(resolve => server.close(resolve));
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-absent-'));
      const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, mainFrame: {} } };
      const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
      const service = new DeviceService({ registry: new DeviceRegistry({ file: path.join(root, 'devices.json') }), server: {
        connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'local-secret' }),
        deviceStatus: () => ({ state: 'ready' }), onStatus: () => () => {},
      }, mainWindow: () => window, sendEvent() {}, restartLocal: async () => {}, socketRoot: path.join(root, 'socket') });
      t.after(async () => {
        await service.destroy();
        if (server.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        fs.rmSync(root, { recursive: true, force: true });
      });
      service.setLinkService({ async request(_method, route) {
        if (route === '/api/device-link') {
          if (localState === 'files_changed') throw Object.assign(new Error(), { code: 'files_changed' });
          return { linked: false };
        }
        detailsCalls += 1;
        return { address: `http://127.0.0.1:${port}`, mainName: '公司', viewKey: 'test-view-key' };
      } });
      await service.linkRefresh;
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(requests, 0, `${localState} / ${remoteState}: upstream requests`);
      assert.equal(detailsCalls, 0, `${localState} / ${remoteState}: connection details`);
      assert.equal(service.listDevices(event).some(item => item.kind === 'link'), false);
    });
  }
}

test('leaving while the linked device is absent leaves the list unchanged', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-empty-leave-'));
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, mainFrame: {} } };
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const server = { connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'local-secret' }),
    deviceStatus: () => ({ state: 'ready' }), onStatus: () => () => {} };
  const service = new DeviceService({ registry: new DeviceRegistry({ file: path.join(root, 'devices.json') }), server,
    mainWindow: () => window, sendEvent() {}, restartLocal: async () => {}, socketRoot: path.join(root, 'socket') });
  const linkService = new DeviceLinkService({ server, onChanged: () => service.refreshLink(), fetch: async url => ({
    ok: true, json: async () => url.endsWith('/leave') ? { linked: false, needsRestart: false } : { linked: false },
  }) });
  t.after(async () => { await service.destroy(); fs.rmSync(root, { recursive: true, force: true }); });
  service.setLinkService(linkService);
  await service.linkRefresh;
  assert.deepEqual(service.listDevices(event).map(item => item.id), ['local']);
  assert.equal((await linkService.leave()).ok, true);
  await new Promise(resolve => setImmediate(resolve));
  await service.linkRefresh;
  assert.deepEqual(service.listDevices(event).map(item => item.id), ['local']);
});

for (const reason of ['revoked', 'unreachable']) {
  test(`local status failure preserves ${reason} and its retry policy until backend ready`, async t => {
    let healthCalls = 0, statusCalls = 0, localFailure = false;
    const server = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        healthCalls += 1;
        if (reason === 'unreachable') return res.writeHead(503).end();
        return res.end(JSON.stringify({ ok: true, version: '1', capabilities: [] }));
      }
      return res.writeHead(401).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-status-'));
    const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, mainFrame: {} } };
    const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
    let statusListener, status = { linked: true, deviceId: 'device-one' };
    const service = new DeviceService({ registry: new DeviceRegistry({ file: path.join(root, 'devices.json') }), server: {
      connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'local-secret' }),
      deviceStatus: () => ({ state: 'ready' }), onStatus: callback => { statusListener = callback; return () => {}; },
    }, mainWindow: () => window, sendEvent() {}, restartLocal: async () => {}, socketRoot: path.join(root, 'socket') });
    const linkService = { async request(_method, route) {
      if (route === '/api/device-link') {
        statusCalls += 1;
        if (localFailure) throw Object.assign(new Error(), { code: 'local_backend_unavailable' });
        return status;
      }
      return { address: `http://127.0.0.1:${server.address().port}`, mainName: '公司', viewKey: 'test-view-key' };
    } };
    t.after(async () => { await service.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
    const linkedDevice = () => service.listDevices(event).find(item => item.kind === 'link');
    service.setLinkService(linkService);
    await service.linkRefresh;
    await waitFor(() => linkedDevice()?.reason === reason);
    const id = linkedDevice().id;
    const port = service.link.port;
    const retryAt = linkedDevice().retryAt;
    const calls = healthCalls;
    localFailure = true;
    await service.refreshLink();
    assert.equal(linkedDevice().id, id);
    if (reason === 'revoked') await new Promise(resolve => setTimeout(resolve, 100));
    if (reason === 'revoked') assert.equal(healthCalls, calls);
    assert.equal(linkedDevice().state, 'offline');
    assert.equal(linkedDevice().reason, reason);
    await new Promise(resolve => setTimeout(resolve, 1300));
    if (reason === 'revoked') assert.equal(healthCalls, calls);
    else { assert.ok(healthCalls > calls); assert.ok(linkedDevice().retryAt > retryAt); }
    assert.equal(linkedDevice().reason, reason);
    const priorCalls = statusCalls;
    localFailure = false;
    status = { linked: false };
    statusListener({ state: 'ready' });
    await service.linkRefresh;
    assert.ok(statusCalls > priorCalls);
    assert.equal(linkedDevice(), undefined);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`));
  });
}
