const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const { scenes } = require('./mobile-call-sample-scenes.cjs');
const { readPage, judge } = require('./call-sample-checks.cjs');

const [bundle, dir, out, scene] = process.argv.slice(2);
const spec = scenes[scene];
fs.mkdirSync(dir + '/home'); fs.mkdirSync(dir + '/data');
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/data');

let win;
const checks = [], errors = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async source => { for (let n = 0; n < 300; n++) { if (await js(source)) return; await delay(20); } throw Error('wait: ' + source); };
const check = (name, ok, info) => { checks.push({ name, pass: !!ok, info }); if (!ok) throw Error(name + (info ? ' ' + JSON.stringify(info) : '')); };
const settle = async () => { await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'); await delay(350); };
const press = async (scope, label) => {
  await js(`(() => { const node = [...document.querySelectorAll(${JSON.stringify(scope)})].find(n => n.getAttribute('aria-label') === ${JSON.stringify(label)} || n.textContent.trim() === ${JSON.stringify(label)}); if (!node) throw Error('missing ' + ${JSON.stringify(label)}); node.click(); })()`);
  await settle();
};
const rects = selector => js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(n => { const r = n.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; }).filter(r => r.right > r.left)`);
const targets = selector => js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(n => { const r = n.getBoundingClientRect(); return { label: n.getAttribute('aria-label') || n.textContent.trim(), width: r.width, height: r.height }; }).filter(r => r.width > 0)`);
const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const onScreen = r => r.left >= 0 && r.top >= 0 && r.right <= 390 + 0.5 && r.bottom <= 844 + 0.5;

async function openWindow() {
  await wait('!!document.querySelector(".mobile-windows")');
  check('empty storage before product loads', await js('window.__initialStorage.local === 0 && window.__initialStorage.session === 0'));
  await press('.mobile-windows button', spec.query?.name || '样鼠');
  await wait('!!document.querySelector("[aria-label=\\"窗口菜单\\"]")');
  await press('button', '窗口菜单');
  await wait('[...document.querySelectorAll("[role=menuitem]")].some(n => n.textContent === "打电话")');
  check('打电话 is the first item of the window menu', await js('document.querySelector("[role=menuitem]").textContent === "打电话"'));
}

async function dial() {
  await press('[role="menuitem"]', '打电话');
  await wait('!!window.__fakeCall && window.__fakeCall.listening() > 0 && !!document.querySelector(".mobile-call .call")');
  await js(`for (const event of ${JSON.stringify(spec.events)}) window.__fakeCall.push(event)`);
  await settle();
  check('call page covers the whole content area', (await rects('.mobile-call')).some(r => r.left <= 0 && r.top <= 0 && r.right >= 390 && r.bottom >= 844));
}

const acts = {
  async menu() {
    for (const r of await rects('[role="menu"]')) check('window menu stays on screen', onScreen(r), r);
  },
  async retract() {
    await press('.mobile-call button', '撤回最后一轮');
    await wait('!!document.querySelector("#call-retract-title")');
    await settle();
  },
  async minimize() {
    await press('.mobile-call button', '最小化');
    await wait('!!document.querySelector(".mobile-call-pill") && document.querySelector(".mobile-call").hidden');
    await settle();
    const [pill] = await rects('.mobile-call-pill');
    check('pill stays on screen', onScreen(pill), pill);
    for (const button of await rects('.mobile-header button')) check('pill does not cover the header buttons', !overlaps(pill, button), { pill, button });
    check('pill is one tap target at least 44 high', pill.bottom - pill.top >= 44, pill);
    const parts = await rects('.mobile-call-pill-face, .mobile-call-pill-text, .mobile-call-pill time');
    const inked = await js(`(async () => { const img = document.querySelector('.mobile-call-pill-face img'); await img.decode(); const c = document.createElement('canvas'); c.width = c.height = 40; const x = c.getContext('2d'); x.drawImage(img, 0, 0, 40, 40); const d = x.getImageData(0, 0, 40, 40).data; let n = 0; for (let k = 3; k < d.length; k += 4) if (d[k]) n++; return n / 1600; })()`);
    check('avatar picture fills its circle, not a corner of it', inked > 0.7, { inked });
    check('pill parts sit side by side inside the pill', parts.every((part, n) => part.left >= pill.left && part.right <= pill.right && parts.slice(n + 1).every(other => !overlaps(part, other))), parts);
  },
};

app.whenReady().then(async () => {
  try {
    check('fresh native paths', app.getPath('home') === dir + '/home' && app.getPath('userData') === dir + '/data');
    win = new BrowserWindow({ show: false, useContentSize: true, width: 390, height: 844, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
    win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    await win.loadFile(bundle + '/index.html', { query: spec.query || {} });
    await openWindow();
    if (spec.act !== 'menu') await dial();
    await acts[spec.act]?.();
    if (spec.later) { await js(`for (const event of ${JSON.stringify(spec.later)}) window.__fakeCall.push(event)`); await settle(); }
    await js('document.activeElement?.blur()');
    await settle();
    check('390x844 content viewport', await js('innerWidth === 390 && innerHeight === 844'));
    const image = await win.webContents.capturePage();
    fs.writeFileSync(`${out}/${scene}.png`, image.toPNG());
    const inCall = spec.act !== 'menu' && spec.act !== 'minimize';
    const looked = judge(await js(readPage(inCall ? '.mobile-call' : 'body', inCall ? '.mobile-call .call' : '.mobile-shell')), image);
    if (inCall) for (const target of await targets('.mobile-call button, dialog[open] button')) check('every call page button is at least 44 by 44', target.width >= 44 && target.height >= 44, target);
    check('nothing sticks out sideways or scrolls sideways', !looked.outside.length && !looked.sidewaysScroll, { outside: looked.outside });
    check('no console errors', errors.length === 0, errors);
    fs.writeFileSync(`${out}/${scene}.json`, JSON.stringify({ scene, checks, looked, errors }, null, 2));
  } catch (error) {
    fs.writeFileSync(`${out}/${scene}.json`, JSON.stringify({ scene, error: error.stack, checks, errors }, null, 2));
    try { fs.writeFileSync(`${out}/${scene}.png`, (await win.webContents.capturePage()).toPNG()); } catch { /* window never opened */ }
    process.exitCode = 1;
  } finally { app.quit(); }
});
