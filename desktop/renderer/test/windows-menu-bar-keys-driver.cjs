// 在真 Electron 里跑真的 buildMenu / createMainWindow / BrowserPopout / BrowserController：
// 这张单量的是 Windows 上每扇窗顶上的菜单栏和菜单快捷键，不是页面里的东西。
// 主窗口的页面是进程里现起的一小份 http 探针页：界面 dist 的构建产物不在界面测试这一段的前置里，
// 后台不参与。哪样真、哪样假写在施工图和交付里。
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, Menu, WebContentsView, webContents } = require('electron');

const MAIN = path.join(__dirname, '..', '..', 'main');
const buildMenu = require(path.join(MAIN, 'buildMenu.js'));
const createMainWindow = require(path.join(MAIN, 'createMainWindow.js'));
const BrowserPopout = require(path.join(MAIN, 'BrowserPopout.js'));
const BrowserController = require(path.join(MAIN, 'BrowserController.js'));
const CallWindow = require(path.join(MAIN, 'CallWindow.js'));
const config = JSON.parse(process.argv[2]);

function line(tag, value) {
  console.log(tag + ' ' + JSON.stringify(value));
}

// 退出那几行必须同步写：console.log 走管道是异步的，进程一退就被丢掉，
// 读的那头只看到半截输出。
function syncLine(tag, value) {
  fs.writeSync(1, tag + ' ' + JSON.stringify(value) + '\n');
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(predicate, { interval = 50, tries = 100 } = {}) {
  for (let index = 0; index < tries; index += 1) {
    if (await predicate()) return true;
    await sleep(interval);
  }
  return false;
}

// Electron 会把主进程里没接住的错误变成弹框等人点；那台机器上没人在旁边点。
// 记下来交给用例断言，别留在她屏幕上。
const uncaught = [];
process.on('uncaughtException', error => { uncaught.push(String((error && error.stack) || error)); });
process.on('unhandledRejection', error => { uncaught.push(String((error && error.stack) || error)); });

app.setPath('home', config.home);
app.setPath('userData', config.userData);
const prep = {
  home: app.getPath('home'),
  userData: app.getPath('userData'),
  envNames: Object.keys(process.env).sort(),
};

// 窗口出来那一刻的状态就记下来：弹出窗「⛔ 先露一下再收」靠这一读。
const created = [];
const closed = [];
app.on('browser-window-created', (event, window) => {
  created.push({ id: window.id, menuBarVisible: window.isMenuBarVisible(), menuBarAutoHide: window.isMenuBarAutoHide() });
  window.on('closed', () => closed.push(window.id));
});

function menuBar(window) {
  return { visible: window.isMenuBarVisible(), autoHide: window.isMenuBarAutoHide() };
}

function key(contents, keyCode, modifiers = []) {
  contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
}

function windowsLeft() {
  return BrowserWindow.getAllWindows().filter(window => !window.isDestroyed()).map(window => window.id);
}

function pageState(window) {
  return window.webContents.executeJavaScript(`(() => {
    const area = document.querySelector('textarea');
    return { value: area.value, selectionStart: area.selectionStart, selectionEnd: area.selectionEnd, events: window.__events || [] };
  })()`);
}

async function type(window, text) {
  for (const character of text) {
    window.webContents.sendInputEvent({ type: 'char', keyCode: character });
    await sleep(40);
  }
}

let popout = null;
let mainWindow = null;

async function openPopout() {
  await mainWindow.webContents.executeJavaScript("(() => { window.open('about:blank', 'mousecrew-browser-popout'); return true; })()");
  const opened = await until(() => popout.window && !popout.window.isDestroyed(), { interval: 25, tries: 200 });
  if (!opened) throw new Error('the popout window never opened');
  const window = popout.window;
  await window.loadFile(config.page);
  return window;
}

async function focusWindow(window) {
  window.show();
  window.focus();
  const focused = await until(() => BrowserWindow.getFocusedWindow() === window, { interval: 50, tries: 100 });
  window.webContents.focus();
  return focused;
}

async function report(payload) {
  line('REPORT', payload);
  app.exit(0);
}

async function run() {
  await app.whenReady();
  const html = fs.readFileSync(config.page);
  const pageServer = http.createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise(resolve => pageServer.listen(0, '127.0.0.1', resolve));
  pageServer.unref();
  // 主窗口的加载地址走产品自己的开发分支，页面才不是一次注定失败的 file:// 加载
  // （加载失败会弹恢复框，那会留在这台机器的屏幕上）。
  process.env.MOUSECREW_RENDERER_URL = `http://127.0.0.1:${pageServer.address().port}`;

  const controller = new BrowserController({
    createView: options => new WebContentsView(options),
    onState: () => {},
  });
  popout = new BrowserPopout({
    browserController: controller,
    onState: () => {},
    onReturn: value => { popout.finishReturn(value.id); },
  });
  const popoutTrace = [];
  for (const name of ['recall', 'restoreBrowser', 'finishReturn', 'closeNow']) {
    const method = popout[name];
    if (typeof method !== 'function') continue;
    popout[name] = function (...args) { popoutTrace.push({ call: name, at: Date.now() }); return method.apply(this, args); };
  }
  const server = { browserPopout: popout, reloadWindow() {}, statuses: async () => ({}), restart() {} };
  // 菜单栏那次点击是在 Electron 原生那层接的，页面上、驱动里都看不见它到底有没有被调到。
  // 把「关闭窗口」那一条的 click 包一层只记一下，看 Ctrl+W 红的时候是根本没走到菜单，
  // 还是走了、传进来的窗不对（或者传对了但没关成）。
  const applicationMenu = buildMenu(server, new CallWindow({ mini: { onPress() {}, start() {}, update() {}, avatar() {}, stop() {} } }));
  const closeItem = applicationMenu.items.find(item => item.label === '窗口')?.submenu?.items.find(item => item.label === '关闭窗口');
  const menuClicks = [];
  if (closeItem) {
    const close = closeItem.click;
    closeItem.click = (item, window, event) => {
      menuClicks.push({ windowId: window ? window.id : null, popoutOpen: popout.getState().open });
      return close(item, window, event);
    };
  }
  Menu.setApplicationMenu(applicationMenu);

  mainWindow = createMainWindow({
    port: 0, browserPopout: popout, onLoaded: window => window.show(), onClosed() {}, beforeReload() {}, isStopping: () => false,
  });
  popout.attachMainWindow(mainWindow);
  controller.attachWindow(mainWindow);

  const ready = await until(() => !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading() && mainWindow.isVisible(), { interval: 100, tries: 100 });
  if (!ready) throw new Error('the main window never finished loading');

  const outcome = { case: config.case, prep, created, closed, extra: {}, uncaught };
  const setupUncaught = uncaught.splice(0);
  outcome.setupUncaught = setupUncaught;

  if (config.case === 'main-menu-hidden') {
    outcome.extra.mainCreated = created.find(row => row.id === mainWindow.id);
    outcome.extra.mainNow = menuBar(mainWindow);
  } else if (config.case === 'alt-shows-menu') {
    const before = menuBar(mainWindow);
    key(mainWindow.webContents, 'Alt', ['alt']);
    const samples = [];
    for (let index = 0; index < 40; index += 1) {
      samples.push(menuBar(mainWindow));
      if (samples[samples.length - 1].visible) break;
      await sleep(75);
    }
    outcome.extra = { before, samples, after: menuBar(mainWindow) };
  } else if (config.case === 'popout-menu-hidden') {
    const child = await openPopout();
    const snapshot = created.find(row => row.id === child.id);
    const samples = [];
    for (let index = 0; index < 20; index += 1) {
      samples.push(menuBar(child));
      await sleep(50);
    }
    outcome.extra = { popoutCreated: snapshot, samples, popoutNow: menuBar(child) };
  } else if (config.case === 'popout-ctrl-w') {
    const child = await openPopout();
    const focusedBefore = await focusWindow(child);
    key(child.webContents, 'w', ['control']);
    const returned = await until(() => !popout.getState().open, { interval: 50, tries: 100 });
    outcome.extra = {
      focusedBefore,
      returned,
      mainAlive: !mainWindow.isDestroyed(),
      viewBackOnMain: controller.window === mainWindow,
      windowsLeft: windowsLeft(),
    };
  } else if (config.case === 'view-ctrl-w') {
    const child = await openPopout();
    controller.show();
    controller.setBounds({ x: 0, y: 0, width: 640, height: 520 });
    await controller.view.webContents.loadFile(config.page);
    const focusedBefore = await focusWindow(child);
    controller.view.webContents.focus();
    await sleep(250);
    const viewFocusedBefore = controller.view.webContents.isFocused();
    let closeSeen = false, closeEvents = 0;
    child.on('close', () => { closeSeen = true; closeEvents += 1; popoutTrace.push({ call: 'window-close-event', at: Date.now() }); });
    const childClose = child.close.bind(child), childDestroy = child.destroy.bind(child);
    child.close = (...args) => { popoutTrace.push({ call: 'window.close', at: Date.now() }); return childClose(...args); };
    child.destroy = (...args) => { popoutTrace.push({ call: 'window.destroy', at: Date.now() }); return childDestroy(...args); };
    const focusBeforeKey = { window: (BrowserWindow.getFocusedWindow() || {}).id ?? null, contents: (webContents.getFocusedWebContents() || {}).id ?? null, view: controller.view.webContents.id };
    key(controller.window.webContents, 'w', ['control']);
    const keyTarget = { window: controller.window.id, contents: controller.window.webContents.id, view: controller.view.webContents.id };
    const returned = await until(() => !popout.getState().open, { interval: 50, tries: 100 });
    const extra = {
      focusedBefore,
      viewFocusedBefore,
      returned,
      mainAlive: !mainWindow.isDestroyed(),
      viewBackOnMain: controller.window === mainWindow,
      windowsLeft: windowsLeft(),
    };
    extra.focusBeforeKey = focusBeforeKey;
    extra.keyTarget = keyTarget;
    extra.focusAfterKey = { window: (BrowserWindow.getFocusedWindow() || {}).id ?? null, contents: (webContents.getFocusedWebContents() || {}).id ?? null };
    extra.closeSeen = closeSeen;
    extra.closeEvents = closeEvents;
    extra.popoutTrace = popoutTrace;
    extra.menuClicks = menuClicks;
    if (!returned && closeItem && !child.isDestroyed()) {
      // 菜单那条路没走到；直接点一下同一个菜单项，分清楚是「菜单 click 本身关不掉窗」还是「按键没到菜单」。
      closeItem.click(closeItem, child, {});
      extra.directClickReturned = await until(() => !popout.getState().open, { interval: 50, tries: 40 });
    }
    outcome.extra = extra;
  } else if (config.case === 'main-ctrl-w') {
    const child = await openPopout();
    const focusedBefore = await focusWindow(mainWindow);
    await mainWindow.webContents.executeJavaScript("(() => { document.querySelector('textarea').focus(); return true; })()");
    await type(mainWindow, 'abc');
    const beforeValue = (await pageState(mainWindow)).value;
    key(mainWindow.webContents, 'w', ['control']);
    await sleep(600);
    outcome.extra = {
      focusedBefore,
      beforeValue,
      afterValue: (await pageState(mainWindow)).value,
      mainAlive: !mainWindow.isDestroyed(),
      popoutOpen: popout.getState().open,
      viewWithPopout: controller.window === child,
      windowsLeft: windowsLeft(),
    };
  } else if (config.case === 'edit-keys') {
    await focusWindow(mainWindow);
    await mainWindow.webContents.executeJavaScript(`(() => {
      window.__events = [];
      const area = document.querySelector('textarea');
      area.addEventListener('beforeinput', event => window.__events.push(event.inputType));
      area.focus();
      return true;
    })()`);
    // 一次一个键，键与键之间把「还在接着打字」那一步合上：撤销栈里要有 3 步，才分得出
    // 「按一次撤一格」和「菜单里的撤销角色又替她撤了一遍」。一口气打 abc 只有一步。
    for (const character of 'abc') {
      await type(mainWindow, character);
      await mainWindow.webContents.executeJavaScript(`(() => {
        const area = document.querySelector('textarea');
        area.setSelectionRange(area.value.length, area.value.length);
        return true;
      })()`);
      await sleep(120);
    }
    const typed = await pageState(mainWindow);
    const press = async keyCode => {
      await mainWindow.webContents.executeJavaScript('window.__events = []; true');
      key(mainWindow.webContents, keyCode, ['control']);
      await sleep(400);
      return pageState(mainWindow);
    };
    const undo1 = await press('z');
    const undo2 = await press('z');
    const redo1 = await press('y');
    const selected = await press('a');
    outcome.extra = { typed, undo1, undo2, redo1, selected };
  } else if (config.case === 'quit-with-popout') {
    const child = await openPopout();
    const applicationMenu = Menu.getApplicationMenu();
    const service = applicationMenu.items.find(item => item.label === '服务');
    const quitItem = service?.submenu?.items?.find(item => item.role === 'quit');
    outcome.extra = {
      serviceItems: service ? service.submenu.items.map(item => item.label || item.type) : null,
      quit: quitItem ? {
        label: quitItem.label,
        role: quitItem.role,
        accelerator: quitItem.accelerator,
        commandId: quitItem.commandId,
        last: service.submenu.items[service.submenu.items.length - 1] === quitItem,
        before: service.submenu.items[service.submenu.items.length - 2]?.type,
      } : null,
      popoutOpen: popout.getState().open,
      windowsBefore: windowsLeft(),
    };
    if (!quitItem) throw new Error('the service menu has no quit item');
    // 原生菜单点一下走的就是这条：native → commandId → _executeCommand(event, id)。
    // 「退出」在「服务」子菜单自己那份 Menu 的 commandsMap 里（子菜单是另建的一份 Menu），
    // applicationMenu 那份里没有它 —— 所以要从 submenu 上发，参数也要给对（第一个是 event）。
    line('REPORT', outcome);
    let beforeQuitWritten = false;
    app.once('before-quit', event => {
      if (beforeQuitWritten) return;
      beforeQuitWritten = true;
      syncLine('BEFORE_QUIT', { windowsLeft: windowsLeft() });
      // 先拦住这一下退出，让上面那行真到管道那头，再让它照常退。
      event.preventDefault();
      setTimeout(() => app.quit(), 100);
    });
    setTimeout(() => { syncLine('QUIT_BLOCKED', { windowsLeft: windowsLeft(), closed }); app.exit(7); }, 8000).unref();
    service.submenu._executeCommand({}, quitItem.commandId);
    return;
  }
  await report(outcome);
}

app.on('quit', () => {
  syncLine('QUIT', { windowsLeft: windowsLeft(), closed });
});

run().catch(error => {
  line('DRIVER_ERROR', { message: String((error && error.stack) || error), uncaught });
  app.exit(1);
});