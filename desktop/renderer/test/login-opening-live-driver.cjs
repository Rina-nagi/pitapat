const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async function({ scene, output, url, workspace, project }) {
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data'); fs.mkdirSync(userData); assert.equal(process.env.HOME, home);
  app.setPath('home', home); app.setPath('userData', userData);
  const report = { paths: { home: app.getPath('home'), userData: app.getPath('userData') }, steps: [], console: [] };
  assert.equal(report.paths.home, home); assert.equal(report.paths.userData, userData); console.log(JSON.stringify(report.paths));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1440, height: 1000, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(1440, 1000);
  const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
  const wait = async condition => { for (let i = 0; i < 400; i++) { if (await js(condition)) return; await delay(25); } throw Error('Not ready: ' + condition + '\n' + await js('document.body.innerText')); };
  const click = async (selector, text) => {
    const expr = text ? `[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.trim()===${JSON.stringify(text)})` : `document.querySelector(${JSON.stringify(selector)})`;
    await wait(`!!(${expr}) && !(${expr}).disabled`);
    const point = await js(`(()=>{const node=${expr};node.scrollIntoView({block:'nearest'});const r=node.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,visible:node.contains(document.elementFromPoint(x,y))};})()`);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(point.x), y: Math.round(point.y) });
    await wait(`(${expr}).contains(document.elementFromPoint(${point.x},${point.y}))`);
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 }); await delay(30);
  };
  const value = async (selector, value) => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(node.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value').set.call(node,${JSON.stringify(value)});node.dispatchEvent(new Event(node.tagName==='SELECT'?'change':'input',{bubbles:true}));})()`); await delay(30); };
  const snap = async name => {
    const options = await js(`fetch('/api/window-open-options').then(r=>r.json())`);
    const roster = JSON.parse(fs.readFileSync(path.join(scene, 'data/agents.json'), 'utf8')).agents.map(({ id, side, displayName, model }) => ({ id, side, name: displayName, model }));
    report.steps.push({ name, options, roster }); console.log(JSON.stringify({ name, options, roster }));
    fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG()); return roster;
  };
  const open = async () => { await click('[aria-label="在现场样鼠新建窗口"]'); await wait('!!document.querySelector(".login-opening [role=group]")'); };
  const connectAccount = async () => {
    await click('.login-connection-card', '登录账号用浏览器登录已有账号，适合订阅和账号授权。');
    await click('.login-shell .ui-dialog-actions button', '继续');
    await wait('!![...document.querySelectorAll(".login-option")].find(n=>n.textContent.startsWith("Claude"))');
    await js('[...document.querySelectorAll(".login-option")].find(n=>n.textContent.startsWith("Claude")).click()');
    await click('.login-shell .ui-dialog-actions button', '继续');
  };
  const login = async () => {
    await click('.login-shell .ui-dialog-actions button', '继续'); await connectAccount();
    await click('.login-shell .ui-dialog-actions button', '新建窗口');
    await wait('!document.querySelector(".login-shell[open]")');
  };
  try {
    await win.loadURL(url); await open();
    assert.equal(await js('document.querySelector(".login-opening [aria-pressed=true]").textContent'), '主窗');
    await snap('01-main-form'); await login(); const main = await snap('02-main-created'); assert.equal(main.length, 1); assert.equal(!!main[0].side, false);
    await open(); assert.equal(await js('document.querySelector(".login-opening [aria-pressed=true]").textContent'), '副窗');
    assert.equal(await js('[...document.querySelectorAll(".login-opening button")].find(n=>n.textContent==="主窗").disabled'), true); await snap('03-main-disabled');
    await click('.login-opening button', '新建主题'); await value('#login-new-topic', '现场新主题');
    assert.equal(await js('document.querySelector("#login-topic-project").value'), project);
    await value('#login-topic-project', '');
    assert.equal(await js('document.querySelector(".login-opening-next").disabled'), false); await snap('04-new-side-form');
    await login(); let sideRows = await snap('05-side-created'); assert.equal(sideRows.length, 2); let side = sideRows.find(row => row.side); assert.equal(side.side.parentThread, '现场新主题');
    await open(); await click('.login-opening button', '选择已有线程'); await value('#login-topic-choice', 'thread:现场新主题');
    assert.equal(await js('document.querySelector(".login-opening-next").textContent'), '去那个窗口'); await snap('06-existing-side');
    await click('.login-opening-next', '去那个窗口'); await wait('!document.querySelector(".login-shell[open]")');
    assert.equal((await snap('07-existing-selected')).length, 2);
    assert.equal(await js(`!!document.querySelector('[data-window="${side.id}"] .window-select[aria-current]') || !!document.querySelector('[data-window="${side.id}"].selected')`), true);
    await open(); await value('#login-new-topic', '现场新项目主题');
    await value('#login-topic-project', 'new-project'); await wait('!!document.querySelector(".project-dialog[open]")');
    await value('.project-dialog input[aria-label="名字"]', '窗口内建的项目');
    await wait('!!document.querySelector(\'.project-dialog input[aria-label="单号前缀"]\').value');
    await snap('08-project-create-form');
    await click('.project-dialog .ui-dialog-actions button', '建好');
    await wait('!document.querySelector(".project-dialog[open]")');
    const createdProject = await js('document.querySelector("#login-topic-project").value'); assert.ok(createdProject && createdProject !== project);
    assert.equal(await js('document.querySelector("#login-topic-project option:checked").textContent'), '窗口内建的项目');
    report.createdProject = createdProject; await snap('09-project-selected'); await login();
    sideRows = await snap('10-project-side-created'); assert.equal(sideRows.length, 3); side = sideRows.find(row => row.side?.parentThread === '现场新项目主题'); assert.ok(side);
    await click('[aria-label="窗口设置"]'); await click('.window-settings button', '换模型');
    await wait('!!document.querySelector(".login-connection-card")');
    assert.equal(await js('!!document.querySelector(".login-opening")'), false);
    await snap('08-settings-step-one'); await connectAccount();
    assert.ok(await js(`document.querySelector('.login-shell').textContent.includes(${JSON.stringify('将更换 ' + side.name + ' 的模型')})`));
    await value('#login-model-override', 'fixture-replacement'); await snap('09-settings-target');
    await click('.login-shell .ui-dialog-actions button', '更换模型'); await wait('!document.querySelector(".login-shell[open]")');
    const replaced = await snap('10-settings-replaced');
    assert.deepEqual(replaced.map(row => row.id), sideRows.map(row => row.id));
    assert.equal(replaced.find(row => row.id === side.id).model, 'fixture-replacement');
    report.replacedWindow = side.id;
    assert.deepEqual(report.console.filter(row => row.level === 'error'), []);
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win.destroy(); fs.writeFileSync(path.join(output, 'live-ui.json'), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
