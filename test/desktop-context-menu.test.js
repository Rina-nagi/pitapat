const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

const ROOT = path.join(__dirname, '..');
const MAIN = path.join(ROOT, 'desktop', 'main');

function mainProcessFile(name, overrides) {
  const electron = {
    app: { isPackaged: true, getPath: () => '/isolated', on() {}, removeListener() {} },
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 745 } }) },
    BrowserWindow: class extends EventEmitter {
      constructor(options) {
        super();
        this.id = 1;
        this.options = options;
        this.webContents = Object.assign(new EventEmitter(), {
          setWindowOpenHandler() {},
          session: { async clearCache() {}, webRequest: { onHeadersReceived() {} } },
        });
      }
      isDestroyed() { return false; }
      loadFile() {}
      getBounds() { return { x: 0, y: 0, width: 1280, height: 745 }; }
      getContentBounds() { return this.getBounds(); }
    },
    Menu: { buildFromTemplate: value => value },
    dialog: {},
  };
  const context = {
    URL, Promise, Number, Boolean, String, Object, console, clearTimeout, setTimeout, queueMicrotask,
    process: { env: {}, platform: process.platform }, __dirname: MAIN, module: { exports: {} },
    require: specifier => (specifier === 'electron' ? electron : Object.hasOwn(overrides, specifier)
      ? overrides[specifier]
      : require(specifier.startsWith('.') ? path.join(MAIN, specifier) : specifier)),
  };
  vm.runInNewContext(fs.readFileSync(path.join(MAIN, name), 'utf8'), context);
  return context.module.exports;
}

test('product code attaches the context menu to the main window and to the browser view', () => {
  const attached = [];
  const attachContextMenu = contents => attached.push(contents);
  const createMainWindow = mainProcessFile('createMainWindow.js', {
    './contextMenu': attachContextMenu,
    './MainWindowRecovery': class { dispose() {} },
  });
  const window = createMainWindow({
    port: 0, onLoaded() {}, onClosed() {}, beforeReload() {}, isStopping: () => false,
    browserPopout: { openOptions: () => ({ action: 'deny' }), closeNow() {} },
  });
  assert.deepEqual(attached, [window.webContents]);

  const viewContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler() {}, debugger: { isAttached: () => false },
    isDestroyed: () => false, getURL: () => '', getTitle: () => '',
    navigationHistory: { canGoBack: () => false },
  });
  const view = { webContents: viewContents, bounds: null, visible: false, setBounds() {}, setVisible() {} };
  const BrowserController = mainProcessFile('BrowserController.js', { './contextMenu': attachContextMenu });
  const controller = new BrowserController({ createView: () => view, onState() {} });
  const host = { contentView: { addChildView() {}, removeChildView() {} }, isDestroyed: () => false };
  controller.attachWindow(host);
  controller.show();
  controller.setBounds({ x: 0, y: 0, width: 400, height: 300 });
  assert.deepEqual(attached.slice(1), [viewContents]);
});

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/page.css"></head><body>
<input id="input" value="">
<p id="text">selectable words here for copying</p>
<div id="blank"></div>
<div id="own">page own menu area</div>
<script src="/page.js"></script>
</body></html>`;

const PAGE_CSS = `html,body{margin:0;padding:0;height:100%;font:16px/1.4 sans-serif}
#input{position:absolute;left:20px;top:20px;width:320px;height:32px}
#text{position:absolute;left:20px;top:80px;width:320px}
#blank{position:absolute;left:20px;top:140px;width:320px;height:40px}
#own{position:absolute;left:20px;top:200px;width:320px;height:40px;background:#eee}`;

const PAGE_JS = `document.getElementById('own').addEventListener('contextmenu', event => {
  event.preventDefault();
  window.ownMenuSeen = (window.ownMenuSeen || 0) + 1;
});`;

