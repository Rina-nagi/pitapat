const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const DeviceService = require('../desktop/main/DeviceService');
const DeviceLoginLink = require('../desktop/main/DeviceLoginLink');

const INSTALL_URL = 'https://docs.anthropic.com/en/docs/claude-code/setup';

function coded(error, expected) {
  assert.equal(error.code, expected);
  return true;
}

function fixture(overrides = {}) {
  const event = { sender: {}, senderFrame: {} };
  const opened = [];
  const fetches = [];
  const connections = [];
  const devices = overrides.devices || {
    listDevices(received) {
      if (received !== event) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
      return [
        { id: 'local', state: 'ready' },
        { id: 'A', state: 'ready' },
        { id: 'B', state: 'ready' },
        { id: 'offline', state: 'backend_down' },
      ];
    },
    connection(received, deviceId) {
      if (received !== event) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
      connections.push(deviceId);
      if (deviceId === 'offline') {
        throw Object.assign(new Error('offline'), { code: 'device_offline' });
      }
      return { baseUrl: `http://${deviceId}.test`, token: `token-${deviceId}` };
    },
  };
  const fetchImpl = overrides.fetchImpl || (async (url, options) => {
    fetches.push({ url, options });
    const deviceId = options.headers.Authorization.slice('Bearer token-'.length);
    const linkedDevice = deviceId === 'local' ? 'A' : deviceId;
    return {
      ok: true,
      status: 200,
      json: async () => ({ active: null, last: null, links: [`https://login.test/${linkedDevice}`] }),
    };
  });
  const shell = {
    openExternal: async url => { opened.push(url); },
  };
  const service = new DeviceLoginLink({
    devices, shell, fetchImpl, timeoutMs: overrides.timeoutMs || 20,
  });
  return { service, event, opened, fetches, connections };
}

test('device login link rejects callers, devices and URLs before opening or fetching', async () => {
  const state = fixture();
  await assert.rejects(
    state.service.open({}, 'A', 'https://login.test/A'),
    error => coded(error, 'forbidden'),
  );
  for (const deviceId of [undefined, '', 'missing']) {
    await assert.rejects(
      state.service.open(state.event, deviceId, 'https://login.test/A'),
      error => coded(error, 'unknown_device'),
    );
  }
  for (const url of ['not a URL', 'javascript:alert(1)', 'https://user:secret@login.test/A']) {
    await assert.rejects(
      state.service.open(state.event, 'A', url),
      error => coded(error, 'invalid_login_link'),
    );
  }
  assert.deepEqual(state.fetches, []);
  assert.deepEqual(state.opened, []);
});

test('the fixed install page opens for an existing device without asking its backend', async () => {
  const state = fixture();
  await state.service.open(state.event, 'offline', INSTALL_URL);
  assert.deepEqual(state.fetches, []);
  assert.deepEqual(state.connections, []);
  assert.deepEqual(state.opened, [INSTALL_URL]);
});

