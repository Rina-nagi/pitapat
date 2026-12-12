const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const BrowserController = require('../desktop/main/BrowserController');

const MAIN = path.join(__dirname, '..', 'desktop', 'main');

function fixture(platform = process.platform) {
  const windows = [], trace = [], messages = [];
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.id = windows.length + 1;
      this.options = options;
      this.destroyed = false;
      this.views = [];
      this.contentView = {
        addChildView: view => { this.views.push(view); trace.push(['add', this.id]); },
        removeChildView: view => { this.views.splice(this.views.indexOf(view), 1); trace.push(['remove', this.id]); },
      };
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, {
        id: this.id,
        session: { async clearCache() {}, webRequest: { onHeadersReceived() {} } },
        setWindowOpenHandler: handler => { this.openHandler = handler; },
        send: (channel, value) => messages.push({ channel, value }),
      });
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 745 }; }
    getContentBounds() { return this.getBounds(); }
    getPosition() { return [0, 0]; }
    getContentSize() { return [1280, 745]; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    isMinimized() { return Boolean(this.minimized); }
    restore() { this.minimized = false; }
    show() { this.shown = (this.shown || 0) + 1; }
    focus() { this.focused = (this.focused || 0) + 1; }
    loadFile() {}
    destroy() { trace.push(['destroy', this.id]); this.destroyed = true; this.emit('closed'); }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault() { prevented = true; } });
      if (!prevented) this.destroy();
    }
  }
  const electron = { BrowserWindow: Window, app: { isPackaged: true, getPath: () => '/isolated', on() {}, removeListener() {} }, Menu: { buildFromTemplate: value => value }, screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 745 } }) } };
  const load = (name, overrides) => {
    const context = {
      URL, Promise, Number, console, AbortController, clearTimeout, setTimeout,
      process: { env: {}, platform }, __dirname: MAIN, module: { exports: {} },
      require: specifier => specifier === 'electron' ? electron
        : Object.hasOwn(overrides, specifier) ? overrides[specifier]
          : require(specifier.startsWith('.') ? path.join(MAIN, specifier) : specifier),
    };
    vm.runInNewContext(fs.readFileSync(path.join(MAIN, name), 'utf8'), context);
    return context.module.exports;
  };
  const BrowserPopout = load('BrowserPopout.js', {});
  const createMainWindow = load('createMainWindow.js', { './MainWindowRecovery': class { dispose() {} } });
  let options;
  const ServerProcess = load('ServerProcess.js', {
    './BrowserPopout': BrowserPopout,
    './BackendWatchdog': class { stop() {} },
    './createMainWindow': value => { options = value; return createMainWindow(value); },
  });
  const contents = new EventEmitter();
  Object.assign(contents, {
    setWindowOpenHandler: handler => { contents.openHandler = handler; },
    isDestroyed: () => false, getURL: () => 'http://127.0.0.1/page', getTitle: () => 'kept page',
    debugger: { isAttached: () => true, detach() {} },
    close() { this.closed = true; },
  });
  const view = { webContents: contents, setBounds() {}, setVisible() {} };
  const browser = new BrowserController({ createView: () => view, onState() {} });
  const server = new ServerProcess(browser);
  server.ensureWindow();
  const main = server.window, popout = server.browserPopout;
  const open = () => {
    const result = main.openHandler({ url: 'about:blank', frameName: 'mousecrew-browser-popout' });
    assert.equal(result.action, 'allow');
    result.createWindow({ ...result.overrideBrowserWindowOptions, webPreferences: { ...main.options.webPreferences, ...result.overrideBrowserWindowOptions.webPreferences } });
    return popout.window;
  };
  const menu = load('buildMenu.js', {})(server, { holds: () => false });
  return { main, browser, popout, server, contents, view, trace, messages, windows, open, menu, options: () => options };
}

