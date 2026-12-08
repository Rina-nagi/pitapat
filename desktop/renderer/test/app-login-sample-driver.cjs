const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { assertIsolatedHome } = require('./hub-sample-driver.cjs');
const checkSample = require('./app-login-sample-checks.cjs');

module.exports = async function ({ scene, output, repo, mode }) {
  assertIsolatedHome();
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  app.on('window-all-closed', () => {});
  const AppLoginItem = require(path.join(repo, 'desktop/main/AppLoginItem'));
  const register = require(path.join(repo, 'desktop/main/registerAppSettingsHandlers'));
  const paths = require(path.join(repo, 'kit/core/startup/startupPaths'));
  const readSaved = require(path.join(repo, 'kit/core/startup/readAppLoginItem'));
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'app-login-live-'));
  app.setPath('home', path.join(run, 'app-home')); fs.mkdirSync(app.getPath('home'));
  app.setPath('userData', path.join(run, 'app-data')); app.setPath('sessionData', path.join(run, 'app-session'));
  app.getLoginItemSettings = app.setLoginItemSettings = () => { throw Error('real system login-item API is forbidden in this fixture'); };
  const report = { boundary: 'real App renderer, preload, AppLoginItem, App settings IPC; fake system login items and service definitions; no real registration', cases: [], console: [] };
  const preferences = file => {
    if (process.platform !== 'darwin') return {};
    execFileSync('/usr/bin/defaults', ['export', 'com.github.Electron', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(execFileSync('/usr/bin/python3', ['-c', 'import json,plistlib,sys; print(json.dumps(plistlib.load(open(sys.argv[1], "rb")), default=str))', file], { encoding: 'utf8' }));
  };
  const before = preferences(path.join(output, 'electron-before.plist'));
  let current, win;
  const devices = [{ id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true }, { id: 'remote', kind: 'ssh', name: '远端电脑', state: 'ready', enabled: true }];
  const profile = { name: '示例用户', avatar: null, version: 'fixture-profile' };
  ipcMain.handle('profile:get', () => profile);
  ipcMain.handle('profile:get-sidebar', () => ({ ok: true, value: { ...profile, synced: true } }));
  ipcMain.handle('app-update:get', () => ({ supported: false, state: 'idle', version: null, error: null }));
  const browser = { visible: false, bounds: { x: 0, y: 0, width: 1, height: 1 }, url: '', title: '', canGoBack: false, loading: false };
  ipcMain.handle('browser:get-state', () => browser);
  ipcMain.handle('browser:hide', () => browser);
  ipcMain.handle('browser:popout-state', () => ({ ok: true, value: { open: false } }));
  ipcMain.handle('devices:list', () => ({ ok: true, value: devices }));
  ipcMain.handle('device-link:create-code', () => ({ ok: true, value: { linkCode: 'fixture-code-only', expiresAt: new Date(Date.now() + 3600000).toISOString() } }));
  const handler = action => async (event, ...args) => {
    if (event.sender !== win?.webContents) return { ok: false, error: { code: 'forbidden', message: '只有主窗口可以管理设置。' } };
    return { ok: true, value: await action(...args) };
  };
  const hub = { get: () => ({ homeDeviceId: 'local', locked: null, busy: false, devices: [] }), set() {}, retry() {} };
  await app.whenReady();
  try {
    const cases = mode === 'quality' ? [{ name: '05-quality', enabled: false, quality: true }] : [
      { name: '01-primary-off', enabled: false }, { name: '02-on', enabled: true },
      { name: '03-source', enabled: false, source: true }, { name: '04-service', enabled: false, service: true },
    ];
    for (const item of cases) {
      for (const name of ['app-login-item:get', 'app-login-item:set', 'hub:get', 'hub:set', 'hub:retry']) ipcMain.removeHandler(name);
      const directory = path.join(run, item.name), home = path.join(directory, 'home'); fs.mkdirSync(home, { recursive: true });
      if (item.quality) {
        profile.name = '名字'.repeat(30);
        devices[0].name = '设备'.repeat(30);
        devices[1].name = 'LongUnbrokenDeviceName'.repeat(3);
      }
      const calls = [], fakeApp = {
        isPackaged: !item.source, readFailure: false,
        getLoginItemSettings() {
          if (this.readFailure) throw Error('fixture-private-error');
          return { openAtLogin: current, executableWillLaunchAtLogin: current, status: current ? 'enabled' : 'not-registered' };
        },
        setLoginItemSettings(value) { calls.push(value); current = value.openAtLogin; },
      };
      current = item.enabled;
      const service = { gate: null, installed: async () => { await service.gate; return !!item.service; } };
      const loginItem = new AppLoginItem({ app: fakeApp, home, platform: process.platform, service });
      register({ ipcMain, handler, hub, loginItem });
      assert.equal(fs.existsSync(paths.loginItemFile(home)), !item.source);
      if (!item.source) assert.equal(readSaved(home), item.enabled);
      const sessionPath = path.join(directory, 'session'); fs.mkdirSync(sessionPath);
      const storage = session.fromPath(sessionPath);
      win = new BrowserWindow({ show: false, width: 960, height: 900, useContentSize: true, webPreferences: { session: storage, preload: path.join(repo, 'desktop/preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const wait = async code => { for (let i = 0; i < 250; i++) { if (await js(code)) return; await delay(20); } throw Error('Missing ' + code + '\n' + await js('document.body.innerText')); };
      const active = '.desktop:not([hidden])';
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); };
      await win.loadFile(path.join(scene, 'index.html'));
      assert.deepEqual(await js('loginInitialStorage'), { local: 0, session: 0 });
      await click('[data-sidebar-device="remote"] [data-window="codex"] .window-select');
      await wait(`!!document.querySelector('.desktop[data-device="remote"]:not([hidden])')`);
      await click(`${active} .sidebar-bottom [aria-label="全局设置"]`);
      await wait(`document.querySelector('${active} [role=switch]') && !document.querySelector('${active} .global-settings-page').innerText.includes('正在读取系统登录项')`);
      await wait(`document.querySelector('${active} .global-settings-page').innerText.includes('主 agent 住这里。')`);
      const state = await js(`(()=>{const page=document.querySelector('${active} .global-settings-page'),n=page.querySelector('[role=switch]');return{enabled:n.getAttribute('aria-checked'),disabled:n.disabled,text:page.innerText,localReads:loginFixture.mainReads,storage:loginInitialStorage,content:[innerWidth,innerHeight],overflow:page.scrollWidth>page.clientWidth,screenOverflow:document.documentElement.scrollWidth>innerWidth}})()`);
      assert.equal(state.enabled, String(item.enabled)); assert.equal(state.disabled, !!(item.source || item.service));
      assert.equal(state.text.includes('建议打开'), !item.enabled); assert.ok(state.localReads.includes('local'));
      assert.equal(state.overflow, false); assert.equal(state.screenOverflow, false);
      if (item.source) assert.match(state.text, /从源码运行，用不了开机自己打开/);
      if (item.service) assert.match(state.text, /mousecrew-server service uninstall/);
      await js('document.fonts.ready');
      fs.writeFileSync(path.join(output, item.name + '.png'), (await win.webContents.capturePage()).toPNG());
      if (item.name === '01-primary-off') {
        await click(`${active} [role=switch]`); await wait(`document.querySelector('${active} [role=switch]').getAttribute('aria-checked')==='true'`);
        assert.deepEqual(calls, [{ openAtLogin: true }]); assert.equal(readSaved(home), true);
        await js(`(()=>{const b=[...document.querySelectorAll('${active} button')].find(n=>n.textContent.trim()==='关联一台设备');b.click()})()`);
        await wait(`!!document.querySelector('dialog[open][aria-labelledby="device-link-code-title"]')`);
      } else assert.deepEqual(calls, []);
      const result = { ...item, ...state, calls: [...calls], saved: fs.existsSync(paths.loginItemFile(home)) ? readSaved(home) : null, sample: path.join(output, item.name + '.png') };
      if (item.quality) result.quality = await checkSample({ win, js, wait, active, output, service, fakeApp,
        inspectSystem: () => ({ saved: readSaved(home), calls: [...calls] }),
        remount: async () => {
          await click('[data-sidebar-device="remote"] [data-window="codex"] .window-select');
          await wait(`!document.querySelector('${active} .global-settings-page')`);
          await click(`${active} .sidebar-bottom [aria-label="全局设置"]`);
          await wait(`!!document.querySelector('${active} .global-settings-page')`);
        },
      });
      report.cases.push(result);
      win.destroy(); win = null;
    }
    assert.equal(report.console.filter(row => row.level === 'error').length, 0, JSON.stringify(report.console));
    console.log('APP_LOGIN_SCENE_OK ' + JSON.stringify({ mode, cases: report.cases.map(row => row.name), nativeApi: 'fake only', emptyStores: true }));
  } catch (error) { report.error = error.stack; console.error(error); }
  finally {
    win?.destroy();
    const after = preferences(path.join(output, 'electron-after.plist'));
    report.preferenceChanges = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    const allowed = ['AppleTextDirection', 'NSForceRightToLeftWritingDirection', 'NSTreatUnknownArgumentsAsOpen', 'SKPurchaseIntentUpdatesLastChecked'];
    if (report.preferenceChanges.some(key => !allowed.includes(key))) report.error = (report.error || '') + '\nUnexpected Electron preference keys: ' + report.preferenceChanges.join(',');
    console.log('ELECTRON_PREFERENCE_CHANGED_KEYS ' + JSON.stringify(report.preferenceChanges));
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    fs.rmSync(run, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    app.exit(report.error ? 1 : 0);
  }
};
