const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const PhoneServe = require('../desktop/main/PhoneServe');
const assertPrivateFile = require('./assert-private-file');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeCommand(root) {
  const file = path.join(root, 'tailscale');
  fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o700 });
  fs.chmodSync(file, 0o700);
  return file;
}

function serveConfig(dns, port) {
  return {
    TCP: { 443: { HTTPS: true } },
    Web: { [`${dns}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } },
  };
}

function fakeRunner({ backend = 'Running', dns = 'macbook.tailnet.ts.net.', serve = {}, onServe, error = null } = {}) {
  const calls = [];
  let currentServe = serve;
  const execFile = (_command, args, options, callback) => {
    calls.push({ args, options });
    if (error && args[0] === 'status') {
      callback(Object.assign(new Error(error), { code: 'EIO' }));
      return;
    }
    if (args[0] === 'status') {
      callback(null, JSON.stringify({ BackendState: backend, Self: { DNSName: dns } }), '');
      return;
    }
    if (args[0] === 'serve' && args[1] === 'status') {
      callback(null, JSON.stringify(currentServe), '');
      return;
    }
    if (args[0] === 'serve' && args[1] === '--bg') {
      currentServe = onServe ? onServe(args) : currentServe;
      callback(null, '', '');
      return;
    }
    callback(new Error(`unexpected fake command: ${args.join(' ')}`));
  };
  return { calls, execFile };
}

function fixture(options = {}) {
  const root = tempDir('mousecrew-phone-serve-');
  const command = fakeCommand(root);
  const runner = fakeRunner({ ...options, onServe: options.onServe || (
    () => serveConfig('macbook.tailnet.ts.net', options.port || 2)
  ) });
  if (options.consentPort) {
    fs.writeFileSync(
      path.join(root, 'phone-serve.json'),
      `${JSON.stringify({ enabled: true, port: options.consentPort })}\n`,
      { mode: 0o600 },
    );
  }
  const service = new PhoneServe({
    userData: root,
    port: () => options.port || 2,
    commandPath: command,
    execFile: runner.execFile,
    logger: message => (options.logs || []).push(message),
    env: options.env,
  });
  return { root, runner, service, command };
}

test('PhoneServe 0640 means no consent and never starts Serve', {
  skip: process.platform === 'win32' && 'PhoneServe.readConsent uses ACLs on win32; 0640 is POSIX-only',
}, async t => {
  const h = fixture({ consentPort: 1 });
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  fs.chmodSync(h.service.consentPath(), 0o640);
  assert.equal(h.service.readConsent(), null);
  assert.equal(await h.service.syncForLaunch(), null);
  assert.deepEqual(h.runner.calls, []);
});

test('PhoneServe EIO leaves the original file unchanged and removes the temporary file', t => {
  const h = fixture({ consentPort: 1 });
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const before = fs.readFileSync(h.service.consentPath());
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('forced file flush failure'), { code: 'EIO' }); });
  assert.throws(() => h.service.writeConsent(2), { code: 'EIO' });
  assert.equal(Buffer.compare(fs.readFileSync(h.service.consentPath()), before), 0);
  assert.equal(fs.readdirSync(h.root).some(name => name.endsWith('.tmp')), false);
  assert.deepEqual(h.service.readConsent(), { enabled: true, port: 1 });
});

test('PhoneServe Users:R means no consent and never starts Serve', {
  skip: process.platform !== 'win32' && 'PhoneServe.readConsent calls the shared ACL reader only on win32',
}, async t => {
  const h = fixture({ consentPort: 1 });
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  new WindowsAclFixture().grantRead(h.service.consentPath(), 'S-1-5-32-545');
  assert.equal(h.service.readConsent(), null);
  assert.equal(await h.service.syncForLaunch(), null);
  assert.deepEqual(h.runner.calls, []);
});

test('PhoneServe Windows write flushes successfully and reloads persisted consent', {
  skip: process.platform !== 'win32' && 'PhoneServe.writeConsent uses Windows directory and file ACL checks only on win32',
}, t => {
  const root = tempDir('phone-serve-windows-write-'), userData = path.join(root, 'user-data');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const acl = new WindowsAclFixture();
  acl.grantRead(root, 'S-1-5-32-545');
  const service = new PhoneServe({ userData, port: () => 2 });
  service.writeConsent(2);
  const reopened = new PhoneServe({ userData, port: () => 2 });
  assert.deepEqual(reopened.readConsent(), { enabled: true, port: 2 });
  assert.equal(acl.read(userData).protected, true);
  assertPrivateFile(service.consentPath());
});

test('PhoneServe reports all seven states and only exposes the URL when DNS is usable', async () => {
  const notInstalled = new PhoneServe({
    userData: tempDir('mousecrew-phone-serve-missing-'),
    port: () => 2,
    commandPath: '/no-such-directory/tailscale',
  });
  assert.deepEqual(await notInstalled.status(), {
    state: 'not-installed', url: null, detail: '找不到 Tailscale 命令。',
  });

  const notRunning = fixture({ backend: 'Stopped' });
  assert.equal((await notRunning.service.status()).state, 'not-running');
  assert.equal(notRunning.runner.calls.length, 1);

  const off = fixture({ serve: {} });
  assert.deepEqual(await off.service.status(), {
    state: 'off', url: 'https://macbook.tailnet.ts.net/m/', detail: null,
  });

  const stale = fixture({ port: 2, consentPort: 1, serve: serveConfig('macbook.tailnet.ts.net', 1) });
  assert.deepEqual(await stale.service.status(), {
    state: 'stale', url: 'https://macbook.tailnet.ts.net/m/', detail: null,
  });

  const ready = fixture({ port: 2, serve: serveConfig('macbook.tailnet.ts.net', 2) });
  assert.deepEqual(await ready.service.status(), {
    state: 'ready', url: 'https://macbook.tailnet.ts.net/m/', detail: null,
  });

  const conflict = fixture({ port: 2, serve: serveConfig('macbook.tailnet.ts.net', 9) });
  assert.equal((await conflict.service.status()).state, 'conflict');
  assert.match((await conflict.service.status()).detail, /别的本机端口/);

  const extraHandler = fixture({
    port: 2,
    serve: {
      TCP: { 443: { HTTPS: true } },
      Web: {
        'macbook.tailnet.ts.net:443': {
          Handlers: {
            '/': { Proxy: 'http://127.0.0.1:2' },
            '/health': { Proxy: 'http://127.0.0.1:2' },
          },
        },
      },
    },
  });
  assert.equal((await extraHandler.service.status()).state, 'conflict');

  const extraProperty = fixture({
    port: 2,
    serve: {
      TCP: { 443: { HTTPS: true } },
      Web: {
        'macbook.tailnet.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:2', Text: 'unexpected' } },
        },
      },
    },
  });
  assert.equal((await extraProperty.service.enable()).state, 'conflict');
  assert.equal(
    extraProperty.runner.calls.filter(({ args }) => args[0] === 'serve' && args[1] === '--bg').length,
    0,
  );

  const nonHttps = fixture({
    port: 2,
    serve: {
      TCP: { 443: { HTTPS: false } },
      Web: serveConfig('macbook.tailnet.ts.net', 2).Web,
    },
  });
  assert.equal((await nonHttps.service.status()).state, 'conflict');

  const errorLogs = [];
  const errored = fixture({ error: 'status failed', logs: errorLogs });
  const errorStatus = await errored.service.status();
  assert.deepEqual(errorStatus, { state: 'error', url: null, detail: '读取 Tailscale 状态失败。' });
  assert.deepEqual(errorLogs, ['phone-serve failed: 读取 Tailscale 状态失败']);
});

test('PhoneServe runs Tailscale with TERM=dumb when the App has no TERM, since Tailscale.app treats a call without TERM as a GUI launch', async () => {
  const dock = fixture({ env: { PATH: '/usr/bin:/bin' } });
  await dock.service.tailnetStatus();
  assert.equal(dock.runner.calls[0].options.env.TERM, 'dumb');
  assert.equal(dock.runner.calls[0].options.env.PATH, '/usr/bin:/bin');

  const terminal = fixture({ env: { PATH: '/usr/bin:/bin', TERM: 'xterm-256color' } });
  await terminal.service.tailnetStatus();
  assert.equal(terminal.runner.calls[0].options.env.TERM, 'xterm-256color');
});

test('PhoneServe enable persists consent, uses the exact Serve command, and never changes conflicts', async () => {
  const off = fixture({ port: 2, serve: {} });
  const enabled = await off.service.enable();
  assert.equal(enabled.state, 'ready');
  assert.deepEqual(off.runner.calls.map(call => call.args), [
    ['status', '--json'], ['serve', 'status', '--json'],
    ['serve', '--bg', '--https=443', 'http://127.0.0.1:2'],
    ['status', '--json'], ['serve', 'status', '--json'],
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(off.root, 'phone-serve.json'))), {
    enabled: true, port: 2,
  });

  const stale = fixture({ port: 2, consentPort: 1, serve: serveConfig('macbook.tailnet.ts.net', 1) });
  assert.equal((await stale.service.enable()).state, 'ready');
  assert.equal(stale.runner.calls.filter(({ args }) => args[0] === 'serve' && args[1] === '--bg').length, 1);

  const logs = [];
  const conflict = fixture({ port: 2, serve: serveConfig('macbook.tailnet.ts.net', 9), logs });
  assert.equal((await conflict.service.enable()).state, 'conflict');
  assert.equal(conflict.runner.calls.filter(({ args }) => args[0] === 'serve' && args[1] === '--bg').length, 0);
  assert.equal(fs.existsSync(path.join(conflict.root, 'phone-serve.json')), false);
  assert.equal(logs.length, 0, 'explicit enable does not log an untouched conflict twice');
});

test('PhoneServe records consent for an already-ready Serve without changing it', async () => {
  const ready = fixture({ port: 2, serve: serveConfig('macbook.tailnet.ts.net', 2) });
  assert.equal((await ready.service.enable()).state, 'ready');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ready.root, 'phone-serve.json'))), {
    enabled: true,
    port: 2,
  });
  assert.equal(
    ready.runner.calls.filter(({ args }) => args[0] === 'serve' && args[1] === '--bg').length,
    0,
  );
});

test('PhoneServe keeps the old consent through a failed Serve command and can retry', async () => {
  const stale = fixture({ port: 2, consentPort: 1, serve: serveConfig('macbook.tailnet.ts.net', 1) });
  const originalRunner = stale.runner.execFile;
  let failServe = true;
  stale.service.execFile = (_command, args, options, callback) => {
    if (failServe && args[0] === 'serve' && args[1] === '--bg') {
      assert.equal(options.timeout, PhoneServe.COMMAND_TIMEOUT_MS);
      callback(Object.assign(new Error('serve failed'), { code: 'EIO' }), '', 'sensitive output');
      return;
    }
    originalRunner(_command, args, options, callback);
  };

  assert.deepEqual(await stale.service.enable(), {
    state: 'error', url: null, detail: '开启 Tailscale Serve 失败。',
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stale.root, 'phone-serve.json'))), {
    enabled: true,
    port: 1,
  });
  assert.equal((await stale.service.status()).state, 'stale');

  failServe = false;
  assert.equal((await stale.service.enable()).state, 'ready');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stale.root, 'phone-serve.json'))), {
    enabled: true,
    port: 2,
  });
});

test('PhoneServe returns the real non-ready readback state after a successful command without persisting', async () => {
  const cases = [
    { name: 'off', options: { serve: {}, onServe: () => ({}) }, consentPort: null, expectedState: 'off' },
    {
      name: 'stale',
      options: { consentPort: 1, serve: serveConfig('macbook.tailnet.ts.net', 1), onServe: () => serveConfig('macbook.tailnet.ts.net', 1) },
      consentPort: 1, expectedState: 'stale',
    },
    {
      name: 'conflict',
      options: { consentPort: 1, serve: serveConfig('macbook.tailnet.ts.net', 1), onServe: () => serveConfig('macbook.tailnet.ts.net', 9) },
      consentPort: 1, expectedState: 'conflict',
    },
  ];
  for (const entry of cases) {
    const fixtureState = fixture(entry.options);
    assert.equal((await fixtureState.service.enable()).state, entry.expectedState, entry.name);
    assert.equal(
      fixtureState.runner.calls.filter(({ args }) => args[0] === 'serve' && args[1] === '--bg').length,
      1,
      entry.name,
    );
    const consentPath = path.join(fixtureState.root, 'phone-serve.json');
    if (entry.consentPort === null) {
      assert.equal(fs.existsSync(consentPath), false, entry.name);
    } else {
      assert.deepEqual(JSON.parse(fs.readFileSync(consentPath)), { enabled: true, port: entry.consentPort }, entry.name);
    }
    assert.equal((await fixtureState.service.status()).state, entry.expectedState, entry.name);
  }
});

test('PhoneServe only auto-syncs after consent, handles stale launch state, and reports timeout', async () => {
  const noConsent = fixture({ serve: {} });
  assert.equal(await noConsent.service.syncForLaunch(), null);
  assert.equal(noConsent.runner.calls.length, 0);

  const logs = [];
  const stale = fixture({ port: 2, consentPort: 1, serve: serveConfig('macbook.tailnet.ts.net', 1), logs });
  assert.equal((await stale.service.syncForLaunch()).state, 'ready');
  assert.equal(stale.runner.calls.filter(({ args }) => args[0] === 'serve' && args[1] === '--bg').length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stale.root, 'phone-serve.json'))), {
    enabled: true,
    port: 2,
  });
  assert.deepEqual(logs, ['phone-serve changed: 443 → 本轮后台端口 2']);

  const timeoutLogs = [];
  const timeout = fixture({ serve: {}, logs: timeoutLogs });
  const originalRunner = timeout.runner.execFile;
  timeout.service.execFile = (_command, args, options, callback) => {
    if (args[0] === 'serve' && args[1] === '--bg') {
      assert.equal(options.timeout, PhoneServe.COMMAND_TIMEOUT_MS);
      const error = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      callback(error, '', 'sensitive command output');
      return;
    }
    originalRunner(_command, args, options, callback);
  };
  const timedOut = await timeout.service.enable();
  assert.deepEqual(timedOut, { state: 'error', url: null, detail: '开启 Tailscale Serve 失败。' });
  assert.deepEqual(timeoutLogs, ['phone-serve failed: Serve 命令超时或失败']);
  assert.equal(fs.existsSync(path.join(timeout.root, 'phone-serve.json')), false);
  assert.equal((await timeout.service.status()).state, 'off');
});

test('PhoneServe shares one pure tailnet status parser with remote callers', () => {
  const raw = JSON.stringify({
    BackendState: 'Running', Self: { DNSName: '  Macbook.Tailnet.TS.NET. ' },
    MagicDNSSuffix: 'tailnet.ts.net', CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: ['macbook.tailnet.ts.net'],
  });
  const status = PhoneServe.parseTailnetStatus(raw);
  assert.equal(status.running, true);
  assert.equal(status.dnsName, 'macbook.tailnet.ts.net');
  assert.equal(status.tailnet, 'tailnet.ts.net');
  assert.equal(status.magicDnsEnabled, true);
  assert.deepEqual(status.certDomains, ['macbook.tailnet.ts.net']);
  assert.equal(PhoneServe.parseTailnetStatus('{"CurrentTailnet":{}}').magicDnsEnabled, false);
  assert.equal(PhoneServe.parseTailnetStatus('{"CurrentTailnet":{"MagicDNSEnabled":false}}').magicDnsEnabled, false);
  assert.equal(PhoneServe.parseTailnetStatus('{"BackendState":"NeedsLogin"}').running, false);
  assert.throws(() => PhoneServe.parseTailnetStatus('not JSON'), SyntaxError);
  assert.equal(PhoneServe.parseTailnetStatus('[]'), null);
});

test('PhoneServe tailnet read only runs bounded status and never writes consent or Serve', async t => {
  const state = fixture();
  t.after(() => fs.rmSync(state.root, { recursive: true, force: true }));
  const calls = [];
  state.service.execFile = (command, args, options, callback) => {
    calls.push({ command, args, options });
    callback(null, JSON.stringify({
      BackendState: 'Running', Self: { DNSName: 'macbook.tailnet.ts.net.' },
      MagicDNSSuffix: 'tailnet.ts.net', CurrentTailnet: { MagicDNSEnabled: true },
    }), '');
  };
  const status = await state.service.tailnetStatus();
  assert.equal(status.running, true);
  assert.equal(status.tailnet, 'tailnet.ts.net');
  assert.equal(status.magicDnsEnabled, true);
  assert.deepEqual(calls.map(call => [call.command, call.args, call.options.timeout]), [
    [state.command, ['status', '--json'], PhoneServe.COMMAND_TIMEOUT_MS],
  ]);
  assert.equal(fs.existsSync(path.join(state.root, 'phone-serve.json')), false);
});

test('preload exposes the flat phone Serve IPC names', async () => {
  const calls = [];
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'desktop/preload/index.js'), 'utf8'), {
    process: { argv: [] },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: { invoke: (...args) => { calls.push(args); return Promise.resolve({ state: 'off' }); } },
    }),
  });
  assert.deepEqual(await api.getPhoneServeStatus(), { state: 'off' });
  assert.deepEqual(await api.enablePhoneServe(), { state: 'off' });
  assert.deepEqual(calls, [['phone-serve:status'], ['phone-serve:enable']]);
});

test('main process binds phone Serve handlers and syncs after backend ready', async () => {
  const handlers = new Map();
  let ready;
  let serverInstance;
  let phoneServeInstance;
  class Inert {}
  class Server {
    constructor() { serverInstance = this; this.port = 43210; this.statusListeners = []; }
    onStatus(listener) { this.statusListeners.push(listener); }
    async prepare() {}
    launch() {}
  }
  class PhoneServeStub {
    constructor(options) { phoneServeInstance = this; this.options = options; this.syncs = 0; }
    status() { return Promise.resolve({ state: 'off', url: 'https://host/m/', detail: null }); }
    enable() { return Promise.resolve({ state: 'ready', url: 'https://host/m/', detail: null }); }
    syncForLaunch() { this.syncs += 1; return Promise.resolve(); }
  }
  const electron = {
    app: {
      setName() {}, setPath() {}, setAboutPanelOptions() {},
      requestSingleInstanceLock: () => true,
      whenReady: () => ({ then: callback => { ready = callback; } }),
      getPath: name => (name === 'userData' ? '/tmp/mousecrew-main-user-data' : '/tmp/mousecrew-home'),
      getVersion: () => '0.2.0',
      on() {},
    },
    dialog: {},
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    Menu: { setApplicationMenu() {} },
    shell: {},
    WebContentsView: class {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'desktop/main/index.js'), 'utf8'), {
    console,
    process: { env: {} },
    require: name => {
      if (name === 'electron') return electron;
      if (name === 'node:path') return path;
      if (name === 'node:fs') return { mkdirSync() {} };
      if (name === './AppIdentity') return require('../desktop/main/AppIdentity');
      if (name === './appInstallVersion') return require('../desktop/main/appInstallVersion');
      if (name === './AppLoginItem') return class { sync() {} read() {} set() {} };
      if (name === './registerAppSettingsHandlers') return require('../desktop/main/registerAppSettingsHandlers');
      if (name === './ServerProcess') return Server;
      if (name === './PhoneServe') return PhoneServeStub;
      if (name === './DeviceService') return class { setLinkService() {} setMemberKeyStore() {} hubDevices() { return []; } };
      if (name === './DeviceLinkService') return class { setMemberOffer() {} };
      if (name === './registerDeviceHandlers') return require('../desktop/main/registerDeviceHandlers');
      if (name === './registerProfileHandlers') return require('../desktop/main/registerProfileHandlers');
      if (name === './registerCallHandlers') return require('../desktop/main/registerCallHandlers');
      if (name === './openMicrophoneSettings') return require('../desktop/main/openMicrophoneSettings');
      if (name === './registerLoginLinkHandlers') return require('../desktop/main/registerLoginLinkHandlers');
      if (name === './CallWindow') return class { devicesChanged() {} hangUp() {} };
      if (name === './MemberOfferService') return class { launch() {} };
      if (name === './RemotePhoneDoor') return class { changed() {} };
      if (name === './buildMenu') return () => [];
      if (name === './prepareUserDataDirectory') return () => {};
      if (name === '../../kit/import/buildCompressPrompt') return () => {};
      if (name === './browserIpc') return () => {};
      return Inert;
    },
  });
  await ready();
  assert.deepEqual(await handlers.get('phone-serve:status')(), {
    state: 'off', url: 'https://host/m/', detail: null,
  });
  assert.deepEqual(await handlers.get('phone-serve:enable')(), {
    state: 'ready', url: 'https://host/m/', detail: null,
  });
  assert.equal(phoneServeInstance.options.port(), 43210);
  for (const listener of serverInstance.statusListeners) listener({ state: 'ready' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(phoneServeInstance.syncs, 1);
});