function returned(h, child) {
  assert.equal(child.isDestroyed(), true);
  assert.equal(h.browser.window, h.main);
  assert.deepEqual(h.main.views, [h.view]);
  assert.equal(h.contents.closed, undefined);
  assert.equal(h.popout.getState().open, false);
  const removed = h.trace.findIndex(row => row[0] === 'remove' && row[1] === child.id);
  const added = h.trace.findIndex((row, index) => index > removed && row[0] === 'add' && row[1] === h.main.id);
  const destroyed = h.trace.findIndex(row => row[0] === 'destroy' && row[1] === child.id);
  assert.ok(removed >= 0 && added > removed && destroyed > added, JSON.stringify(h.trace));
}

test('popout gate rejects an external URL without creating a window', () => {
  const h = fixture();
  assert.equal(h.main.openHandler({ url: 'https://example.com', frameName: 'mousecrew-browser-popout' }).action, 'deny');
  assert.equal(h.windows.length, 1);
});

test('popout gate rejects about:blank with another window name', () => {
  const h = fixture();
  assert.equal(h.main.openHandler({ url: 'about:blank', frameName: 'another-window' }).action, 'deny');
  assert.equal(h.windows.length, 1);
});

test('popout gate rejects a second window and focuses the existing one', () => {
  const h = fixture(), child = h.open();
  child.minimized = true;
  assert.equal(h.main.openHandler({ url: 'about:blank', frameName: 'mousecrew-browser-popout' }).action, 'deny');
  assert.equal(h.windows.length, 2);
  assert.equal(child.minimized, false);
  assert.equal(child.shown, 1);
  assert.equal(child.focused, 1);
});

test('popout has no preload and keeps sandbox and context isolation without node', () => {
  const h = fixture(), child = h.open();
  assert.equal(child.options.webPreferences.preload, undefined);
  assert.equal(child.options.webPreferences.sandbox, true);
  assert.equal(child.options.webPreferences.contextIsolation, true);
  assert.equal(child.options.webPreferences.nodeIntegration, false);
});

for (const platform of ['darwin', 'win32', 'linux']) test(`${platform} popout hides its menu bar where the menu hangs off the window`, () => {
  const h = fixture(platform), child = h.open();
  assert.equal(child.options.autoHideMenuBar, platform === 'darwin' ? undefined : true);
});

test('popout prevents top-level navigation and redirects', () => {
  const h = fixture(), child = h.open();
  for (const name of ['will-navigate', 'will-redirect']) {
    let blocked = false;
    child.webContents.emit(name, { preventDefault() { blocked = true; } }, 'https://example.com');
    assert.equal(blocked, true, name);
  }
  for (const [isMainFrame, url, expected] of [[true, 'about:blank', true], [false, 'https://example.com', true], [false, `http://127.0.0.1:1234/preview/${'a'.repeat(32)}`, false]]) {
    let blocked = false;
    child.webContents.emit('will-frame-navigate', { isMainFrame, url, preventDefault() { blocked = true; } });
    assert.equal(blocked, expected);
  }
});

test('popout prevents a main frame from navigating to an otherwise allowed preview URL', () => {
  const h = fixture(), child = h.open();
  let blocked = false;
  child.webContents.emit('will-frame-navigate', {
    isMainFrame: true, url: `http://127.0.0.1:1234/preview/${'a'.repeat(32)}`,
    preventDefault() { blocked = true; },
  });
  assert.equal(blocked, true, 'the main frame must not navigate even to a valid preview');
});

test('popout prevents every new window', () => {
  const h = fixture(), child = h.open();
  assert.equal(child.openHandler({ url: 'about:blank', frameName: 'mousecrew-browser-popout' }).action, 'deny');
  assert.equal(h.windows.length, 2);
});

test('browser view still denies opening its own window', () => {
  const h = fixture(); h.open();
  assert.equal(h.contents.openHandler({ url: 'about:blank' }).action, 'deny');
});

test('allowed popout removes the existing view from main and attaches the same view to child', () => {
  const h = fixture(), child = h.open();
  assert.deepEqual(h.main.views, []);
  assert.deepEqual(child.views, [h.view]);
  assert.equal(h.browser.window, child);
  assert.equal(h.contents.closed, undefined);
  assert.equal(h.popout.getState().open, true);
});

