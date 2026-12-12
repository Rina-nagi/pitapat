const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'desktop/main/index.js'), 'utf8');
const identity = require('../desktop/main/AppIdentity');

function runMain({ lock, platform = 'darwin', prepare = 'ok', packaged = false }) {
  const calls = { exit: [], dialogs: [], quit: 0, whenReady: 0, appShow: 0, appFocus: [], reopen: [], handlers: new Map(), events: new Map(), constructed: [], errors: [], identity: [], directories: [], dockIcons: [] };
  let userData = '/tmp/mousecrew-single-instance-user-data';
  let ready;
  let serverInstance;
  class Inert {
    constructor() { calls.constructed.push(this.constructor.name); }
    cancelCompression() {}
    destroy() {}
    stop() {}
  }
  class Server {
    constructor() { serverInstance = this; calls.constructed.push('Server'); this.window = null; }
    onStatus() {}
    async prepare() {}
    launch() {}
    stop() {}
    ensureWindow() { calls.reopen.push(this); }
  }
  const electron = {
    app: {
      setName: name => calls.identity.push(['name', name]),
      setPath: (name, value) => { calls.identity.push(['path', name, value]); userData = value; },
      setAboutPanelOptions: options => { calls.about = { ...options }; },
      requestSingleInstanceLock: () => { calls.identity.push(['lock']); return lock; },
      exit: code => calls.exit.push(code),
      quit: () => { calls.quit += 1; },
      show: () => { calls.appShow += 1; },
      focus: options => calls.appFocus.push(options),
      whenReady: () => { calls.whenReady += 1; return { then: callback => { ready = callback; } }; },
      getPath: name => (name === 'userData' ? userData : '/tmp/mousecrew-home'),
      getVersion: () => '0.2.0',
      on: (name, handler) => calls.events.set(name, handler),
      isPackaged: packaged,
      dock: { setIcon: icon => calls.dockIcons.push(icon) },
    },
    dialog: { showErrorBox: (title, body) => calls.dialogs.push([title, body]) },
    ipcMain: { handle: (channel, handler) => calls.handlers.set(channel, handler) },
    Menu: { setApplicationMenu() {} },
    shell: {},
    WebContentsView: class {},
  };
  vm.runInNewContext(MAIN, {
    console: { ...console, error: (...args) => calls.errors.push(args.join(' ')) },
    process: { env: {}, platform },
    __dirname: path.join(__dirname, '..', 'desktop', 'main'),
    require: name => {
      if (name === 'electron') return electron;
      if (name === 'node:path') return path;
      if (name === 'node:fs') return { mkdirSync: (directory, options) => calls.directories.push([directory, { ...options }]) };
      if (name === './AppIdentity') return identity;
      if (name === './AppLoginItem') return class { sync() {} read() {} set() {} };
      if (name === './registerAppSettingsHandlers') return require('../desktop/main/registerAppSettingsHandlers');
      if (name === './appInstallVersion') return require('../desktop/main/appInstallVersion');
      if (name === './ServerProcess') return Server;
      if (name === './AppUpdates') return class AppUpdates extends Inert {
        snapshot() { return { supported: true, state: 'idle', version: null, error: null }; }
        check() {}
        start() { calls.constructed.push('AppUpdates.start'); }
      };
      if (name === './DeviceService') return class extends Inert { hubDevices() { return []; } setLinkService() {} setMemberKeyStore() {} };
      if (name === './DeviceLinkService') return class extends Inert { setMemberOffer() {} };
      if (name === './registerDeviceHandlers') return require('../desktop/main/registerDeviceHandlers');
      if (name === './registerProfileHandlers') return require('../desktop/main/registerProfileHandlers');
      if (name === './registerCallHandlers') return require('../desktop/main/registerCallHandlers');
      if (name === './openMicrophoneSettings') return require('../desktop/main/openMicrophoneSettings');
      if (name === './registerLoginLinkHandlers') return require('../desktop/main/registerLoginLinkHandlers');
      if (name === './CallWindow') return class { devicesChanged() {} hangUp() {} };
      if (name === './RemotePhoneDoor') return class extends Inert { changed() {} };
      if (name === './buildMenu') return () => [];
      if (name === './prepareUserDataDirectory') {
        return directory => {
          calls.directories.push([directory, { recursive: true, mode: 0o700 }]);
          if (prepare !== 'ok') {
            const error = new Error('数据目录的权限不是只有自己能读写');
            error.code = prepare;
            throw error;
          }
        };
      }
      if (name === '../../kit/import/buildCompressPrompt') return () => {};
      if (name === './browserIpc') return () => {};
      return Inert;
    },
  });
  return { calls, ready: () => ready, server: () => serverInstance };
}

