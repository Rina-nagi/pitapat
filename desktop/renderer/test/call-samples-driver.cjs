const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { openCallScene, until, delay, MAIN_WINDOW } = require('./call-window-scene.cjs');
const { scenes } = require('./call-sample-scenes.cjs');
const { readPage, judge } = require('./call-sample-checks.cjs');

const { dir, home, userData, output, avatar } = JSON.parse(process.argv[2]);
const SEA = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1000 800' preserveAspectRatio='xMidYMid slice'><defs><linearGradient id='s' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#3c4a7a'/><stop offset='.45' stop-color='#c98aa0'/><stop offset='.62' stop-color='#f4c38c'/></linearGradient><linearGradient id='w' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#e8a989'/><stop offset='1' stop-color='#2e3a63'/></linearGradient><radialGradient id='g' cx='.5' cy='.62' r='.18'><stop offset='0' stop-color='#fff4d6'/><stop offset='1' stop-color='#fff4d6' stop-opacity='0'/></radialGradient></defs><rect width='1000' height='500' fill='url(#s)'/><rect y='496' width='1000' height='304' fill='url(#w)'/><circle cx='500' cy='500' r='150' fill='url(#g)'/><circle cx='500' cy='500' r='34' fill='#fff1cf'/><g stroke='#ffe2b8' stroke-opacity='.55' stroke-width='3'><path d='M380 540h240M330 580h340M420 620h160M280 660h440'/></g></svg>`;

let report = { samples: [] };

async function drawPicture() {
  const file = path.join(dir, 'sea.html'), picture = path.join(dir, 'sea.png');
  fs.writeFileSync(file, `<!doctype html><style>html,body{margin:0;height:100%}body{background:url("data:image/svg+xml,${encodeURIComponent(SEA)}") center/cover}</style>`);
  const window = new BrowserWindow({ width: 680, height: 1100, show: false });
  await window.loadFile(file);
  await delay(300);
  fs.writeFileSync(picture, (await window.webContents.capturePage()).toPNG());
  window.destroy();
  return picture;
}

