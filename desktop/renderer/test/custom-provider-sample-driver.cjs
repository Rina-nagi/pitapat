const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const contrast = require('./rendered-contrast.cjs');
const image = '[aria-labelledby=login-api-image-label]';
const state = 'customProviderSample';
const js = (win, code) => win.webContents.executeJavaScript(code, true);
async function wait(win, code) {
  const end = Date.now() + 10000;
  while (!await js(win, code)) {
    if (Date.now() > end) throw Error('Not ready: ' + code + '\n' + await js(win, 'document.body.innerText'));
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
function geometry() {
  const rect = node => { const box = node.getBoundingClientRect(); return { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height }; };
  const targets = [document.documentElement, document.body, ...document.querySelectorAll('.ui-dialog,.ui-dialog-body')];
  return { width: innerWidth, height: innerHeight, overflow: targets.some(node => node.scrollWidth > node.clientWidth + 1), rows: [...document.querySelectorAll('.login-api-reasoning')].map(rect), switches: [...document.querySelectorAll('.login-api-reasoning button')].map(node => ({ ...rect(node), checked: node.getAttribute('aria-checked'), disabled: node.disabled })) };
}
async function capture(win, output, scene, report, label) {
  report.phase = 'capture-' + label;
  await js(win, 'document.querySelector("#login-api-image-label").closest(".login-api-reasoning").scrollIntoView({block:"nearest"});document.fonts.ready');
  await js(win, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const layout = await js(win, `(${geometry.toString()})()`);
  assert.equal(layout.overflow, false); assert.equal(layout.width, scene.width); assert.equal(layout.height, scene.height);
  for (const row of layout.rows) assert.ok(row.x >= 0 && row.right <= scene.width && row.y >= 0 && row.bottom <= scene.height, 'both capability rows visible');
  for (const target of layout.switches) assert.ok(target.width >= 24 && target.height >= 24, 'accessible click target');
  const file = `${scene.name}-${label}.png`;
  fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG()); report.screenshots.push({ file, layout });
}
async function measureContrast(win) {
  await js(win, `(()=>{const track=document.querySelector(${JSON.stringify(image)}+' .ui-switch-track'),probe=document.createElement('span');probe.id='thumb-contrast-probe';probe.textContent='thumb';probe.style.color=getComputedStyle(track,'::after').backgroundColor;probe.style.backgroundColor=getComputedStyle(track).backgroundColor;track.append(probe)})()`);
  const result = await js(win, `(${contrast.toString()})([['text','.login-api-reasoning>div>span,.login-api-reasoning p'],['thumb','#thumb-contrast-probe']])`);
  await js(win, 'document.querySelector("#thumb-contrast-probe").remove()');
  assert.ok(result.every(row => row.ratio >= (row.role === 'thumb' ? 3 : 4.5)));
  return result;
}
async function exerciseImage(win, output, scene, report) {
  const point = await js(win, `(()=>{const rect=document.querySelector(${JSON.stringify(image)}).getBoundingClientRect();return{x:Math.round(rect.x+rect.width/2),y:Math.round(rect.y+rect.height/2)}})()`);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point }); await capture(win, output, scene, report, 'hover');
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point }); await capture(win, output, scene, report, 'pressed');
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point }); await wait(win, `${state}.state().apiDraft.input.length===1`);
  await js(win, 'document.querySelector("[aria-label=关闭登录]").focus()');
  for (let i = 0; i < 25 && !await js(win, `document.activeElement?.getAttribute('aria-labelledby')==='login-api-image-label'`); i++) {
    for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  }
  report.keyboard = await js(win, '({label:document.activeElement.getAttribute("aria-labelledby"),visible:document.activeElement.matches(":focus-visible"),shadow:getComputedStyle(document.activeElement).boxShadow})');
  assert.equal(report.keyboard.label, 'login-api-image-label'); assert.equal(report.keyboard.visible, true); assert.notEqual(report.keyboard.shadow, 'none');
  await capture(win, output, scene, report, 'focus');
  await js(win, `${state}.flow.update({apiSaving:true})`); assert.equal(await js(win, `document.querySelector(${JSON.stringify(image)}).disabled`), true);
  await capture(win, output, scene, report, 'disabled'); await js(win, `${state}.flow.update({apiSaving:false})`);
  await js(win, 'document.querySelector(".login-api-save").click()'); await wait(win, `${state}.state().step===3`);
  await js(win, `${state}.flow.update({step:2,connectionMethod:"api"});${state}.flow.api.openProvider("sample-custom","edit")`);
  await wait(win, `!!document.querySelector(${JSON.stringify(image)})`); assert.equal(await js(win, `document.querySelector(${JSON.stringify(image)}).getAttribute('aria-checked')`), 'false');
  await capture(win, output, scene, report, 'saved-off');
  await js(win, `document.querySelector(${JSON.stringify(image)}).click();document.querySelector('.login-api-save').click()`); await wait(win, `${state}.state().step===3`);
  report.savedModels = await js(win, `${state}.requests.filter(row=>row.method==='PUT').map(row=>row.body.models[0])`);
  assert.deepEqual(report.savedModels.map(model => model.input), [['text'], ['text', 'image']]); assert.ok(report.savedModels.every(model => model.reasoning === true));
}
module.exports = async ({ runtime, buildDir, output, scene }) => {
  const home = path.join(runtime, 'home'), data = path.join(runtime, 'data'); fs.mkdirSync(data); assert.deepEqual(fs.readdirSync(data), []);
  app.setPath('home', home); app.setPath('appData', path.join(runtime, 'app-data')); app.setPath('userData', data); assert.equal(process.env.HOME, home);
  const report = { scene, home, data, console: [], network: [], screenshots: [], authoredApi: true }; let win;
  try {
    await app.whenReady();
    win = new BrowserWindow({ show: false, width: scene.width, height: scene.height, useContentSize: true, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
    win.setContentSize(scene.width, scene.height); win.webContents.on('console-message', event => report.console.push({ level: event.level, text: event.message }));
    report.phase = 'load'; await win.loadFile(path.join(buildDir, 'index.html'), { query: { model: scene.model } });
    await wait(win, `!!window.${state} && ${state}.state().providers.length===1 && !${state}.state().loading`);
    win.webContents.debugger.attach('1.3'); win.webContents.debugger.on('message', (_, method, args) => { if (method === 'Network.requestWillBeSent' && /^https?:/.test(args.request.url)) report.network.push(args.request.url); });
    await win.webContents.debugger.sendCommand('Network.enable'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    report.storageBefore = await js(win, 'storageBefore'); assert.deepEqual(report.storageBefore, { local: 0, session: 0 }); await js(win, 'console.error("console-positive-control")');
    await js(win, `${state}.flow.update({step:2,connectionMethod:"api"});${state}.flow.api.openProvider("sample-custom","edit")`); await wait(win, `!!document.querySelector(${JSON.stringify(image)})`);
    report.models = await js(win, `${state}.state().apiModels`); assert.equal(report.models.length, 2); assert.deepEqual(report.models.map(model => model.input).sort(), [['text'], ['text', 'image']]);
    assert.equal(await js(win, `document.querySelector(${JSON.stringify(image)}).getAttribute('aria-checked')`), String(scene.model === 'image'));
    await js(win, 'window.overflowControl=document.createElement("div");overflowControl.style.cssText="width:200vw;height:1px;flex-shrink:0";document.querySelector(".ui-dialog-body").append(overflowControl)');
    report.overflowPositive = (await js(win, `(${geometry.toString()})()`)).overflow; assert.equal(report.overflowPositive, true); await js(win, 'overflowControl.remove()');
    if (scene.name === 'narrow-long') await js(win, `${state}.flow.api.set("name","合".repeat(60));${state}.flow.api.set("model","long-model-"+"x".repeat(160));${state}.flow.api.set("baseUrl","https://example.test/"+"path/".repeat(40))`);
    await capture(win, output, scene, report, 'normal'); report.contrast = await measureContrast(win);
    if (scene.name === 'image') await exerciseImage(win, output, scene, report);
    report.requests = await js(win, `${state}.requests`); assert.ok(report.console.some(row => row.text === 'console-positive-control'));
    assert.deepEqual(report.console.filter(row => ['error', 'warning'].includes(row.level) && row.text !== 'console-positive-control'), []); assert.deepEqual(report.network, []); assert.equal(await js(win, `!!${state}.error`), false);
  } catch (error) {
    report.error = error.stack;
    if (win && !win.isDestroyed()) fs.writeFileSync(path.join(output, `${scene.name}-failure.png`), (await win.webContents.capturePage()).toPNG());
  } finally {
    fs.writeFileSync(path.join(output, `${scene.name}.json`), JSON.stringify(report, null, 2)); win?.destroy(); app.exit(report.error ? 1 : 0);
  }
};