function fakeWindow({ minimized = false, destroyed = false } = {}) {
  const seen = [];
  return {
    seen,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: () => seen.push('restore'),
    show: () => seen.push('window.show'),
    focus: () => seen.push('window.focus'),
  };
}

test('second App on the same data directory exits before starting anything', () => {
  const { calls, ready } = runMain({ lock: false });
  assert.deepEqual(calls.exit, [0]);
  assert.equal(calls.quit, 0);
  assert.equal(calls.whenReady, 0);
  assert.equal(ready(), undefined);
  assert.equal(calls.handlers.size, 0);
  assert.deepEqual(calls.constructed, []);
  assert.equal(calls.events.has('second-instance'), false);
  assert.equal(calls.errors.length, 1);
  const directory = path.join('/tmp/mousecrew-home', identity.internalName);
  assert.equal(calls.errors[0], `另一个 App 已在用这个数据目录（${directory}），这一个退出。`);
  assert.deepEqual(calls.identity, [['name', identity.internalName], ['path', 'userData', directory], ['lock']]);
  assert.deepEqual(calls.directories, [[directory, { recursive: true, mode: 0o700 }]]);
  assert.equal(calls.about, undefined);
});

test('数据目录建不成：弹窗、退出各一次，之后不设路径、不拿锁、ready 的活一件不跑', () => {
  const { calls, ready } = runMain({ lock: true, prepare: 'PRIVATE_FILE_UNSAFE' });
  const directory = path.join('/tmp/mousecrew-home', identity.internalName);
  assert.equal(calls.dialogs.length, 1);
  assert.equal(calls.dialogs[0][0], '数据目录权限不对，App 没有启动');
  assert.match(calls.dialogs[0][1], /数据目录只有你自己能读写/);
  assert.ok(calls.dialogs[0][1].includes(directory), `弹窗里要写出数据目录的路径：${calls.dialogs[0][1]}`);
  assert.match(calls.dialogs[0][1], /里面的东西一样都没动/);
  assert.match(calls.dialogs[0][1], /PRIVATE_FILE_UNSAFE/);
  assert.deepEqual(calls.exit, [1]);
  assert.deepEqual(calls.identity, [['name', identity.internalName]]);
  assert.equal(calls.whenReady, 0);
  assert.equal(ready(), undefined);
  assert.equal(calls.handlers.size, 0);
  assert.equal(calls.events.has('second-instance'), false);
  assert.deepEqual(calls.constructed, []);
});

test('收紧失败那种情况也一样：弹窗、退出，之后什么都不做', () => {
  const { calls, ready } = runMain({ lock: true, prepare: 'PRIVATE_FILE_UNKNOWN' });
  assert.equal(calls.dialogs.length, 1);
  assert.match(calls.dialogs[0][1], /PRIVATE_FILE_UNKNOWN/);
  assert.deepEqual(calls.exit, [1]);
  assert.deepEqual(calls.identity, [['name', identity.internalName]]);
  assert.equal(calls.whenReady, 0);
  assert.equal(ready(), undefined);
});

test('the App that owns the data directory starts and listens for a second instance', async () => {
  const { calls, ready } = runMain({ lock: true });
  assert.deepEqual(calls.exit, []);
  assert.equal(calls.whenReady, 1);
  assert.equal(typeof ready(), 'function');
  assert.equal(typeof calls.events.get('second-instance'), 'function');
  assert.deepEqual(calls.errors, []);
  await ready()();
  const { credits, ...about } = calls.about;
  assert.deepEqual(about, {
    applicationName: identity.displayName,
  });
  assert.match(credits, /pencil-case（盏 & North）.*https:\/\/github\.com\/Qizhan7\/pencil-case/);
});