const DRIVER = String.raw`
const { app, WebContentsView, Menu } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const dir = __dirname;
// 别的测试的窗口整个盖住这扇时，Chromium 把页面当成看不见：不画，画出第一帧之前注入的点击全被丢掉。
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
for (const name of ['home', 'user-data']) fs.mkdirSync(path.join(dir, name), { recursive: true });
app.setPath('home', path.join(dir, 'home'));
app.setPath('userData', path.join(dir, 'user-data'));

const MAIN = path.join(ROOT, 'desktop', 'main');
const createMainWindow = require(path.join(MAIN, 'createMainWindow.js'));
const BrowserController = require(path.join(MAIN, 'BrowserController.js'));
const BrowserPopout = require(path.join(MAIN, 'BrowserPopout.js'));

const popped = [];
Menu.prototype.popup = function popup(options) {
  popped.push({
    windowId: options && options.window ? options.window.id : null,
    items: this.items.map(item => ({ role: item.role, label: item.label, enabled: item.enabled })),
  });
};

const files = {
  '/': ['page.html', 'text/html; charset=utf-8'],
  '/page.css': ['page.css', 'text/css; charset=utf-8'],
  '/page.js': ['page.js', 'text/javascript; charset=utf-8'],
};
const POINTS = { input: { x: 60, y: 36 }, text: { x: 80, y: 105 }, blank: { x: 100, y: 160 }, own: { x: 100, y: 215 } };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const FRAME_WAIT = process.platform === 'win32' ? 2500 : 1000;
const painted = "document.visibilityState === 'visible' && new Promise(resolve => { const timer = setTimeout(() => resolve(false), " + FRAME_WAIT + "); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(true); })); })";

async function waitPainted(contents) {
  const deadline = Date.now() + (process.platform === 'win32' ? 15000 : 8000);
  while (Date.now() < deadline) {
    if (await contents.executeJavaScript(painted)) return true;
    await delay(100);
  }
  return false;
}

async function leftClick(contents, point) {
  const debuggerClient = contents.debugger;
  if (!debuggerClient.isAttached()) debuggerClient.attach('1.3');
  const at = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
  await debuggerClient.sendCommand('Input.dispatchMouseEvent', { ...at, type: 'mousePressed', buttons: 1 });
  await debuggerClient.sendCommand('Input.dispatchMouseEvent', { ...at, type: 'mouseReleased', buttons: 0 });
}

async function insertText(contents, text) {
  const debuggerClient = contents.debugger;
  if (!debuggerClient.isAttached()) debuggerClient.attach('1.3');
  await debuggerClient.sendCommand('Input.insertText', { text });
}

async function selectAllInField(contents) {
  const debuggerClient = contents.debugger;
  if (!debuggerClient.isAttached()) debuggerClient.attach('1.3');
  await debuggerClient.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4, commands: ['selectAll'] });
  await debuggerClient.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4 });
}

async function rightClick(contents, point) {
  const debuggerClient = contents.debugger;
  if (!debuggerClient.isAttached()) debuggerClient.attach('1.3');
  const at = { x: point.x, y: point.y, button: 'right', clickCount: 1 };
  await debuggerClient.sendCommand('Input.dispatchMouseEvent', { ...at, type: 'mousePressed', buttons: 2 });
  await debuggerClient.sendCommand('Input.dispatchMouseEvent', { ...at, type: 'mouseReleased', buttons: 0 });
}

async function clickAndCollect(contents, point) {
  const before = popped.length;
  let params = null;
  const watcher = (_event, value) => { params = value; };
  contents.on('context-menu', watcher);
  await rightClick(contents, point);
  const deadline = Date.now() + (process.platform === 'win32' ? 8000 : 3000);
  while (popped.length === before && Date.now() < deadline) await delay(50);
  await delay(process.platform === 'win32' ? 400 : 120);
  contents.removeListener('context-menu', watcher);
  return {
    menu: popped.length > before ? popped.slice(before) : [],
    flags: params ? { isEditable: params.isEditable, selectionText: params.selectionText, editFlags: params.editFlags } : null,
  };
}

const selectText = "(() => { const node = document.getElementById('text'); const range = document.createRange(); range.selectNodeContents(node); const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); return selection.toString(); })()";
const selectInsideInput = "(() => { const node = document.getElementById('input'); node.value = 'abcdefghijklmnopqrstuvwxyz'; node.focus(); node.setSelectionRange(0, 12); return node.value; })()";
const emptyInput = "(() => { const node = document.getElementById('input'); node.focus(); node.value = ''; return node.value; })()";

async function round(contents, label, report, hostWindow) {
  // Windows 上注入的点击改不了 OS 前台：先让这扇窗真激活，右键才会进系统的 WM_CONTEXTMENU 那条路。
  if (process.platform === 'win32' && hostWindow && !hostWindow.isDestroyed()) {
    hostWindow.show();
    hostWindow.focus();
    await delay(400);
  }
  contents.focus();
  await delay(200);
  report[label + ':painted'] = await waitPainted(contents);
  report[label + ':hostFocused'] = hostWindow ? hostWindow.isFocused() : null;
  report[label + ':documentHasFocus'] = await contents.executeJavaScript('document.hasFocus()');
  // 先在输入框里点一下（真实用户也先点进去再右键）；Windows 上第一下点击会被「点一下激活窗口」吃掉。
  await leftClick(contents, POINTS.input);
  await delay(300);
  await contents.executeJavaScript(emptyInput);
  for (const [key, prepare] of [['input-empty', emptyInput], ['input-selection', selectInsideInput]]) {
    // 只记不判：JS 聚焦后直接右键（第 1、2 轮 Windows 上这一步主进程一次事件都没收到）
    await contents.executeJavaScript(prepare);
    report[label + ':' + key + ':direct'] = await clickAndCollect(contents, POINTS.input);
    console.log('CASE ' + label + ':' + key + ':direct ' + JSON.stringify(report[label + ':' + key + ':direct']));
    // 断言用的是用户真会走的这一步：点空白 → 点进输入框 → （打字、全选）→ 右键；
    // 中间不再用 JS 动焦点和选区（诊断轮里这样打，Windows 上每一格都在 2～7ms 内收到）。
    await contents.executeJavaScript(emptyInput);
    await leftClick(contents, POINTS.blank);
    await delay(150);
    await leftClick(contents, POINTS.input);
    await delay(150);
    if (key === 'input-selection') {
      await insertText(contents, 'abcdefghijklmnopqrstuvwxyz');
      await selectAllInField(contents);
      await delay(150);
    }
    report[label + ':' + key] = await clickAndCollect(contents, POINTS.input);
    console.log('CASE ' + label + ':' + key + ' ' + JSON.stringify(report[label + ':' + key]));
    if (!report[label + ':' + key].menu.length) {
      await delay(500);
      report[label + ':' + key + ':retry'] = await clickAndCollect(contents, POINTS.input);
      console.log('CASE ' + label + ':' + key + ':retry ' + JSON.stringify(report[label + ':' + key + ':retry']));
    }
  }
  await contents.executeJavaScript(selectText);
  report[label + ':text'] = await clickAndCollect(contents, POINTS.text);
  console.log('CASE ' + label + ':text ' + JSON.stringify(report[label + ':text']));
  report[label + ':blank'] = await clickAndCollect(contents, POINTS.blank);
  console.log('CASE ' + label + ':blank ' + JSON.stringify(report[label + ':blank']));
  await contents.executeJavaScript('window.ownMenuSeen = 0');
  report[label + ':own'] = await clickAndCollect(contents, POINTS.own);
  report[label + ':ownSeen'] = await contents.executeJavaScript('window.ownMenuSeen');
  console.log('CASE ' + label + ':own ' + JSON.stringify(report[label + ':own']) + ' ownSeen=' + report[label + ':ownSeen']);
}

const uncaught = [];
process.on('uncaughtException', error => uncaught.push(String(error && error.stack)));

app.whenReady().then(async () => {
  const report = { platform: process.platform, uncaught };
  let popoutWindow = null;
  try {
    const server = http.createServer((request, response) => {
      const entry = files[request.url] || files['/'];
      response.writeHead(200, { 'Content-Type': entry[1] });
      fs.createReadStream(path.join(dir, entry[0])).pipe(response);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    server.unref();
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    process.env.MOUSECREW_RENDERER_URL = url;

    const controller = new BrowserController({ createView: options => new WebContentsView(options), onState() {} });
    const popout = new BrowserPopout({
      browserController: controller,
      onState() {},
      onReturn: value => { popout.finishReturn(value.id); },
    });
    const mainWindow = createMainWindow({
      port: 0, browserPopout: popout, onLoaded() {}, onClosed() {}, beforeReload() {}, isStopping: () => false, boundsFile: path.join(app.getPath('userData'), 'main-window-bounds.json'),
    });
    popout.attachMainWindow(mainWindow);
    controller.attachWindow(mainWindow);
    mainWindow.showInactive();
    for (let index = 0; index < 150 && mainWindow.webContents.isLoading(); index += 1) await delay(100);
    await delay(400);
    report.mainWindowId = mainWindow.id;
    await round(mainWindow.webContents, 'main', report, mainWindow);

    controller.show();
    controller.setBounds({ x: 0, y: 0, width: 640, height: 480 });
    await controller.navigate(url);
    mainWindow.showInactive();
    mainWindow.webContents.focus();
    await delay(400);
    await round(controller.view.webContents, 'view', report, mainWindow);
    report.viewHostWindowId = controller.window ? controller.window.id : null;

    await mainWindow.webContents.executeJavaScript("(() => { window.open('about:blank', 'mousecrew-browser-popout'); return true; })()");
    for (let index = 0; index < 100 && !popout.window; index += 1) await delay(50);
    popoutWindow = popout.window;
    report.popoutWindowId = popoutWindow ? popoutWindow.id : null;
    if (process.platform === 'win32' && popoutWindow) popoutWindow.showInactive();
    await delay(500);
    report.viewHostAfterPopout = controller.window ? controller.window.id : null;
    // 挪进浮窗时浏览区先藏着，产品里由界面再显示、给尺寸；照着做，不靠上一轮留下的那一帧。
    controller.show();
    controller.setBounds({ x: 0, y: 0, width: 640, height: 480 });
    await round(controller.view.webContents, 'popout', report, popoutWindow);

    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ pass: true, report }));
  } catch (error) {
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ pass: false, error: String(error && error.stack), report }));
  } finally {
    if (popoutWindow && !popoutWindow.isDestroyed()) popoutWindow.destroy();
    app.quit();
  }
});
`;