test('offline, timeout, unsupported and malformed backends never open a link', async () => {
  const state = fixture();
  await assert.rejects(
    state.service.open(state.event, 'offline', 'https://login.test/offline'),
    error => coded(error, 'device_offline'),
  );

  const timeout = fixture({
    timeoutMs: 5,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      if (!signal) return;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  let watchdog;
  try {
    await assert.rejects(Promise.race([
      timeout.service.open(timeout.event, 'A', 'https://login.test/A'),
      new Promise((_resolve, reject) => {
        watchdog = setTimeout(() => reject(new Error('DeviceLoginLink did not abort fetch')), 100);
      }),
    ]), error => coded(error, 'device_offline'));
  } finally {
    clearTimeout(watchdog);
  }

  for (const response of [
    { ok: false, status: 404, json: async () => ({}) },
    { ok: false, status: 500, json: async () => ({}) },
    { ok: true, status: 200, json: async () => ({ links: [] }) },
    { ok: true, status: 200, json: async () => { throw new Error('bad json'); } },
  ]) {
    const failed = fixture({ fetchImpl: async () => response });
    const expected = response.status === 404 ? 'login_unsupported' : 'device_offline';
    await assert.rejects(
      failed.service.open(failed.event, 'A', 'https://login.test/A'),
      error => coded(error, expected),
    );
    assert.deepEqual(failed.opened, []);
  }
  assert.deepEqual(state.opened, []);
  assert.deepEqual(timeout.opened, []);
});

test('only an exact link from the selected device opens once', async () => {
  const state = fixture();
  await assert.rejects(
    state.service.open(state.event, 'B', 'https://login.test/A'),
    error => coded(error, 'unknown_login_link'),
  );
  await assert.rejects(
    state.service.open(state.event, 'A', 'https://login.test/A?extra=1'),
    error => coded(error, 'unknown_login_link'),
  );
  await state.service.open(state.event, 'A', 'https://login.test/A');
  assert.deepEqual(state.opened, ['https://login.test/A']);
  assert.equal(state.fetches.at(-1).url, 'http://A.test/api/login/state');
  assert.equal(state.fetches.at(-1).options.headers.Authorization, 'Bearer token-A');
  assert.deepEqual(state.connections, ['B', 'A', 'A', 'A']);
});

test('a changed connection or closing App after verification prevents opening', async () => {
  for (const ending of ['changed', 'forbidden']) {
    let calls = 0;
    const devices = {
      listDevices: () => [{ id: 'A', state: 'ready' }],
      connection() {
        calls += 1;
        if (calls === 1) return { baseUrl: 'http://A.test', token: 'first' };
        if (ending === 'forbidden') {
          throw Object.assign(new Error('closing'), { code: 'forbidden' });
        }
        return { baseUrl: 'http://A.test', token: 'second' };
      },
    };
    const state = fixture({
      devices,
      fetchImpl: async () => ({
        ok: true, status: 200,
        json: async () => ({ active: null, last: null, links: ['https://login.test/A'] }),
      }),
    });
    await assert.rejects(
      state.service.open(state.event, 'A', 'https://login.test/A'),
      error => coded(error, ending === 'forbidden' ? 'forbidden' : 'device_offline'),
    );
    assert.deepEqual(state.opened, []);
  }
});

test('local backend becoming unavailable during verification prevents opening', async t => {
  const serverPath = path.join(__dirname, '..', 'desktop', 'main', 'ServerProcess.js');
  const localRequire = createRequire(serverPath);
  const context = {
    module: { exports: {} },
    __dirname: path.dirname(serverPath),
    process,
    require: name => {
      if (name === 'electron') return {};
      if (name === './BackendWatchdog') return class { start() {} stop() {} };
      if (name === './createMainWindow') return () => {};
      return localRequire(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(serverPath, 'utf8'), context);
  const server = Object.create(context.module.exports.prototype);
  Object.assign(server, {
    port: 12345,
    token: 'fake-token',
    status: { state: 'ready' },
    statusListeners: new Set(),
    capabilities: ['login'],
    version: 'test',
  });

  const contents = { isDestroyed: () => false, mainFrame: {} };
  const window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const socketRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mou175-device-login-'));
  const devices = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(socketRoot, 'devices.json') }),
    server,
    mainWindow: () => window,
    sendEvent() {},
    restartLocal() {},
    socketRoot,
  });
  t.after(async () => {
    await devices.destroy();
    fs.rmSync(socketRoot, { recursive: true, force: true });
  });

  const opened = [];
  let release;
  const service = new DeviceLoginLink({
    devices,
    shell: { openExternal: async url => { opened.push(url); } },
    fetchImpl: () => new Promise(resolve => { release = resolve; }),
  });
  for (const [serverState, deviceState] of [
    ['error', 'backend_down'],
    ['restarting', 'connecting'],
  ]) {
    server.broadcast('ready');
    const opening = service.open(event, 'local', 'https://example.com/login');
    server.broadcast(serverState);
    assert.equal(devices.listDevices(event)[0].state, deviceState);
    release({
      ok: true,
      status: 200,
      json: async () => ({
        active: null,
        last: null,
        links: ['https://example.com/login'],
      }),
    });
    await assert.rejects(opening, error => coded(error, 'device_offline'));
  }
  assert.deepEqual(opened, []);
});

