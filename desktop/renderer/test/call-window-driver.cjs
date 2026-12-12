const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { openCallScene, until, delay, PRELOAD, MAIN_WINDOW } = require('./call-window-scene.cjs');
const buildMenu = require(path.join(__dirname, '..', '..', 'main', 'buildMenu.js'));

const { dir, home, userData, output } = JSON.parse(process.argv[2]);
const steps = [];
let report = {};

const step = (name, value = true) => { steps.push({ name, value }); console.log('step ' + name); };

async function run() {
  app.setPath('home', home);
  app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.deepEqual(paths, { home, userData });
  app.on('window-all-closed', () => {});
  await app.whenReady();

  const picture = path.join(dir, 'picked.png');
  fs.writeFileSync(picture, nativeImage.createFromBuffer(Buffer.alloc(40 * 30 * 4, 0x99), { width: 40, height: 30 }).toPNG());
  const scene = await openCallScene({ ipcMain, main: new BrowserWindow({ ...MAIN_WINDOW, show: false }), dir, agentId: 'w1', mainPage: 'main/index.html', picture });
  report = Object.assign(scene.report, { paths, steps });
  const { main, callWindow, dialogCalls, inMain, inCall, press, cardText, callReady, setBackend } = scene;
  const menuClose = buildMenu({}, callWindow).items.find(item => item.label === '窗口').submenu.items.find(item => item.label === '关闭窗口');
  const endsWithHangUp = async (end, label) => {
    await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]') && !document.querySelector('.call-live-card')`), 'main page ready for ' + label);
    await press(inMain, '打电话');
    await callReady();
    await until(cardText, 'card before ' + label);
    const ending = callWindow.window;
    const intentsBefore = report.intents.length;
    await end(ending);
    await until(() => ending.isDestroyed(), 'call window closes on ' + label, 200);
    const cardGone = await until(async () => (await inMain(`!document.querySelector('.call-live-card')`)) && true, 'card gone after ' + label);
    return { hangUpIntent: report.intents.slice(intentsBefore).some(intent => intent.type === 'hangup'), cleared: callWindow.window === null, cardGone, mainOpen: !main.isDestroyed() };
  };

  await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]')`), 'call button');
  await press(inMain, '打电话');
  await callReady();
  await until(() => callWindow.window.isVisible(), 'call window shown');
  step('opened from the phone button', { card: await until(cardText, 'card') });

  step('drag bar', await inCall(`getComputedStyle(document.querySelector('.call-top')).webkitAppRegion`));
  const mainBounds = main.getBounds();
  callWindow.window.setPosition(mainBounds.x + mainBounds.width + 40, mainBounds.y);
  const moved = callWindow.window.getBounds();
  assert.ok(moved.x >= mainBounds.x + mainBounds.width, 'call window sits outside the main window');
  step('moved outside the main window', { main: mainBounds, call: moved, content: callWindow.window.getContentBounds() });

  await inCall(`window.__fakeCall.push({ type: 'connected', at: Date.now() - 65000 }); window.__fakeCall.push({ type: 'phase', phase: 'listen' })`);
  const listening = await until(async () => { const text = await cardText(); return text?.includes('在听') && /01:0\d/.test(text) && text; }, 'card follows listen');
  step('card follows the call', listening);

  await press(inCall, '最小化');
  await until(() => !callWindow.window.isVisible(), 'call window hidden');
  await delay(300);
  await inCall(`window.__fakeCall.push({ type: 'turn', turn: { id: 't1', side: 'me', text: '收着的时候说的话', messageId: 'm1' } }); window.__fakeCall.push({ type: 'phase', phase: 'speak' })`);
  const whileHidden = await until(async () => { const text = await cardText(); return text?.includes('在说') && text; }, 'card follows while hidden');
  assert.equal(callWindow.window.isVisible(), false);
  step('hidden call keeps going', whileHidden);

  await press(inMain, '回到通话');
  await until(() => callWindow.window.isVisible(), 'back to the call');
  const latest = await inCall(`document.querySelector('main.call').innerText`);
  assert.match(latest, /收着的时候说的话/);
  step('back to the call shows the latest', { visible: callWindow.window.isVisible(), bounds: callWindow.window.getBounds() });

  const chooseBackground = async label => {
    await press(inCall, '换背景');
    await until(() => inCall(`!!document.querySelector('[role="menu"]')`), 'background menu');
    await inCall(`(()=>{const n=[...document.querySelectorAll('[role^="menuitem"]')].find(n=>n.textContent.trim()===${JSON.stringify(label)});n.focus();n.click();})()`);
  };
  const focusOnceEnabled = async () => {
    await until(() => inCall(`!document.querySelector('button[aria-label="换背景"]').disabled`), 'background button enabled again');
    await delay(100);
    return inCall(`document.activeElement === document.body ? 'body' : document.activeElement?.getAttribute('aria-label')`);
  };
  await chooseBackground('选择图片…');
  await until(() => report.requests.some(request => request.method === 'PUT'), 'background stored');
  await until(() => inCall(`document.querySelector('main.call').classList.contains('on-photo')`), 'photo shown');
  step('picked a background', { dialog: dialogCalls, put: report.requests.filter(request => request.method === 'PUT'), focus: await focusOnceEnabled() });
  await chooseBackground('用默认背景');
  await until(() => report.requests.some(request => request.method === 'DELETE'), 'background reset');
  await until(() => inCall(`!document.querySelector('main.call').classList.contains('on-photo')`), 'default shown');
  step('default background', { focus: await focusOnceEnabled() });

  const stranger = new BrowserWindow({ width: 300, height: 200, show: false, webPreferences: { preload: path.join(PRELOAD, 'call.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await stranger.loadFile(path.join(dir, 'blank.html'));
  const strangerCalls = await stranger.webContents.executeJavaScript(`Promise.all([window.mousecrew.call.minimize(), window.mousecrew.call.info(), window.mousecrew.call.pickBackground(['png'])])`, true);
  stranger.destroy();
  const mainStranger = new BrowserWindow({ width: 300, height: 200, show: false, webPreferences: { preload: path.join(PRELOAD, 'index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await mainStranger.loadFile(path.join(dir, 'blank.html'));
  const strangerStart = await mainStranger.webContents.executeJavaScript(`Promise.all([window.mousecrew.startCall({ deviceId: 'local', agentId: 'w2', name: '别人' }), window.mousecrew.showCall()])`, true);
  mainStranger.destroy();
  assert.equal(callWindow.window.isVisible(), true);
  step('other windows are refused', { call: strangerCalls, main: strangerStart, dialogCalls: dialogCalls.length });

  const reloading = callWindow.window;
  const reloadStarted = Date.now();
  main.webContents.reload();
  await until(() => reloading.isDestroyed(), 'call window closes on reload', 200);
  step('main reload closes the call', { ms: Date.now() - reloadStarted, hangUpIntent: report.intents.some(intent => intent.type === 'hangup') });

  step('close-window shortcut hangs up', await endsWithHangUp(async window => menuClose.click({}, window, window.webContents), 'close-window shortcut'));
  step('backend restart hangs up', await endsWithHangUp(async () => { setBackend('restarting'); }, 'backend restart'));
  const startWhile = async state => {
    setBackend(state);
    const reply = await inMain(`window.mousecrew.startCall({ deviceId: 'local', agentId: 'w1', name: '示例' })`);
    await delay(300);
    assert.equal(reply.ok, false, 'no new call while the local backend is ' + state);
    assert.equal(callWindow.window, null);
    assert.equal(await cardText(), null);
    return reply.error.code;
  };
  step('no new call while the backend is away', { restarting: await startWhile('restarting'), stopped: await startWhile('stopped') });
  setBackend('ready');

  await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]') && !document.querySelector('.call-live-card')`), 'main page back without a card');
  await press(inMain, '打电话');
  await callReady();
  const closing = callWindow.window;
  const intentsBefore = report.intents.length;
  await inCall('setTimeout(() => { const end = Date.now() + 400; while (Date.now() < end); }, 0); true');
  const closeStarted = Date.now();
  main.close();
  await until(() => closing.isDestroyed() && main.isDestroyed(), 'call window closes with the main window', 200);
  step('main close closes the call', { ms: Date.now() - closeStarted, hangUpIntent: report.intents.slice(intentsBefore).some(intent => intent.type === 'hangup'), cleared: callWindow.window === null });

  report.errors = report.console.filter(entry => entry.level === 'error' || entry.level === 3);
  await scene.close();
}

run().then(() => { report.passed = true; }, error => { report.error = String(error.stack || error); console.error(error); })
  .finally(() => { fs.writeFileSync(path.join(output, 'call-window-report.json'), JSON.stringify(report, null, 2)); app.exit(report.passed ? 0 : 1); });