for (const route of ['main button', 'child button', 'window close']) {
  test(`popout return by ${route} reattaches view to main before closing`, async () => {
    const h = fixture(), child = h.open();
    const waiting = route === 'window close' ? child.close() : h.popout.recall();
    assert.equal(child.isDestroyed(), false, 'portal must return before child is destroyed');
    assert.deepEqual(h.main.views, [h.view]);
    assert.equal(h.messages.at(-1).channel, 'browser:popout-return');
    assert.equal(h.messages.at(-1).value.id, child.id);
    assert.equal(h.popout.finishReturn(child.id).ok, true);
    if (waiting) assert.equal((await waiting).ok, true);
    returned(h, child);
  });
}

test('native close menu on the focused popout reattaches the original view before destroying the child', () => {
  const h = fixture(), child = h.open();
  const close = h.menu.find(item => item.label === '窗口')?.submenu.find(item => item.label === '关闭窗口');
  assert.ok(close, 'native close-window item must exist');
  close.click({}, child);
  assert.deepEqual(h.main.views, [h.view]);
  assert.equal(child.isDestroyed(), false, 'the native request must wait for portal acknowledgement');
  assert.equal(h.messages.at(-1).channel, 'browser:popout-return');
  assert.equal(h.popout.finishReturn(child.id).ok, true);
  returned(h, child);
});

test('native close menu on main or no focused window neither closes main nor recalls the popout', () => {
  const h = fixture(), child = h.open(), before = h.messages.length;
  const close = h.menu.find(item => item.label === '窗口')?.submenu.find(item => item.label === '关闭窗口');
  assert.ok(close, 'native close-window item must exist');
  for (const focused of [h.main, undefined]) {
    close.click({}, focused);
    assert.equal(h.main.isDestroyed(), false, 'main must stay open after its native close accelerator');
    assert.equal(child.isDestroyed(), false);
    assert.equal(h.browser.window, child);
    assert.deepEqual(child.views, [h.view]);
    assert.equal(h.messages.length, before, 'main must not request a popout recall');
  }
});

test('stale return acknowledgement cannot close another popout', () => {
  const h = fixture(), child = h.open();
  void h.popout.recall(); h.popout.finishReturn(child.id);
  const next = h.open(); void h.popout.recall();
  assert.equal(h.popout.finishReturn(child.id).ok, false);
  assert.equal(next.isDestroyed(), false);
  h.popout.finishReturn(next.id); returned(h, next);
});

test('system directly closes child and view is reattached to main contentView', () => {
  const h = fixture(), child = h.open();
  child.destroy();
  assert.equal(h.browser.window, h.main);
  assert.deepEqual(h.main.views, [h.view]);
  assert.equal(h.contents.closed, undefined);
  assert.equal(h.messages.at(-1).channel, 'browser:popout-state');
  assert.equal(h.messages.at(-1).value.open, false);
});

test('main refresh closes popout after reattaching view to main', () => {
  const h = fixture(), child = h.open();
  h.options().beforeReload();
  returned(h, child);
});

test('main close closes popout before main detaches browser view', () => {
  const h = fixture(), child = h.open();
  h.main.close();
  assert.equal(child.isDestroyed(), true);
  assert.equal(h.browser.window, null);
  assert.equal(h.server.window, null);
  assert.equal(h.contents.closed, undefined);
  const lastAttach = h.trace.findIndex((row, index) => index > 1 && row[0] === 'add' && row[1] === h.main.id);
  const childClosed = h.trace.findIndex(row => row[0] === 'destroy' && row[1] === child.id);
  const mainClosed = h.trace.findIndex(row => row[0] === 'destroy' && row[1] === h.main.id);
  assert.ok(lastAttach >= 0 && childClosed > lastAttach && mainClosed > childClosed, JSON.stringify(h.trace));
});

test('app stop closes popout after reattaching view and before browser destruction', () => {
  const h = fixture(), child = h.open();
  h.server.stop();
  returned(h, child);
  h.browser.destroy();
  assert.equal(h.contents.closed, true);
});
