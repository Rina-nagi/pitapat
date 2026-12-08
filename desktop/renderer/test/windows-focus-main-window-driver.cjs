// Drives the real desktop/main/index.js so the focus path under test is the product's own
// focusMainWindow, not a copy. Background services are replaced: what this file measures is
// the main process's window and focus, never that the renderer can reach a real backend.
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const Module = require('node:module');

const { app, BrowserWindow } = require('electron');

const INDEX = path.join(__dirname, '..', '..', 'main', 'index.js');
const PRELOAD = path.join(__dirname, '..', '..', 'preload', 'index.js');
const config = JSON.parse(process.argv[2]);

function line(tag, value) {
  console.log(tag + ' ' + JSON.stringify(value));
}

// Electron answers an uncaught error in the main process with a modal dialog that waits for a
// click; on the Windows test machine that dialog would sit on her screen. Record it instead and
// let the case report what the window actually did.
const uncaught = [];
process.on('uncaughtException', error => { uncaught.push(String((error && error.stack) || error)); });
process.on('unhandledRejection', error => { uncaught.push(String((error && error.stack) || error)); });

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function until(predicate, { interval = 50, tries = 60 } = {}) {
  for (let index = 0; index < tries; index += 1) {
    if (await predicate()) return true;
    await sleep(interval);
  }
  return false;
}

app.setPath('home', config.home);
app.setPath('appData', config.appData);
const prep = {
  home: app.getPath('home'),
  appData: app.getPath('appData'),
  envNames: Object.keys(process.env).sort(),
};

let server = null;
const loadEvents = [];

function createProbeWindow() {
  const window = new BrowserWindow({
    width: 900,
    height: 640,
    show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  window.webContents.on('did-start-loading', () => loadEvents.push({ id: window.id, event: 'did-start-loading' }));
  window.webContents.on('did-navigate', () => loadEvents.push({ id: window.id, event: 'did-navigate' }));
  window.once('ready-to-show', () => window.show());
  window.loadFile(config.page);
  return window;
}

class FakeServer {
  constructor() {
    server = this;
    this.window = null;
    this.port = 0;
    this.stopping = false;
  }
  onStatus() {}
  deviceStatus() { return { state: 'offline' }; }
  broadcast() {}
  connection() { return { baseUrl: 'http://127.0.0.1:1', token: 'stub' }; }
  async prepare() {}
  launch() { this.ensureWindow(); }
  stop() {}
  statuses() { return {}; }
  restart() {}
  waitUntilIdle() {}
  reloadWindow() {}
  ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return;
    this.window = createProbeWindow();
    this.window.on('closed', () => { this.window = null; });
  }
}

class FakeHub {
  keepAlive() { return true; }
  get() { return { homeDeviceId: null }; }
  set() { return { ok: true }; }
  retry() {}
  destroy() {}
}

class FakeBrowserController {
  constructor() {}
  show() {}
  hide() {}
  setBounds() {}
  destroy() {}
  attachWindow() {}
  detachWindow() {}
}

class Inert {
  constructor() {}
  install() {}
  list() { return { state: 'ok', peers: [] }; }
  status() {}
  enable() {}
  syncForLaunch() {}
  cancelCompression() {}
  destroy() {}
  stop() {}
}

class FakeDeviceService extends Inert {
  hubDevices() { return []; }
  setLinkService() {}
  setMemberKeyStore() {}
}

function fakeBuildMenu() { return null; }
fakeBuildMenu.requestRestart = async () => {};

const fakes = new Map([
  ['./AppLoginItem', class { sync() {} read() {} set() {} }],
  ['./AvatarImageConverter', Inert],
  ['./BrowserController', FakeBrowserController],
  ['./buildMenu', fakeBuildMenu],
  ['./ClaudeCompressor', Inert],
  ['./ClaudeExecutable', Inert],
  ['./DeviceLoginLink', Inert],
  ['./DeviceRegistry', Inert],
  ['./DeviceService', FakeDeviceService],
  ['./HubService', FakeHub],
  ['./ImportService', Inert],
  ['./KimiCuInstaller', Inert],
  ['./PhoneServe', Inert],
  ['./ProfileService', Inert],
  ['./ServerProcess', FakeServer],
  ['./TailscalePeers', Inert],
  ['./TerminalService', Inert],
]);

const load = Module._load;
Module._load = function loadMainModules(request, parent, isMain) {
  if (parent && parent.filename === INDEX && fakes.has(request)) return fakes.get(request);
  return load.call(this, request, parent, isMain);
};

require(INDEX);
prep.internalName = app.getName();
prep.userData = app.getPath('userData');
assert.equal(prep.home, config.home);
assert.equal(prep.appData, config.appData);
assert.equal(prep.userData, path.join(config.appData, prep.internalName));
line('PREP', prep);

function files(root, base = root, out = []) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files(full, base, out);
      continue;
    }
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (error) {
      out.push({ path: path.relative(base, full).split(path.sep).join('/'), size: null, mtime: null, missing: String(error.code) });
      continue;
    }
    out.push({
      path: path.relative(base, full).split(path.sep).join('/'),
      size: stat.size,
      mtime: Math.round(stat.mtimeMs),
      ...(stat.isSymbolicLink() ? { link: fs.readlinkSync(full) } : {}),
    });
  }
  return out;
}