test('desktop context menu hands cut/copy/paste/select-all and selection copy to the system', async t => {
  if (process.platform === 'linux') return t.skip('Linux desktop is out of scope: the desktop dependencies carry no Electron binary, so there is no Electron to start');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-context-menu-'));
  try {
    const { testElectron, testElectronEnv } = await import('../desktop/renderer/test/test-electron.mjs');
    fs.writeFileSync(path.join(dir, 'page.html'), PAGE);
    fs.writeFileSync(path.join(dir, 'page.css'), PAGE_CSS);
    fs.writeFileSync(path.join(dir, 'page.js'), PAGE_JS);
    fs.writeFileSync(path.join(dir, 'driver.cjs'), `const ROOT = ${JSON.stringify(ROOT)};\n${DRIVER}`);
    fs.mkdirSync(path.join(dir, 'outer-home'), { recursive: true });
    const env = testElectronEnv({ home: path.join(dir, 'outer-home') });
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { env, encoding: 'utf8', timeout: 120000 });
    assert.equal(result.error, undefined, String(result.error) + (result.stderr || ''));
    console.log(result.stdout);
    const outcome = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(outcome.pass, true, JSON.stringify(outcome).slice(0, 3000));
    const { report } = outcome;
    assert.equal(result.status, 0, String(result.stderr).slice(-1500));
    assert.deepEqual(report.uncaught, [], JSON.stringify(report.uncaught));

    const four = [
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' },
      { role: 'selectall', label: '全选' },
    ];
    for (const where of ['main', 'view', 'popout']) {
      const host = where === 'main' ? report.mainWindowId : where === 'view' ? report.viewHostWindowId : report.popoutWindowId;
      await t.test(`${where}: typing fields get the four system items, unusable ones greyed`, () => {
        for (const key of ['input-empty', 'input-selection']) {
          const { menu, flags } = report[where + ':' + key];
          assert.equal(menu.length, 1, where + ':' + key + ' painted=' + report[where + ':painted'] + ' ' + JSON.stringify(report[where + ':' + key]));
          assert.deepEqual(menu[0].items.map(({ role, label }) => ({ role, label })), four);
          assert.equal(menu[0].windowId, host, where + ':' + key + ' popup window');
          assert.equal(flags.isEditable, true);
          if (key === 'input-empty') {
            assert.equal(menu[0].items[0].enabled, false, 'cut without a selection');
            assert.equal(menu[0].items[1].enabled, false, 'copy without a selection');
          } else {
            assert.equal(menu[0].items[0].enabled, true, 'cut with a selection');
            assert.equal(menu[0].items[1].enabled, true, 'copy with a selection');
          }
        }
      });
      await t.test(`${where}: a selection outside a field gets only copy`, () => {
        const { menu, flags } = report[where + ':text'];
        assert.equal(menu.length, 1, JSON.stringify(report[where + ':text']));
        assert.deepEqual(menu[0].items, [{ role: 'copy', label: '复制', enabled: true }]);
        assert.equal(menu[0].items[0].role, 'copy');
        assert.equal(menu[0].windowId, host);
        assert.equal(flags.isEditable, false);
        assert.ok(flags.selectionText.length > 0);
      });
      await t.test(`${where}: empty space and a page-owned menu leave the native menu away`, () => {
        assert.deepEqual(report[where + ':blank'].menu, [], JSON.stringify(report[where + ':blank']));
        assert.deepEqual(report[where + ':own'].menu, [], JSON.stringify(report[where + ':own']));
        assert.equal(report[where + ':ownSeen'], 1, 'the page really handled its own right-click');
      });
    }
    await t.test('the browser view stays on the popout window while it is popped out', () => {
      assert.equal(report.viewHostAfterPopout, report.popoutWindowId);
      assert.notEqual(report.popoutWindowId, report.mainWindowId);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});