test('a second instance brings the existing main window to the front on Mac', async () => {
  const { calls, ready, server } = runMain({ lock: true });
  const onSecond = calls.events.get('second-instance');
  onSecond();
  await ready()();
  const minimized = fakeWindow({ minimized: true });
  server().window = minimized;
  onSecond();
  assert.deepEqual(minimized.seen, ['restore', 'window.show', 'window.focus']);
  assert.equal(calls.appShow, 1);
  assert.equal(calls.appFocus.length, 1);
  assert.equal(calls.appFocus[0].steal, true);
  const shown = fakeWindow();
  server().window = shown;
  onSecond();
  assert.deepEqual(shown.seen, ['window.show', 'window.focus']);
  assert.equal(calls.appShow, 2);
  assert.equal(calls.appFocus.length, 2);
  assert.equal(calls.appFocus[1].steal, true);
  const destroyed = fakeWindow({ destroyed: true });
  server().window = destroyed;
  onSecond();
  assert.deepEqual(destroyed.seen, []);
  assert.equal(calls.appShow, 2);
  assert.equal(calls.appFocus.length, 2);
  assert.equal(calls.reopen.length, 1);
});

test('on Windows a second instance never calls the Darwin-only app.show', async () => {
  const { calls, ready, server } = runMain({ lock: true, platform: 'win32' });
  const onSecond = calls.events.get('second-instance');
  onSecond();
  await ready()();
  const minimized = fakeWindow({ minimized: true });
  server().window = minimized;
  onSecond();
  assert.deepEqual(minimized.seen, ['restore', 'window.show', 'window.focus']);
  assert.equal(calls.appShow, 0);
  assert.equal(calls.appFocus.length, 1);
  assert.equal(calls.appFocus[0].steal, true);
  assert.equal(calls.reopen.length, 0);
  const shown = fakeWindow();
  server().window = shown;
  onSecond();
  assert.deepEqual(shown.seen, ['window.show', 'window.focus']);
  assert.equal(calls.appShow, 0);
  assert.equal(calls.appFocus.length, 2);
  assert.equal(calls.reopen.length, 0);
});

test('a second instance reopens the main window when it was closed and the app kept running', async () => {
  const { calls, ready, server } = runMain({ lock: true });
  await ready()();
  const onSecond = calls.events.get('second-instance');
  server().window = null;
  onSecond();
  assert.equal(calls.reopen.length, 1);
  assert.equal(calls.appShow, 0);
  assert.equal(calls.appFocus.length, 0);
  const destroyed = fakeWindow({ destroyed: true });
  server().window = destroyed;
  onSecond();
  assert.deepEqual(destroyed.seen, []);
  assert.equal(calls.reopen.length, 2);
});

test('a second instance does not reopen anything while the app is quitting', async () => {
  const { calls, ready, server } = runMain({ lock: true });
  await ready()();
  let prevented = 0;
  calls.events.get('before-quit')({ preventDefault: () => { prevented += 1; } });
  server().window = null;
  calls.events.get('second-instance')();
  assert.equal(prevented, 1);
  assert.equal(calls.reopen.length, 0);
  assert.equal(calls.appShow, 0);
});

test('源码跑在 Mac 上：Dock 用仓里那张图标', () => {
  const { calls } = runMain({ lock: true });
  const icon = path.join(__dirname, '..', 'desktop', 'build', 'icon.png');
  assert.deepEqual(calls.dockIcons, [icon]);
  assert.ok(fs.existsSync(icon), `Dock 指的这张图要在仓里：${icon}`);
});

test('打包了以后或者不是 Mac：不设 Dock 图标', () => {
  assert.deepEqual(runMain({ lock: true, packaged: true }).calls.dockIcons, []);
  assert.deepEqual(runMain({ lock: true, platform: 'win32' }).calls.dockIcons, []);
});