function delta(before, after) {
  const keyed = list => new Map(list.map(item => [item.path, item]));
  const first = keyed(before);
  const second = keyed(after);
  return {
    added: [...second.keys()].filter(name => !first.has(name)),
    removed: [...first.keys()].filter(name => !second.has(name)),
    changed: [...first.keys()].filter(name => second.has(name)
      && (second.get(name).size !== first.get(name).size || second.get(name).mtime !== first.get(name).mtime)),
  };
}

function windowState(window) {
  const alive = Boolean(window) && !window.isDestroyed();
  return {
    alive,
    minimized: alive && window.isMinimized(),
    visible: alive && window.isVisible(),
    focused: alive && window.isFocused(),
    focusedWindowIsMain: alive && BrowserWindow.getFocusedWindow() === window,
  };
}

async function launchSecondAround() {
  const snapshot = files(prep.userData);
  const result = await launchSecond();
  result.dirDelta = delta(snapshot, files(prep.userData));
  return result;
}

async function launchSecond() {
  const child = spawn(config.electron, [__filename, JSON.stringify({ ...config, role: 'secondary' })], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exitCode = await new Promise(resolve => {
    child.once('error', error => resolve({ error: String(error && error.message) }));
    child.once('close', code => resolve(code));
  });
  return { exitCode, stdout, stderr, hitLock: /另一个 App 已在用这个数据目录/.test(stderr) };
}

async function sampleUntil(window, done) {
  const samples = [];
  const started = Date.now();
  for (let index = 0; index < 60; index += 1) {
    const state = windowState(typeof window === 'function' ? window() : window);
    samples.push({ ms: Date.now() - started, ...state });
    if (done(state)) break;
    await sleep(100);
  }
  return samples;
}

async function mainWindow() {
  await app.whenReady();
  const ready = await until(() => server && server.window && !server.window.isDestroyed()
    && !server.window.webContents.isLoading(), { interval: 100, tries: 100 });
  if (!ready) {
    line('STARTUP_ERRORS', uncaught);
    throw new Error('the main window never finished loading');
  }
  return server.window;
}

async function coverWindow() {
  const window = new BrowserWindow({
    width: 900,
    height: 640,
    x: 40,
    y: 40,
    show: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  await window.loadFile(config.page);
  window.show();
  window.focus();
  await until(() => BrowserWindow.getFocusedWindow() === window, { interval: 50, tries: 60 });
  return window;
}

async function report(payload) {
  line('REPORT', payload);
  app.quit();
}

async function run() {
  const window = await mainWindow();
  await until(() => window.isVisible(), { interval: 50, tries: 60 });
  loadEvents.length = 0;
  const webContentsId = window.webContents.id;
  const before = windowState(window);
  const beforeFiles = files(prep.userData);
  await sleep(1200);
  const controlDelta = delta(beforeFiles, files(prep.userData));
  const outcome = { case: config.case, prep, before, controlDelta, webContentsId, second: null, samples: [], extra: {}, uncaught };
  uncaught.length = 0;
  let dirBefore = null;

  if (config.case === 'minimized') {
    window.minimize();
    await until(() => window.isMinimized(), { interval: 50, tries: 60 });
    outcome.second = await launchSecondAround();
    outcome.samples = await sampleUntil(window, state => !state.minimized && state.focused && state.focusedWindowIsMain);
  } else if (config.case === 'covered' || config.case === 'renderer') {
    const cover = await coverWindow();
    outcome.extra.coveredFocused = BrowserWindow.getFocusedWindow() === cover;
    if (config.case === 'covered') {
      outcome.second = await launchSecondAround();
      outcome.samples = await sampleUntil(window, state => state.focused && state.focusedWindowIsMain);
    } else {
      dirBefore = files(prep.userData);
      let invoke;
      try {
        await window.webContents.executeJavaScript('window.mousecrew.focusMainWindow()');
        invoke = { ok: true };
      } catch (error) {
        invoke = { ok: false, error: String((error && error.message) || error) };
      }
      outcome.extra.invoke = invoke;
      outcome.samples = await sampleUntil(window, state => state.focused && state.focusedWindowIsMain);
      cover.destroy();
    }
  } else if (config.case === 'closed') {
    outcome.extra.oldWindowId = window.id;
    window.close();
    const closed = await until(() => !server.window, { interval: 50, tries: 60 });
    outcome.extra.windowClosed = closed;
    outcome.extra.appStillRunning = closed && !server.window;
    outcome.second = await launchSecondAround();
    outcome.samples = await sampleUntil(() => server.window, state => state.alive && state.visible && state.focused && state.focusedWindowIsMain);
    const reopened = server.window;
    outcome.extra.newWindowId = reopened && !reopened.isDestroyed() ? reopened.id : null;
  }

  outcome.after = windowState(server.window);
  outcome.dirDelta = outcome.second ? outcome.second.dirDelta : delta(dirBefore, files(prep.userData));
  outcome.webContentsUnchanged = Boolean(server.window) && !server.window.isDestroyed()
    && server.window.webContents.id === webContentsId;
  outcome.loadEvents = loadEvents;
  await report(outcome);
}

run().catch(async error => {
  line('DRIVER_ERROR', { message: String((error && error.stack) || error) });
  app.exit(1);
});