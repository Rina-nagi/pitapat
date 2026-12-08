const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const util = require('node:util');
const Module = require('node:module');
const { fork } = require('node:child_process');
const { EventEmitter } = require('node:events');

const ROOT = path.join(__dirname, '..');
const ENTRY = path.join(ROOT, 'desktop/main/index.js');

async function waitFor(check) {
  for (let i = 0; i < 400; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('main process did not become ready');
}

test('real main process keeps the linked viewing key out of its logs', async t => {
  const repositoryBefore = fs.readdirSync(ROOT).sort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-main-log-'));
  const userData = path.join(root, 'mousecrew-desktop');
  require('../desktop/main/prepareUserDataDirectory')(userData);
  const viewKey = 'v'.repeat(43), deviceKey = 'd'.repeat(43);
  const upstream = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, version: '1', capabilities: [] }));
    if (req.url.startsWith('/api/group/events') || req.url.startsWith('/api/dm/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.write(': connected\n\n');
    }
    res.setHeader('content-type', 'application/json');
    return res.end(req.url.startsWith('/api/group/history') ? '{"messages":[]}' : '{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const key = JSON.stringify({ token: deviceKey }) + '\n';
  const config = JSON.stringify({ kind: 'mousecrew', privateUrl: origin, publicUrl: origin,
    tokenFile: 'hub-device-key.json', group: { room: 'group-dev', name: '主设备群', members: [] } }) + '\n';
  const hash = text => crypto.createHash('sha256').update(text).digest('hex');
  const record = JSON.stringify({ version: 1, address: origin, name: 'member', mainName: '主设备',
    deviceId: 'device-log-test', viewKey, keyFingerprint: hash(key), configFingerprint: hash(config), createdAt: new Date().toISOString() }) + '\n';
  for (const [name, value] of [['hub-device-key.json', key], ['home-bridge.json', config], ['device-link.json', record]]) {
    const file = path.join(userData, name);
    fs.writeFileSync(file, value, { mode: 0o600 });
    if (process.platform === 'win32') require('../kit/core/private-file/getWindowsPrivateFiles')().protectFile(file);
  }
  let ready, window, child, quitCalled = false, quitDone;
  const quit = new Promise(resolve => { quitDone = resolve; });
  const childErrors = [], childOutput = [];
  const handlers = new Map(), events = new Map(), paths = { appData: root, userData, home: root };
  class Window extends EventEmitter {
    constructor() {
      super(); window = this;
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { mainFrame: {}, id: 1, isDestroyed: () => false, isCrashed: () => false,
        setWindowOpenHandler() {}, send() {}, session: { async clearCache() {}, webRequest: { onHeadersReceived() {} } } });
      this.contentView = { addChildView() {}, removeChildView() {} };
    }
    isDestroyed() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 745 }; }
    getContentBounds() { return this.getBounds(); }
    getPosition() { return [0, 0]; }
    getContentSize() { return [1280, 745]; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    isMinimized() { return false; }
    show() {}
    loadFile() { queueMicrotask(() => this.webContents.emit('did-finish-load')); return Promise.resolve(); }
  }
  const app = {
    isPackaged: false, dock: { setIcon() {} }, setName() {}, setAboutPanelOptions() {}, getVersion: () => '0.2.0',
    getPath: name => paths[name], setPath: (name, value) => { paths[name] = value; },
    requestSingleInstanceLock: () => true, whenReady: () => ({ then: fn => { ready = fn; } }),
    on: (name, fn) => { const list = events.get(name) || []; list.push(fn); events.set(name, list); },
    removeListener() {}, quit: () => quitDone(),
  };
  class View {
    constructor() {
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { setWindowOpenHandler() {}, isDestroyed: () => false, close() {},
        getURL: () => '', getTitle: () => '', debugger: { isAttached: () => false } });
    }
    setBounds() {}
    setVisible() {}
  }
  const electron = { app, BrowserWindow: Window, dialog: { showOpenDialog() {} }, shell: { openExternal() {} }, WebContentsView: View, screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 745 } }) },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    Menu: { buildFromTemplate: items => items, setApplicationMenu() {} },
    utilityProcess: { fork: (file, args, options) => {
      assert.equal(options.env.MOUSECREW_CONFIG, path.join(userData, 'config.json'));
      assert.equal(options.env.MOUSECREW_AGENTS, path.join(userData, 'agents.json'));
      const config = JSON.parse(fs.readFileSync(options.env.MOUSECREW_CONFIG, 'utf8'));
      assert.equal(config.dbPath, path.join(userData, 'mousecrew.db'));
      assert.equal(config.tokenFile, path.join(userData, 'auth.json'));
      const env = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root,
        MOUSECREW_CONFIG: options.env.MOUSECREW_CONFIG, MOUSECREW_AGENTS: options.env.MOUSECREW_AGENTS };
      for (const name of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'LANG']) {
        if (process.env[name]) env[name] = process.env[name];
      }
      child = fork(file, args, { cwd: root, env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      child.postMessage = message => child.send(message);
      child.stderr.on('data', chunk => childErrors.push(String(chunk)));
      child.stdout.on('data', chunk => childOutput.push(String(chunk)));
      return child;
    } } };
  const originalLoad = Module._load;
  const logs = [], stdout = [], stderr = [], methods = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = Object.fromEntries(methods.map(name => [name, console[name]]));
  const writeStdout = process.stdout.write, writeStderr = process.stderr.write;
  Module._load = function(request, parent, isMain) {
    return request === 'electron' ? electron : originalLoad.call(this, request, parent, isMain);
  };
  for (const name of methods) console[name] = (...values) => logs.push(util.format(...values));
  process.stdout.write = function(chunk) { stdout.push(String(chunk)); return true; };
  process.stderr.write = function(chunk) { stderr.push(String(chunk)); return true; };
  const shutdown = async () => {
    if (!quitCalled) {
      quitCalled = true;
      for (const fn of events.get('before-quit') || []) fn({ preventDefault() {} });
    }
    let timer;
    try { await Promise.race([quit, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('main shutdown timed out')), 10000); })]); }
    finally { clearTimeout(timer); }
  };
  t.after(async () => {
    try {
      if (child && child.exitCode === null) await shutdown();
    } finally {
      Module._load = originalLoad;
      Object.assign(console, originals);
      process.stdout.write = writeStdout;
      process.stderr.write = writeStderr;
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
      assert.deepEqual(fs.readdirSync(ROOT).sort(), repositoryBefore);
    }
  });
  const localRequire = Module.createRequire(ENTRY);
  vm.runInNewContext(fs.readFileSync(ENTRY, 'utf8'), { require: localRequire, __dirname: path.dirname(ENTRY), process, URL, console });
  await ready();
  let event;
  try { event = await waitFor(() => window && { sender: window.webContents, senderFrame: window.webContents.mainFrame }); }
  catch { throw new Error(`main window missing; child=${!!child} exit=${child?.exitCode} stderrBytes=${childErrors.join('').length} stdoutBytes=${childOutput.join('').length} logs=${logs.length}`); }
  const device = await waitFor(async () => {
    const result = await handlers.get('devices:list')(event);
    return result.value?.find(item => item.kind === 'link' && item.state === 'ready');
  });
  const connection = await handlers.get('connection')(event, device.id);
  assert.equal(connection.ok, true);
  assert.equal(connection.value.token, viewKey);
  window.emit('unresponsive');
  window.emit('responsive');
  await shutdown();
  const diskLogs = ['main-window-log.jsonl', 'main-window-log.jsonl.1'].map(name => {
    const file = path.join(userData, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  });
  assert.notEqual(diskLogs[0], '');
  for (const output of [logs.join('\n'), stdout.join(''), stderr.join(''), ...diskLogs]) assert.equal(output.includes(viewKey), false);
});
