const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { build } = require('../src/server');

async function backend(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-direct-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-direct-work-'));
  const token = `desktop-${name}-fixture`;
  const tokenFile = path.join(root, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  fs.writeFileSync(path.join(workDir, 'sample.html'), `<!doctype html><title>${name}</title><p>${name} preview</p>`);
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(root, 'store.db'),
    archivePath: path.join(root, 'archive.jsonl'), projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'), tokenFile,
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false },
    contextWatch: { enabled: false }, remoteBridge: { enabled: false },
    workspaces: [{ id: 'desk', displayName: name, workDir }],
  }, agents: [{ id: name, displayName: name, workspace: 'desk', workDir, transport: 'local', runner: 'claude' }] }, {});
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    ctx.login.destroy();
    ctx.projectDocuments.detach();
    ctx.meetings.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.threadWatcher.stop();
    ctx.lifetick.stop();
    ctx.watchdogFollowup.stop();
    ctx.browserMcp?.destroy();
    ctx.browserClient?.destroy();
    ctx.manager.destroyAll();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    ctx.logbook.close();
    await ctx.store.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const origin = `https://${name}.fixture.ts.net:${server.address().port}`;
  const desktop = async (method, route, body) => {
    const response = await fetch(base + route, { method, headers: {
      Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.ok(response.ok, `${name} desktop ${method} ${route}: ${response.status}`);
    return response.json();
  };
  return { base, origin, desktop };
}

function browser(origin) {
  const entries = new Map();
  const document = new EventTarget();
  document.cookie = '';
  document.visibilityState = 'visible';
  return {
    location: { origin, hash: '', pathname: '/m/', search: '' },
    navigator: { standalone: true }, matchMedia: () => ({ matches: true }), document,
    history: { state: null, replaceState() {} },
    localStorage: {
      get length() { return entries.size; },
      key: index => [...entries.keys()][index] ?? null,
      getItem: key => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
      removeItem: key => entries.delete(key),
    },
  };
}

async function ready(source, id) {
  if (source.devices().find(device => device.id === id)?.capabilities.length) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error(`health did not finish: ${id}`)); }, 3000);
    const stop = source.subscribe(() => {
      if (!source.devices().find(device => device.id === id)?.capabilities.length) return;
      clearTimeout(timer); stop(); resolve();
    });
  });
}

test('a home offer pairs a second production backend and its readable 401 removes only that device', async t => {
  const { createWebDeviceSource, phoneStorageKey } = await import('../desktop/renderer/mobile/webDeviceSource.js');
  const { phoneDeviceKey } = await import('../desktop/renderer/mobile/phoneDevices.js');
  const { createDeviceClient } = await import('../desktop/renderer/src/deviceClient.js');
  const home = await backend(t, 'home');
  const remote = await backend(t, 'remote');
  const page = browser(home.origin);
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: page.location, configurable: true });
  t.after(() => {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else delete globalThis.location;
  });
  const requests = [];
  const fetcher = async (address, options = {}) => {
    const url = new URL(address);
    const target = [home, remote].find(device => device.origin === url.origin);
    assert.ok(target, 'the phone must not contact another address');
    const headers = new Headers(options.headers);
    headers.set('Origin', home.origin);
    const response = await fetch(target.base + url.pathname + url.search, { ...options, headers });
    requests.push({ origin: url.origin, route: url.pathname, status: response.status,
      authorization: headers.get('Authorization'), allowedOrigin: response.headers.get('access-control-allow-origin') });
    if (target === remote) {
      assert.equal(response.headers.get('access-control-allow-origin'), home.origin,
        `the browser must be able to read remote ${url.pathname} status ${response.status}`);
    }
    return response;
  };
  const source = createWebDeviceSource(page, fetcher);
  t.after(() => source.dispose());
  await source.start();
  const homeCode = await home.desktop('POST', '/api/phone/codes');
  await source.pair(homeCode.code);
  await ready(source, 'home');
  assert.equal(source.session().phase, 'connected');
  const homeToken = source.connection('home').token;
  const { phones: homePhones } = await home.desktop('GET', '/api/phone/phones');
  const otherCode = await remote.desktop('POST', '/api/phone/codes', {
    origin: home.origin, name: 'another fixture phone', homePhoneId: 'other-home-phone',
  });
  const otherResponse = await fetcher(`${remote.origin}/api/phone/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: otherCode.code }),
  });
  assert.equal(otherResponse.status, 200);
  const otherPhone = await otherResponse.json();
  const remoteCode = await remote.desktop('POST', '/api/phone/codes', {
    origin: home.origin, name: 'fixture phone', homePhoneId: homePhones[0].id,
  });
  const card = await home.desktop('POST', '/api/phone/offers', {
    phoneId: homePhones[0].id, deviceName: 'Remote fixture', url: remote.origin,
    code: remoteCode.code, expiresAt: remoteCode.expiresAt, residenceDevice: 'remote-fixture',
  });
  await source.checkOffers();
  assert.equal(source.offers()[0].id, card.id);
  await source.connectOffer(card.id);
  await ready(source, remote.origin);
  assert.equal(source.offers().length, 0);
  const remoteToken = source.connection(remote.origin).token;
  assert.notEqual(remoteToken, homeToken);
  const homeClient = createDeviceClient(source, 'home', fetcher);
  const remoteClient = createDeviceClient(source, remote.origin, fetcher);
  t.after(() => { homeClient.dispose(); remoteClient.dispose(); });
  assert.deepEqual(Object.keys(await remoteClient.api('/api/agents/status')), ['remote']);
  assert.deepEqual(Object.keys(await homeClient.api('/api/agents/status')), ['home']);
  const preview = await remoteClient.fileService.preview('workspace:desk', 'sample.html');
  assert.equal(new URL(preview.url).origin, remote.origin);
  const opened = await fetcher(preview.url);
  assert.equal(opened.status, 200);
  assert.match(await opened.text(), /remote preview/);
  assert.ok(requests.filter(row => row.origin === remote.origin && row.authorization)
    .every(row => row.authorization === `Bearer ${remoteToken}`), 'home key never goes to the remote');
  assert.ok(requests.filter(row => row.origin === home.origin && row.authorization)
    .every(row => row.authorization === `Bearer ${homeToken}`), 'remote key never goes home');
  const { phones } = await remote.desktop('GET', '/api/phone/phones');
  assert.equal(phones.length, 2);
  const targetPhone = phones.find(phone => phone.homePhoneId === homePhones[0].id);
  assert.ok(targetPhone);
  await remote.desktop('DELETE', `/api/phone/phones/${targetPhone.id}`);
  const remaining = await remote.desktop('GET', '/api/phone/phones');
  assert.deepEqual(remaining.phones.map(phone => phone.id), [otherPhone.phone.id]);
  await assert.rejects(remoteClient.api('/api/agents/status'));
  assert.equal(requests.at(-1).status, 401);
  assert.equal(requests.at(-1).allowedOrigin, home.origin, 'revocation must not hide the 401 from the phone');
  assert.deepEqual(source.devices().map(device => device.id), ['home']);
  assert.equal(page.localStorage.getItem(phoneDeviceKey(remote.origin)), null);
  assert.equal(page.localStorage.getItem(phoneStorageKey), homeToken);
  assert.equal(source.session().phase, 'connected');
  assert.deepEqual(Object.keys(await homeClient.api('/api/agents/status')), ['home']);
});
