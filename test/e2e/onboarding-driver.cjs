const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const identity = require('../../desktop/main/AppIdentity');
const root = process.env.E2E_ROOT, output = process.env.E2E_OUTPUT;
if (!root || !output || process.env.HOME !== path.join(root, 'home')) throw Error('Isolated outer HOME required');
const home = path.join(root, 'home'), appData = path.join(root, 'app-data'), userData = path.join(appData, identity.internalName);
fs.mkdirSync(appData, { recursive: true });
app.setPath('home', home); app.setPath('appData', appData);
const report = { home: app.getPath('home'), appData: app.getPath('appData'), errors: [] };
assert.equal(report.home, home); assert.equal(report.appData, appData);
const marker = path.join(root, 'model-started');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = async (read, ms = 40000) => { const until = Date.now() + ms; while (Date.now() < until) { const value = await read(); if (value) return value; await delay(100); } throw Error('Live check timed out'); };
let exitCode = 0;
app.on('will-quit', event => { if (exitCode) { event.preventDefault(); app.exit(exitCode); } });
const finish = code => { exitCode ||= code; setTimeout(() => app.exit(exitCode || 9), 20000); app.quit(); };
const timeout = setTimeout(() => { console.error('live watchdog'); finish(9); }, 90000);
require('../../desktop/main/index');
report.userData = app.getPath('userData');
assert.equal(report.userData, userData);
console.log('NATIVE_PATHS ' + JSON.stringify({ home: report.home, appData: report.appData, userData: report.userData }));
app.whenReady().then(async () => {
  let win;
  try {
    win = await wait(() => BrowserWindow.getAllWindows().find(candidate => !candidate.isDestroyed() && candidate.webContents.getURL() && !candidate.webContents.isLoading()));
    win.setContentSize(1280, 800);
    win.webContents.on('console-message', event => { if (event.level === 'error') report.errors.push(event.message); });
    const js = code => win.webContents.executeJavaScript(code, true);
    await wait(() => js('!!document.querySelector(".onboarding h1")'));
    report.viewport = await js('({width:innerWidth,height:innerHeight})');
    report.first = await js(`(async()=>{const r=await window.mousecrew.listDevices();return{heading:document.querySelector('.onboarding h1').textContent,devices:r.value.map(d=>({kind:d.kind,state:d.state})),windows:document.querySelectorAll('.window-select').length,record:JSON.parse(localStorage.getItem('mousecrew:onboarding'))}})()`);
    assert.equal(report.first.heading, '主 agent 住在哪台设备？'); assert.equal(report.first.windows, 0);
    assert.deepEqual(report.first.devices, [{ kind: 'local', state: 'ready' }]);
    await js('document.fonts.ready'); fs.writeFileSync(path.join(output, 'live-first-1280.png'), (await win.webContents.capturePage()).toPNG());
    const config = JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf8'));
    const token = JSON.parse(fs.readFileSync(config.tokenFile, 'utf8')).token;
    const base = `http://127.0.0.1:${config.port}`;
    const api = async (route, body) => {
      const response = await fetch(base + route, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const value = await response.json(); if (!response.ok) throw Error(`${route}: ${response.status} ${JSON.stringify(value)}`); return value;
    };
    const before = await api('/api/agents/status'); assert.equal(Object.keys(before).length, 0);
    const record = () => js('JSON.parse(localStorage.getItem("mousecrew:onboarding"))');
    const click = async text => {
      const selector = `[...document.querySelectorAll('button')].find(n=>n.checkVisibility()&&n.textContent.trim()===${JSON.stringify(text)})`;
      await wait(() => js(`!!(${selector}) && !(${selector}).disabled`)); await js(`(${selector}).click()`);
    };
    await click('就这台电脑'); await click('继续，选模型');
    await wait(() => js('[...document.querySelectorAll(".onboarding-options button")].some(n=>n.textContent.startsWith("Claude"))'));
    await js('[...document.querySelectorAll(".onboarding-options button")].find(n=>n.textContent.startsWith("Claude")).click()');
    await click('使用选中的，继续配说明书');
    const docRows = [['system', 'SP 第一段'], ['user', 'SP 第二段'], ['base', 'SP 第三段'], ['claude', 'CLAUDE.md'], ['agents', 'AGENTS.md']];
    await wait(() => js(`${JSON.stringify(docRows.map(([, title]) => title))}.every(title=>document.querySelector('.workspace-doc-row[aria-label="'+title+'"]'))`));
    const contents = Object.fromEntries(docRows.map(([key]) => [key, `# Onboarding ${key}\nIsolated onboarding document.\n`]));
    for (const [key, title] of docRows) {
      report.editing = key;
      const editorButton = `[...document.querySelector('.workspace-doc-row[aria-label=${JSON.stringify(title)}]').querySelectorAll('button')].find(n=>n.textContent==='现在去写')`;
      await wait(() => js(`!!(${editorButton})&&!(${editorButton}).disabled`));
      await js(`(${editorButton}).click()`);
      await wait(() => js('!!document.querySelector("#workspace-doc-content")&&!document.querySelector("#workspace-doc-content").disabled'));
      await js(`(()=>{const n=document.querySelector('#workspace-doc-content');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(n,${JSON.stringify(contents[key])});n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await click('保存草稿');
    }
    await click('说明书就这样，继续'); await click('保存并继续');
    await wait(async () => (await record()).step === 'build');
    const workspacesBefore = await api('/api/workspaces');
    const workspace = workspacesBefore.workspaces.find(row => row.id === 'companion');
    assert.equal(workspace.windows.length, 0);
    report.docs = {};
    const snapshot = await api('/api/workspaces/companion/docs');
    for (const key of Object.keys(contents)) {
      const doc = await api('/api/workspaces/companion/docs/' + key);
      assert.equal(doc.content, contents[key]);
      assert.equal(fs.readFileSync(path.join(workspace.workDir, snapshot.docs[key].file), 'utf8'), contents[key]);
      report.docs[key] = { file: snapshot.docs[key].file, content: doc.content, state: snapshot.docs[key].state };
    }
    await click('建立主窗');
    await wait(async () => (await record()).step === 'vector');
    await click('暂时跳过');
    await wait(async () => (await record()).step === 'guide');
    await wait(() => js('document.body.innerText.includes("第一次开口时会读")'));
    const id = (await record()).mainWindowId;
    const workspacesAfter = await api('/api/workspaces');
    assert.deepEqual(workspacesAfter.workspaces.find(row => row.id === 'companion').windows, [id]);
    report.mainAgent = await api('/api/main-agent');
    assert.equal(report.mainAgent.workspace, 'companion'); assert.equal(report.mainAgent.problem, null);
    await click('先看一页使用指南'); await click('带我认一下按钮');
    report.tour = [];
    for (let step = 1; step <= 7; step++) {
      await wait(() => js(`document.querySelector('.driver-popover-progress-text')?.textContent==='认识界面 ${step} / 7'`));
      const count = await js('[...document.querySelectorAll(".driver-active-element")].filter(n=>n.checkVisibility()).length');
      assert.equal(count, 1); report.tour.push({ step, targets: count });
      await click(step === 7 ? '知道了' : '下一步');
    }
    await wait(async () => (await record()).state === 'done');
    await wait(() => js('document.body.innerText.includes("没想法？放入旅行相册草稿")'));
    await click('没想法？放入旅行相册草稿');
    report.draft = await js('document.querySelector(".composer textarea").value');
    assert.equal(report.draft, '我想用三张示例图做一个本地旅行相册。请先聊清功能和做法，等我确认再开始。不读私人照片，也先不发布。');
    report.record = await record();
    assert.equal((await api(`/api/agent/${encodeURIComponent(id)}/history?limit=200`)).messages.length, 0);
    await js('document.fonts.ready'); fs.writeFileSync(path.join(output, 'live-first-message-1280.png'), (await win.webContents.capturePage()).toPNG());
    const status = await api('/api/agents/status');
    const hasProcess = fs.existsSync(marker);
    report.login = { type: 'login_completed', windowId: id, stateAfterCreate: status[id]?.state, modelProcessStartedBeforeFirstMessage: hasProcess, modelStartCount: hasProcess ? fs.readFileSync(marker, 'utf8').trim().split('\n').length : 0, firstMessageSent: false };
    report.login.processAlive = status[id].processAlive; report.login.process = status[id].process;
    assert.equal(report.login.processAlive, false); assert.equal(report.login.process.reason, 'never-started'); assert.equal(hasProcess, false);
    report.seat = { runner: (await api(`/api/agents/${encodeURIComponent(id)}/seat`)).runner };
    assert.equal(report.seat.runner, 'claude');
    const send = '[...document.querySelectorAll(".composer-send")].find(n=>n.checkVisibility()&&n.getAttribute("aria-label")==="Send message")';
    await wait(() => js(`!!(${send}) && !(${send}).disabled`)); await js(`(${send}).click()`);
    await wait(() => fs.existsSync(marker), 10000);
    report.login.modelProcessStartedAfterFirstMessage = true;
    const history = await wait(async () => { const value = await api(`/api/agent/${encodeURIComponent(id)}/history?limit=200`); return JSON.stringify(value.messages).includes(report.draft) && value; }, 10000);
    report.login.firstMessageSent = true; report.login.historyMessages = history.messages.length;
    assert.deepEqual(report.errors, []);
    console.log('LIVE_ONBOARDING ' + JSON.stringify(report));
  } catch (error) {
    exitCode ||= 1;
    report.error = error.stack;
    try { if (win && !win.isDestroyed()) report.failureScreen = await win.webContents.executeJavaScript('document.body.innerText'); } catch (screenError) { report.failureScreenError = String(screenError); }
    console.error(error);
  }
  finally {
    try { fs.writeFileSync(path.join(output, 'live-report.json'), JSON.stringify(report, null, 2)); } catch (writeError) { console.error(writeError); }
    clearTimeout(timeout); finish(exitCode);
  }
});