test('preload returns the cloneable coded reply from openDeviceLoginLink unchanged', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'preload', 'index.js'), 'utf8');
  const calls = [];
  let api;
  let failure = false;
  vm.runInNewContext(source, {
    Error,
    TypeError,
    process: { argv: [] },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: {
        invoke: async (...args) => {
          calls.push(args);
          return failure
            ? { ok: false, error: { code: 'unknown_login_link', message: '链接不属于这台设备' } }
            : { ok: true, value: 'opened' };
        },
        on() {},
        removeListener() {},
      },
    }),
  });

  const success = await api.openDeviceLoginLink('A', 'https://login.test/A');
  assert.deepEqual(structuredClone(success), { ok: true, value: 'opened' });
  failure = true;
  const rejected = await api.openDeviceLoginLink('B', 'https://login.test/A');
  assert.deepEqual(structuredClone(rejected), {
    ok: false,
    error: { code: 'unknown_login_link', message: '链接不属于这台设备' },
  });
  assert.deepEqual(calls, [
    ['login:open-device-link', 'A', 'https://login.test/A'],
    ['login:open-device-link', 'B', 'https://login.test/A'],
  ]);
});

function mcpFixture(reply) {
  return fixture({
    fetchImpl: async (url, options) => {
      if (!url.startsWith('http://local.test/api/mcp/external/')) throw new Error(`unexpected ${url}`);
      if (options.headers.Authorization !== 'Bearer token-local') throw new Error('wrong token');
      return typeof reply === 'function' ? reply(url) : reply;
    },
  });
}

const AUTH_URL = 'https://auth.notion.test/authorize?state=1';
const listed = { ok: true, status: 200, json: async () => ({ links: [AUTH_URL] }) };

test('MCP authorization opens only the exact link this computer is waiting on', async () => {
  const seen = [];
  const state = mcpFixture(url => { seen.push(url); return listed; });
  await state.service.openMcpAuthorization(state.event, 'id/1', AUTH_URL);
  assert.deepEqual(seen, ['http://local.test/api/mcp/external/id%2F1/authorization']);
  assert.deepEqual(state.opened, [AUTH_URL]);
  assert.deepEqual(state.connections, ['local', 'local']);

  const other = mcpFixture(listed);
  await assert.rejects(
    other.service.openMcpAuthorization(other.event, 'id', `${AUTH_URL}&x=1`),
    error => coded(error, 'unknown_authorization_link'),
  );
  assert.deepEqual(other.opened, []);
});

test('MCP authorization never opens a link that fails the URL check', async () => {
  const state = mcpFixture(listed);
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@auth.notion.test/']) {
    await assert.rejects(
      state.service.openMcpAuthorization(state.event, 'id', url),
      error => coded(error, 'invalid_login_link'),
    );
  }
  assert.deepEqual(state.fetches, []);
  assert.deepEqual(state.opened, []);
});

test('MCP authorization never opens when its links cannot be read', async () => {
  for (const response of [
    { ok: false, status: 400, json: async () => ({ error: 'external_mcp_authorization_failed' }) },
    { ok: false, status: 404, json: async () => ({}) },
    { ok: true, status: 200, json: async () => ({}) },
    { ok: true, status: 200, json: async () => { throw new Error('bad json'); } },
  ]) {
    const state = mcpFixture(response);
    await assert.rejects(state.service.openMcpAuthorization(state.event, 'id', AUTH_URL));
    assert.deepEqual(state.opened, []);
  }
  const offline = mcpFixture(async () => { throw new Error('ECONNREFUSED'); });
  await assert.rejects(
    offline.service.openMcpAuthorization(offline.event, 'id', AUTH_URL),
    error => coded(error, 'device_offline'),
  );
  assert.deepEqual(offline.opened, []);
});
