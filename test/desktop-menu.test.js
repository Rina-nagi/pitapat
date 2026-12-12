const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../desktop/main/buildMenu.js'), 'utf8');
function menu(platform, server = {}, { isPackaged = true, BrowserWindow, openExternal = async () => {}, callWindow = { holds: () => false } } = {}) {
  const module = { exports: {} }, dialogs = [], opened = [];
  const app = Object.assign(new EventEmitter(), { name: 'Example', isPackaged });
  const fakeProcess = { platform, env: {}, arch: 'arm64', versions: { electron: '44.4.5' }, getSystemVersion: () => '26.4' };
  const shell = { openExternal: (url) => { opened.push(url); return openExternal(url); } };
  vm.runInNewContext(source, { module, URL, __dirname: path.join(__dirname, '../desktop/main'), process: fakeProcess, require: name => name === 'electron'
    ? { app, BrowserWindow, shell, Menu: { buildFromTemplate: value => value }, dialog: { showMessageBox: async (_window, options) => { dialogs.push(options); return { response: 2 }; }, showErrorBox: (title, message) => dialogs.push({ title, message }) } }
    : name.startsWith('node:') ? require(name) : require(path.join(__dirname, '../desktop/main', name)) });
  return { app, items: module.exports(server, callWindow), dialogs, opened, requestRestart: module.exports.requestRestart };
}
for (const platform of ['darwin', 'win32', 'linux']) test(`${platform} Edit menu provides native clipboard and undo actions`, () => {
  const { items } = menu(platform), edit = items.find(item => item.label === '编辑');
  assert.deepEqual(Array.from(edit.submenu.filter(item => item.role), item => item.role), ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
  assert.equal(items.some(item => item.role === 'appMenu'), platform === 'darwin');
});
test('Mac application menu uses the shared display name and preserves native application roles', () => {
  const { displayName, internalName } = require('../desktop/main/AppIdentity');
  assert.notEqual(displayName, internalName);
  const appMenu = menu('darwin').items.find(item => item.role === 'appMenu');
  assert.equal(appMenu.label, displayName);
  assert.deepEqual(Array.from(appMenu.submenu.filter(item => item.role), item => item.role), ['about', 'services', 'hide', 'hideOthers', 'unhide', 'quit']);
  for (const [role, prefix] of [['about', '关于'], ['hide', '隐藏'], ['quit', '退出']]) {
    assert.equal(appMenu.submenu.find(item => item.role === role).label, `${prefix} ${displayName}`);
  }
});
for (const platform of ['darwin', 'win32', 'linux']) test(`${platform} window menu exposes the native close accelerator without a general close role`, () => {
  const { items } = menu(platform), window = items.find(item => item.label === '窗口');
  assert.ok(window, 'native window menu must exist');
  const close = window.submenu.find(item => item.label === '关闭窗口');
  assert.ok(close, 'native close-window item must exist');
  assert.equal(close.accelerator, 'CommandOrControl+W');
  assert.equal(close.role, undefined, 'a general close role would also close the main window');
});
for (const platform of ['darwin', 'win32', 'linux']) test(`${platform} service menu ends with the native quit role outside the Mac`, () => {
  const { items } = menu(platform), service = items.find(item => item.label === '服务');
  assert.ok(service, 'service menu must exist');
  if (platform === 'darwin') {
    assert.deepEqual(Array.from(service.submenu, item => item.label), ['重启服务', '重新加载界面']);
    assert.equal(items.some(item => item.role === 'quit'), false, 'the Mac keeps quit in the application menu');
    return;
  }
  const last = service.submenu.at(-1);
  assert.equal(last.role, 'quit');
  assert.equal(last.label, '退出');
  assert.equal(service.submenu.at(-2).type, 'separator');
  assert.equal(service.submenu.filter(item => item.role === 'quit').length, 1);
});
for (const platform of ['darwin', 'win32', 'linux']) test(`${platform} only the source menu adds the library after restart and reload`, () => {
  for (const isPackaged of [false, true]) {
    const { items } = menu(platform, {}, { isPackaged });
    const service = items.find(item => item.label === '服务');
    assert.deepEqual(Array.from(service.submenu.filter(item => item.type !== 'separator' && item.role !== 'quit'), item => item.label),
      ['重启服务', '重新加载界面', ...(isPackaged ? [] : ['组件库'])]);
  }
});
test('library menu reuses its unprivileged window, restores it, and only closes it or a browser popout', async () => {
  const windows = [];
  class BrowserWindow extends EventEmitter {
    webContents = { on() {}, setWindowOpenHandler() {} };
    constructor(options) { super(); this.options = options; windows.push(this); }
    async loadFile(file) { this.file = file; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; }
    show() { this.visible = true; }
    focus() { this.focused = true; }
    close() { this.emit('close'); this.emit('closed'); }
  }
  let closedPopout = false;
  const popout = { close: () => { closedPopout = true; } };
  const { items } = menu('win32', { browserPopout: { window: popout } }, { isPackaged: false, BrowserWindow });
  const open = items.find(item => item.label === '服务').submenu.find(item => item.label === '组件库').click;
  const close = items.find(item => item.label === '窗口').submenu.find(item => item.label === '关闭窗口').click;
  await open();
  assert.equal(windows.length, 1);
  const [window] = windows;
  assert.equal(path.basename(window.file), 'component-library.html');
  assert.deepEqual({ ...window.options.webPreferences }, { contextIsolation: true, nodeIntegration: false, sandbox: true });
  window.minimized = true;
  await open();
  assert.equal(windows.length, 1);
  assert.equal(window.minimized, false);
  assert.equal(window.visible, true);
  assert.equal(window.focused, true);
  close(null, { close: () => assert.fail('not the library or browser popout') });
  close(null, popout);
  assert.equal(closedPopout, true);
  close(null, window);
  await open();
  assert.equal(windows.length, 2);
});
test('close-window shortcut on the call window closes it so the close handler hangs up', () => {
  const callWindow = { closed: 0, close() { this.closed += 1; } };
  const { items } = menu('darwin', {}, { callWindow: { holds: window => window === callWindow } });
  const close = items.find(item => item.label === '窗口').submenu.find(item => item.label === '关闭窗口').click;
  close(null, { close: () => assert.fail('main window must stay open') });
  close(null, callWindow);
  assert.equal(callWindow.closed, 1);
});
for (const quitting of [false, true]) test(`library load failure ${quitting ? 'during quit stays quiet' : 'otherwise reports the error'}`, async () => {
  let rejectLoad, destroyed = false;
  class BrowserWindow extends EventEmitter {
    webContents = { on() {}, setWindowOpenHandler() {} };
    isDestroyed() { return false; }
    destroy() { destroyed = true; this.emit('closed'); }
    loadFile() { return new Promise((_, reject) => { rejectLoad = reject; }); }
  }
  const { app, items, dialogs } = menu('darwin', {}, { isPackaged: false, BrowserWindow });
  const opened = items.find(item => item.label === '服务').submenu.find(item => item.label === '组件库').click();
  if (quitting) app.emit('before-quit');
  rejectLoad(Object.assign(new Error('load failed'), { code: 'ERR_FAILED' }));
  await opened;
  assert.equal(destroyed, !quitting);
  assert.deepEqual(dialogs.map(dialog => dialog.title), quitting ? [] : ['组件库']);
});
test('reload menu follows restart and calls the window recovery entry', () => {
  let reloaded = 0;
  const h = menu('darwin', { reloadWindow: () => { reloaded += 1; } });
  const service = h.items.find(item => item.label === '服务');
  assert.equal(service.submenu[0].label, '重启服务');
  assert.equal(service.submenu[1].label, '重新加载界面');
  service.submenu[1].click();
  assert.equal(reloaded, 1);
  assert.equal(h.dialogs.length, 0);
});
test('restart cancellation retains busy guard with Chinese prompts', async () => {
  let restarted = false;
  const h = menu('darwin', { statuses: async () => ({ one: { id: 'one', state: 'busy' } }), restart: async () => { restarted = true; } });
  await h.items.find(item => item.label === '服务').submenu[0].click();
  assert.match(h.dialogs[0].message, /仍在工作/); assert.equal(h.dialogs[0].buttons[2], '取消'); assert.equal(restarted, false);
});
test('exported restart entry keeps the menu restart behavior', async () => {
  let restarted = 0;
  const server = { statuses: async () => ({}), restart: async () => { restarted += 1; } };
  const h = menu('darwin', server);
  await h.requestRestart(server);
  await h.items.find(item => item.label === '服务').submenu[0].click();
  assert.equal(restarted, 2);
});
function restartServer(state, statuses = async () => ({})) {
  const server = { status: { state }, asked: 0, restarted: 0, statuses: async () => { server.asked += 1; return statuses(); }, restart: async () => { server.restarted += 1; } };
  return server;
}
test('stopped backend restarts once without asking it for status or showing a dialog', async () => {
  const server = restartServer('error', async () => { throw new Error('fetch failed'); });
  const h = menu('darwin', server);
  await h.requestRestart(server);
  assert.equal(server.asked, 0); assert.equal(h.dialogs.length, 0); assert.equal(server.restarted, 1);
  await h.items.find(item => item.label === '服务').submenu[0].click();
  assert.equal(server.asked, 0); assert.equal(h.dialogs.length, 0); assert.equal(server.restarted, 2);
});
for (const state of ['ready', 'starting', 'restarting']) test(`${state} backend with unreadable status shows the error and does not restart`, async () => {
  const server = restartServer(state, async () => { throw new Error('fetch failed'); });
  const h = menu('darwin', server);
  await h.requestRestart(server);
  assert.equal(server.asked, 1); assert.equal(h.dialogs.length, 1); assert.equal(h.dialogs[0].message, '无法读取服务状态。'); assert.equal(h.dialogs[0].detail, 'fetch failed'); assert.equal(server.restarted, 0);
});
test('ready backend with a busy agent still offers the three choices before restarting', async () => {
  const server = restartServer('ready', async () => ({ one: { id: 'one', state: 'busy' } }));
  const h = menu('darwin', server);
  await h.requestRestart(server);
  assert.equal(server.asked, 1); assert.deepEqual(Array.from(h.dialogs[0].buttons), ['等待结束', '立即重启', '取消']); assert.equal(server.restarted, 0);
});
test('ready backend with nothing busy asks first and then restarts once', async () => {
  const server = restartServer('ready');
  const h = menu('darwin', server);
  await h.requestRestart(server);
  assert.equal(server.asked, 1); assert.equal(h.dialogs.length, 0); assert.equal(server.restarted, 1);
});
for (const state of ['error', 'ready']) test(`restart in progress does nothing while ${state}`, async () => {
  const server = restartServer(state);
  server.restartPromise = Promise.resolve();
  const h = menu('darwin', server);
  await h.requestRestart(server);
  assert.equal(server.asked, 0); assert.equal(h.dialogs.length, 0); assert.equal(server.restarted, 0);
});

for (const platform of ['darwin', 'win32', 'linux']) test(`${platform} help menu comes last and offers the issue report`, () => {
  const { items } = menu(platform), help = items.at(-1);
  assert.equal(help.label, '帮助');
  assert.equal(help.role, 'help');
  assert.deepEqual(Array.from(help.submenu, item => item.label), ['报告问题…']);
});
test('reporting an issue opens a prefilled public issue form without personal details', async () => {
  const { items, opened } = menu('win32', { version: '0.2.0' }, { isPackaged: true });
  await items.at(-1).submenu[0].click();
  assert.equal(opened.length, 1);
  const url = new URL(opened[0]);
  assert.equal(url.origin, 'https://github.com');
  assert.equal(url.pathname, '/Rina-nagi/pitapat/issues/new');
  assert.equal(url.searchParams.get('title'), null);
  const body = url.searchParams.get('body');
  for (const fact of ['0.2.0', '安装包', 'Windows 26.4', 'arm64', '44.4.5', '## 发生了什么', '## 怎么让它再出现', '## 本来应该怎样']) {
    assert.ok(body.includes(fact), `body is missing ${fact}`);
  }
  for (const personal of [os.userInfo().username, os.hostname(), os.homedir()]) assert.equal(body.includes(personal), false);
});
test('the issue report says the version is unknown when the backend has not reported one', async () => {
  const { items, opened } = menu('darwin', { version: null }, { isPackaged: false });
  await items.at(-1).submenu[0].click();
  const body = new URL(opened[0]).searchParams.get('body');
  assert.ok(body.includes('未知'));
  assert.ok(body.includes('从源码跑'));
  assert.ok(body.includes('macOS 26.4'));
});
test('a browser that cannot open still tells the user where to report', async () => {
  const { items, dialogs } = menu('linux', { version: '0.2.0' }, { openExternal: async () => { throw new Error('no browser'); } });
  await items.at(-1).submenu[0].click();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, '报告问题');
  assert.ok(dialogs[0].message.includes('no browser'));
  assert.ok(dialogs[0].message.includes('https://github.com/Rina-nagi/pitapat/issues/new'));
});
