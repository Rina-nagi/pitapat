const { app, BrowserWindow, ipcMain, screen } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { openCallScene, until, delay, PRELOAD, MAIN_WINDOW } = require('./call-window-scene.cjs');

const MAIN = path.join(__dirname, '..', '..', 'main');
const CallCapsule = require(path.join(MAIN, 'CallCapsule.js'));
const CallMini = require(path.join(MAIN, 'CallMini.js'));
const { windowHandle, topWindowsAt } = require('./window-at-point.cjs');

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

  let capsule = null;
  const mini = new CallMini({ app, focusedWindow: () => BrowserWindow.getFocusedWindow(), openNotch: () => null, openCapsule: (mainWindow, handlers) => {
    capsule = new CallCapsule({ mainWindow, page: 'capsule/index.html', ...handlers });
    capsule.window.webContents.on('console-message', (event, level, legacyMessage) => report.console.push({ window: 'capsule', level: event.level ?? level, message: event.message ?? legacyMessage }));
    return capsule;
  } });
  const scene = await openCallScene({ ipcMain, main: new BrowserWindow({ ...MAIN_WINDOW, show: false }), dir, agentId: 'w1', mainPage: 'main/index.html', picture: path.join(dir, 'unused.png'), mini });
  report = Object.assign(scene.report, { paths, steps });
  const { main, callWindow, inMain, inCall, press, callReady } = scene;
  const inCapsule = code => capsule.window.webContents.executeJavaScript(code, true);
  const capsuleText = () => inCapsule(`document.querySelector('.call-capsule')?.innerText ?? null`);
  const capsuleBox = () => inCapsule(`(() => { const r = document.querySelector('.call-capsule').getBoundingClientRect(); return { width: Math.ceil(r.width), height: Math.ceil(r.height) }; })()`);
  const settled = async () => {
    const box = await capsuleBox();
    const { width, height } = capsule.window.getContentBounds();
    return width === box.width && height >= box.height;
  };
  const clicksLandOn = async () => {
    if (process.platform !== 'win32') return null;
    const box = await capsuleBox(), content = capsule.window.getContentBounds();
    const points = { middle: { x: box.width / 2, y: box.height / 2 }, bottom: { x: box.width / 2, y: box.height - 4 } };
    if (content.height > box.height) points.below = { x: box.width / 2, y: box.height + (content.height - box.height) / 2 };
    const found = topWindowsAt(Object.values(points).map(({ x, y }) => screen.dipToScreenPoint({ x: content.x + Math.round(x), y: content.y + Math.floor(y) })));
    const own = windowHandle(capsule.window);
    return { extra: content.height - box.height, ...Object.fromEntries(Object.keys(points).map((key, i) => [key, found[i] === own ? 'capsule' : 'other'])) };
  };
  const shot = async name => {
    await until(settled, 'capsule window is as wide as its content and at least as tall before ' + name);
    fs.writeFileSync(path.join(output, `capsule-${name}.png`), (await capsule.window.webContents.capturePage()).toPNG());
  };
  const rectOf = selector => inCapsule(`(() => { const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return r && { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
  const mouse = (type, { x, y }, extra = {}) => {
    const { x: left, y: top } = capsule.window.getContentBounds();
    capsule.window.webContents.sendInputEvent({ type, x, y, globalX: left + x, globalY: top + y, ...extra });
  };
  const click = async selector => {
    const at = await until(() => rectOf(selector), 'capsule target ' + selector);
    mouse('mouseMove', at);
    mouse('mouseDown', at, { button: 'left', clickCount: 1 });
    mouse('mouseUp', at, { button: 'left', clickCount: 1 });
  };
  const hover = async () => {
    mouse('mouseMove', await until(() => rectOf('.call-capsule-head'), 'capsule head'));
    await until(() => inCapsule(`!!document.querySelector('.call-capsule.open .call-capsule-buttons')`), 'capsule opens on hover');
  };
  const showsByRule = () => capsule.window.isVisible() === (!callWindow.window.isVisible() || !BrowserWindow.getFocusedWindow());

  await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]')`), 'call button');
  await press(inMain, '打电话');
  await callReady();
  await until(() => capsule && !capsule.window.webContents.isLoading(), 'capsule window');
  step('capsule window', { alwaysOnTop: capsule.window.isAlwaysOnTop(), focusable: capsule.window.isFocusable(), resizable: capsule.window.isResizable() });

  await inCall(`window.__fakeCall.push({ type: 'connected', at: Date.now() - 65000 }); window.__fakeCall.push({ type: 'phase', phase: 'listen' })`);
  await press(inCall, '最小化');
  await until(() => !callWindow.window.isVisible() && capsule.window.isVisible(), 'capsule shows when the call window is minimized');
  const listening = await until(async () => { const text = await capsuleText(); return text?.includes('在听') && /01:0\d/.test(text) && text; }, 'capsule follows the call');
  const area = screen.getPrimaryDisplay().workArea, bounds = capsule.window.getBounds();
  await shot('listening');
  step('minimized shows the capsule', { text: listening, bounds, area, focused: capsule.window.isFocused(), callFocused: callWindow.window.isFocused(), clicks: await clicksLandOn() });

  const asked = '外面是不是下雨了';
  await inCall(`window.__fakeCall.push({ type: 'turn', turn: { id: 'q1', side: 'me', text: ${JSON.stringify(asked)}, messageId: 'mq1' } }); window.__fakeCall.push({ type: 'phase', phase: 'speak' })`);
  const starting = await until(async () => { const text = await capsuleText(); return text?.includes('在说') && text; }, 'capsule follows the mouse starting to speak');
  step('mouse starts speaking before its caption', { text: starting, ring: await inCapsule(`!!document.querySelector('.call-capsule-ring')`), saying: await inCapsule(`!!document.querySelector('.call-capsule.saying')`), asked });

  const said = '今天外面下了好大的雨，楼下的猫一直趴在窗台上，我在窗边陪它们听了一下午';
  await inCall(`window.__fakeCall.push({ type: 'turn', turn: { id: 'm1', side: 'mouse', text: ${JSON.stringify(said)}, messageId: 'mm1' } })`);
  const saying = await until(async () => (await inCapsule(`!!document.querySelector('.call-capsule.saying .call-capsule-ring')`)) && capsuleText(), 'capsule grows the caption');
  await shot('saying');
  const inside = await inCapsule(`(() => { const box = document.querySelector('.call-capsule').getBoundingClientRect(); return ['.call-capsule-caption', '.call-capsule-time'].every(selector => { const r = document.querySelector(selector).getBoundingClientRect(); return r.width > 0 && r.left >= box.left && r.right <= box.right; }); })()`);
  step('mouse speaking grows a caption', { text: saying, ring: true, inside });

  const coded = '看这里：\n```js\nconst rain = true;\n```\n就这一行。';
  await inCall(`window.__fakeCall.push({ type: 'turn', turn: { id: 'm1', side: 'mouse', text: ${JSON.stringify(coded)}, messageId: 'mm1', spokenTo: ${coded.indexOf('```')} } })`);
  const codeCaption = await until(async () => { const text = await capsuleText(); return text?.includes('就这一行') && text; }, 'capsule caption follows a reply with a code block');
  await shot('saying-code');
  step('a code block in the caption reads as the screen line', { text: codeCaption, unsaid: await inCapsule(`document.querySelector('.call-capsule-unsaid')?.textContent ?? ''`) });

  await hover();
  await shot('open');
  step('hover opens the buttons', { text: await capsuleText(), buttons: await inCapsule(`[...document.querySelectorAll('.call-capsule button')].map(b => b.getAttribute('aria-label'))`), clicks: await clicksLandOn() });

  await click('.call-capsule button[aria-label="静音"]');
  const muted = await until(() => inCall(`document.querySelector('button[aria-label="静音"]')?.getAttribute('aria-pressed') === 'true'`), 'call window state turns muted');
  await until(() => inCapsule(`document.querySelector('.call-capsule button[aria-label="静音"]')?.getAttribute('aria-pressed') === 'true'`), 'capsule follows muted');
  step('mute from the capsule changes the call window', { callMuted: muted, intents: report.intents.filter(intent => intent.type === 'mute') });

  const before = capsule.window.getBounds();
  const grip = await until(() => rectOf('.call-capsule-head'), 'capsule head');
  const start = { x: grip.x - 60, y: grip.y };
  mouse('mouseMove', start);
  mouse('mouseDown', start, { button: 'left', clickCount: 1 });
  for (let i = 1; i <= 4; i++) mouse('mouseMove', { x: start.x + 10 * i, y: start.y + 6 * i }, { modifiers: ['leftButtonDown'] });
  mouse('mouseUp', { x: start.x + 40, y: start.y + 24 }, { button: 'left', clickCount: 1 });
  const moved = await until(() => { const now = capsule.window.getBounds(); return (now.x !== before.x || now.y !== before.y) && now; }, 'capsule dragged');
  step('drag moves the capsule', { before, after: moved });

  await hover();
  await click('.call-capsule button[aria-label="打开通话窗口"]');
  await until(() => callWindow.window.isVisible(), 'open brings the call window back');
  await until(showsByRule, 'capsule follows focus after open');
  step('open brings the call window back', { callVisible: callWindow.window.isVisible(), capsuleVisible: capsule.window.isVisible(), focused: Boolean(BrowserWindow.getFocusedWindow()), byRule: showsByRule() });

  const stranger = new BrowserWindow({ width: 300, height: 200, show: false, webPreferences: { preload: path.join(PRELOAD, 'callCapsule.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await stranger.loadFile(path.join(dir, 'blank.html'));
  const strangerGet = await stranger.webContents.executeJavaScript(`window.mousecrew.capsule.get().then(() => 'answered', error => 'refused')`, true);
  const pressesBefore = report.intents.length;
  await stranger.webContents.executeJavaScript(`window.mousecrew.capsule.press('hangup'); true`, true);
  await delay(300);
  stranger.destroy();
  assert.ok(callWindow.window && !callWindow.window.isDestroyed());
  step('other windows are refused', { get: strangerGet, pressesTaken: report.intents.length - pressesBefore });

  await press(inCall, '最小化');
  await until(() => capsule.window.isVisible(), 'capsule back after minimize');
  const ending = capsule.window;
  await hover();
  await click('.call-capsule button[aria-label="挂断"]');
  await until(() => callWindow.window === null && ending.isDestroyed(), 'hang up closes the call and the capsule');
  step('hang up from the capsule', { hangUpIntent: report.intents.some(intent => intent.type === 'hangup'), cleared: callWindow.window === null, capsuleGone: ending.isDestroyed() });

  await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]') && !document.querySelector('.call-live-card')`), 'main page ready again');
  await press(inMain, '打电话');
  await callReady();
  await until(() => capsule && capsule.window !== ending && !capsule.window.isDestroyed(), 'new capsule');
  const closing = capsule.window;
  main.close();
  await until(() => closing.isDestroyed() && main.isDestroyed(), 'main close closes the capsule', 200);
  step('main close closes the capsule', { capsuleGone: closing.isDestroyed(), cleared: callWindow.window === null });

  report.errors = report.console.filter(entry => entry.level === 'error' || entry.level === 3);
  await scene.close();
}

run().then(() => { report.passed = true; }, error => { report.error = String(error.stack || error); console.error(error); })
  .finally(() => { fs.writeFileSync(path.join(output, 'call-capsule-report.json'), JSON.stringify(report, null, 2)); app.exit(report.passed ? 0 : 1); });