function stage(scene) {
  const { callWindow, inCall, press, report: live } = scene;
  const frames = () => inCall('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const settle = async () => { await frames(); await delay(350); await frames(); };
  const cdp = () => {
    const debug = callWindow.window.webContents.debugger;
    if (!debug.isAttached()) debug.attach('1.3');
    return debug;
  };
  const centerOf = label => inCall(`(() => { const node = [...document.querySelectorAll('button')].find(n => n.getAttribute('aria-label') === ${JSON.stringify(label)} || n.textContent.trim() === ${JSON.stringify(label)}); const r = node.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const mouse = (type, point, extra = {}) => cdp().sendCommand('Input.dispatchMouseEvent', { type, ...point, ...extra });
  const key = async (name, code, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await cdp().sendCommand('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, modifiers });
  };
  const push = events => inCall(`for (const event of ${JSON.stringify(events)}) window.__fakeCall.push(event)`);
  const intentsSince = count => live.intents.slice(count);
  return { callWindow, inCall, press, settle, mouse, key, push, centerOf, intentsSince, live, cdp };
}

async function reloadCall(scene, retract) {
  const { inCall, callWindow, report: live } = scene;
  scene.backend.retract = retract;
  const before = live.requests.length;
  await inCall('window.__stale = true');
  callWindow.window.webContents.reload();
  await until(() => inCall('!window.__stale && !!window.__fakeCall && window.__fakeCall.listening() > 0 && !!document.querySelector(".call-top")').catch(() => false), 'call page reloaded');
  await until(() => {
    const reads = live.requests.slice(before).map(request => request.path);
    return reads.some(read => read.includes('rounds?from=')) && reads.some(read => read.endsWith('/call-background')) && reads.some(read => read.endsWith('/avatar'));
  }, 'reads after reload');
  await until(() => inCall(`document.querySelector('.call-face img')?.complete === true`), 'avatar drawn');
}

const acts = {
  async 'scroll-up'({ inCall, mouse }) {
    const point = await inCall(`(() => { const r = document.querySelector('.call-log').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await mouse('mouseWheel', point, { deltaX: 0, deltaY: -260 });
    await until(() => inCall(`[...document.querySelectorAll('button')].some(n => n.textContent.includes('回到最新'))`), 'jump to latest shown');
    return { slim: await inCall(`!!document.querySelector('.call-top.slim')`) };
  },
  async retract({ inCall, press }) {
    await until(() => inCall(`document.querySelector('button[aria-label="撤回最后一轮"]')?.disabled === false`), 'retract ready');
    await press(inCall, '撤回最后一轮');
    await until(() => inCall(`!!document.querySelector('dialog[open]')`), 'confirm dialog');
    return { dialog: await inCall(`document.querySelector('dialog[open]').innerText`), draft: await inCall(`document.querySelectorAll('textarea, input[type="text"]').length`) };
  },
  async 'confirm-retract'({ inCall, press, live, intentsSince }) {
    const intents = live.intents.length;
    await press(inCall, '撤回');
    await until(() => inCall(`!document.querySelector('dialog[open]') && !document.querySelector('[data-call-turn="rq"]')`), 'round removed');
    await until(() => intentsSince(intents).some(intent => intent.type === 'retracted'), 'retracted intent');
    return { posted: live.requests.filter(request => request.method === 'POST' && request.path.endsWith('/rounds/retract')).length, left: await inCall(`[...document.querySelectorAll('[data-call-turn]')].map(n => n.dataset.callTurn)`) };
  },
  async 'retract-while-speaking'({ inCall, press, push, live, intentsSince }) {
    const intents = live.intents.length, requests = live.requests.length;
    await until(() => inCall(`document.querySelector('button[aria-label="撤回最后一轮"]')?.disabled === false`), 'retract ready');
    await press(inCall, '撤回最后一轮');
    await until(() => intentsSince(intents).some(intent => intent.type === 'stop'), 'stop sent');
    await push([{ type: 'turn', turn: { id: 'ra', side: 'mouse', text: '好，我去改，端口在 vite.config.js 里……', spokenTo: '好，我去改，端口在'.length, stopped: true } }, { type: 'running', running: false }, { type: 'phase', phase: 'listen' }]);
    await until(() => inCall(`!!document.querySelector('dialog[open]')`), 'confirm dialog');
    const order = live.requests.slice(requests).map(request => `${request.method} ${request.path.split('?')[0].split('/').pop()}`);
    return { order, intents: intentsSince(intents).map(intent => intent.type) };
  },
  async 'background-menu'({ inCall, press, mouse, centerOf }) {
    await press(inCall, '换背景');
    await until(() => inCall(`!!document.querySelector('[role="menu"]')`), 'background menu');
    await mouse('mouseMoved', await centerOf('选择图片…'));
    return { items: await inCall(`[...document.querySelectorAll('[role="menu"] button')].map(n => n.textContent.trim())`) };
  },
  async 'pick-background'({ inCall, press }) {
    await press(inCall, '换背景');
    await until(() => inCall(`!!document.querySelector('[role="menu"]')`), 'background menu');
    await press(inCall, '选择图片…');
    await until(() => inCall(`document.querySelector('main.call').classList.contains('on-photo')`), 'photo shown');
    return {};
  },
};

async function controlStates({ callWindow, inCall, settle, mouse, key, push, centerOf, intentsSince, live, cdp }) {
  await cdp().sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const rect = await inCall(`(() => { const r = document.querySelector('.call-controls').getBoundingClientRect(); return { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width), height: Math.ceil(r.height) }; })()`);
  const read = () => inCall(`[...document.querySelectorAll('.call-controls button')].map(n => ({ label: n.getAttribute('aria-label'), hover: n.matches(':hover'), active: n.matches(':active'), focus: n.matches(':focus-visible'), disabled: n.disabled, pressed: n.getAttribute('aria-pressed'), background: getComputedStyle(n).backgroundColor }))`);
  const states = {};
  const shot = async name => {
    await settle();
    const file = `30-按钮-${name}.png`;
    fs.writeFileSync(path.join(output, file), (await callWindow.window.webContents.capturePage(rect)).toPNG());
    states[name] = { file, buttons: await read() };
  };
  await shot('常态');
  const mute = await centerOf('静音'), hangUp = await centerOf('挂断');
  await mouse('mouseMoved', mute);
  await shot('悬停静音');
  const intents = live.intents.length;
  await mouse('mouseMoved', hangUp);
  await mouse('mousePressed', hangUp, { button: 'left', buttons: 1, clickCount: 1 });
  await shot('按下挂断');
  await mouse('mouseMoved', { x: 2, y: 300 }, { buttons: 1 });
  await mouse('mouseReleased', { x: 2, y: 300 }, { button: 'left', buttons: 0, clickCount: 1 });
  assert.equal(intentsSince(intents).some(intent => intent.type === 'hangup'), false, 'a press dragged off the button does not hang up');
  await inCall('document.activeElement?.blur()');
  const order = [];
  for (let index = 0; index < 8; index++) {
    await key('Tab', 9);
    order.push(await inCall(`document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent.trim() || document.activeElement?.tagName`));
  }
  await inCall('document.activeElement?.blur()');
  for (let index = 0; index < 8 && await inCall(`document.activeElement?.getAttribute('aria-label')`) !== '撤回最后一轮'; index++) await key('Tab', 9);
  await shot('键盘焦点撤回');
  await inCall('document.activeElement?.blur()');
  await push([{ type: 'muted', muted: true }]);
  await shot('已静音');
  await push([{ type: 'connection', connection: { state: 'dropped', message: '连不上后台。' } }]);
  await shot('禁用');
  return { tabOrder: order, states };
}

async function openWithName(scene, name) {
  const { main, callWindow, inMain, press, callReady } = scene;
  await main.loadFile(path.join(dir, 'main/index.html'), { query: { name } });
  await until(() => callWindow.window === null, 'old call closed');
  await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]')`), 'call button');
  await press(inMain, '打电话');
  await callReady();
}

const IN_CALL = [{ type: 'connected', at: Date.now() - 192 * 1000 }, { type: 'phase', phase: 'speak' }, { type: 'turn', turn: { id: 'q1', side: 'me', text: '看一下语音那张单交了没', messageId: 'm-q1' } }, { type: 'turn', turn: { id: 'a1', side: 'mouse', text: '交了，昨晚一点多交的审，还在等审。' } }];

async function appSamples(scene) {
  const { main, callWindow, inMain, inCall, press, callReady, cardText } = scene;
  const shoot = async (file, root, readback) => {
    await delay(400);
    const image = await main.webContents.capturePage();
    fs.writeFileSync(path.join(output, file), image.toPNG());
    report.samples.push({ file, readback, checks: judge(await inMain(readPage(root)), image) });
    console.log('sample ' + file);
  };
  main.setContentSize(1180, 760);
  await main.loadFile(path.join(dir, 'app/index.html'));
  await until(() => callWindow.window === null, 'old call closed');
  await until(() => inMain(`!!document.querySelector('[data-window=sample] .window-select')`), 'sample window row');
  await inMain(`document.querySelector('[data-window=sample] .window-select').click()`);
  await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]')`), 'real header call button');
  const debug = main.webContents.debugger;
  debug.attach('1.3');
  const button = await inMain(`(() => { const r = document.querySelector('button[aria-label="打电话"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...button });
  await until(() => inMain(`[...document.querySelectorAll('[role="tooltip"]')].some(n => n.textContent.includes('打电话'))`), 'call tooltip');
  await shoot('00-在哪打.png', '.header-actions', { tooltip: await inMain(`[...document.querySelectorAll('[role="tooltip"]')].map(n => n.textContent.trim())`) });
  await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 500 });
  debug.detach();
  await press(inMain, '打电话');
  await callReady();
  await inCall(`for (const event of ${JSON.stringify(IN_CALL)}) window.__fakeCall.push(event)`);
  await until(() => cardText(), 'live card');
  await press(inCall, '最小化');
  await until(() => !callWindow.window.isVisible(), 'call window hidden');
  await until(() => inMain(`!!document.querySelector('[data-window=sample] .window-call-mark')`), 'sidebar call mark');
  await shoot('24-最小化.png', '.call-live-card', { card: await cardText(), callAlive: callWindow.window !== null, sidebarRow: await inMain(`document.querySelector('[data-window=sample]').innerText`) });
  main.setContentSize(960, 600);
  await shoot('24b-最小化-最窄主窗口.png', '.call-live-card', { size: await inMain('[innerWidth, innerHeight]'), headerCallButtonInside: await inMain(`(() => { const r = document.querySelector('.header-actions button[aria-label="打电话"]').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })()`), sidewaysScroll: await inMain('document.scrollingElement.scrollWidth > innerWidth') });
}

async function run() {
  app.setPath('home', home);
  app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.deepEqual(paths, { home, userData });
  const emptyAtStart = fs.readdirSync(userData);
  app.on('window-all-closed', () => {});
  await app.whenReady();

  const picture = await drawPicture();
  const scene = await openCallScene({ ipcMain, main: new BrowserWindow({ ...MAIN_WINDOW, show: false }), dir, agentId: 'w1', mainPage: 'main/index.html', picture, avatar: avatar ? fs.readFileSync(avatar) : null });
  report = { paths, emptyAtStart, samples: [], live: scene.report };
  await until(() => scene.inMain(`!!document.querySelector('button[aria-label="打电话"]')`), 'call button');
  await scene.press(scene.inMain, '打电话');
  await scene.callReady();
  const tools = stage(scene);

  for (const sample of scenes) {
    if (sample.name) await openWithName(scene, sample.name);
    if (!sample.keep) await reloadCall(scene, sample.retract !== false);
    if (sample.events?.length) await tools.push(sample.events);
    await tools.settle();
    const readback = sample.act && acts[sample.act] ? await acts[sample.act](tools) : null;
    await tools.settle();
    const image = await scene.callWindow.window.webContents.capturePage();
    fs.writeFileSync(path.join(output, sample.file), image.toPNG());
    const checks = judge(await scene.inCall(readPage()), image);
    const controls = sample.act === 'controls' ? await controlStates(tools) : null;
    report.samples.push({ file: sample.file, readback, controls, checks });
    console.log('sample ' + sample.file);
  }
  await appSamples(scene);
  report.errors = scene.report.console.filter(entry => entry.level === 'error' || entry.level === 3);
  await scene.close();
}

run().then(() => { report.passed = true; }, error => { report.error = String(error.stack || error); console.error(error); })
  .finally(() => {
    const { live, ...rest } = report;
    fs.writeFileSync(path.join(output, 'readback.json'), JSON.stringify({ ...rest, intents: live?.intents, requests: live?.requests.length }, null, 2));
    app.exit(report.passed ? 0 : 1);
  });
