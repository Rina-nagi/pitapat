const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const checkConversationOverflow = require('./conversation-overflow-checks.cjs');

module.exports = async function ({ root, runtime, output, width, kind, screenshots }) {
  const report = { width, kind, console: [], requests: [] }, name = `${width}-${kind}`;
  const dirs = Object.fromEntries(['home', 'userData', 'sessionData', 'appData'].map(key => [key, path.join(runtime, key)]));
  for (const [key, dir] of Object.entries(dirs)) { fs.mkdirSync(dir); assert.deepEqual(fs.readdirSync(dir), []); app.setPath(key, dir); }
  report.paths = Object.fromEntries(Object.keys(dirs).map(key => [key, app.getPath(key)]));
  assert.deepEqual(report.paths, dirs);
  app.on('window-all-closed', () => {}); await app.whenReady();
  let win;
  try {
    win = new BrowserWindow({ show: false, width, height: 900, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, 900);
    if (screenshots) win.webContents.beginFrameSubscription(() => {});
    const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
    await win.loadFile(path.join(root, 'index.html'), { query: { mode: kind } });
    const wait = async condition => { for (let i = 0; i < 180; i++) { if (await js(condition)) return; await delay(25); } throw Error('not ready: ' + condition + '\n' + await js('document.body.innerText')); };
    const click = selector => js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n)throw Error('missing '+${JSON.stringify(selector)});n.click()})()`);
    await wait('!!document.querySelector(".tabs button")');
    assert.deepEqual(await js('[...document.querySelectorAll(".tabs button")].map(n=>n.textContent)'), ['workspace', 'project', 'group']);
    await click('.tabs button:nth-child(2)');
    await wait('!!document.querySelector("[data-thread=发布准备]") && !!document.querySelector("[data-thread=安装体验]")');
    report.initialStorage = await js('projectInitialStorage'); assert.deepEqual(report.initialStorage, { local: 0, session: 0 });
    assert.equal(await js('document.querySelector(".project-sidebar-project").dataset.project'), 'shell');
    assert.equal(await js('document.querySelector("[data-thread=发布准备]").closest(".project-sidebar-group").classList.contains("doing")'), true);
    assert.equal(await js('document.querySelector("[data-thread=安装体验]").closest(".project-sidebar-group").classList.contains("ask")'), true);
    assert.equal(await js('!!document.querySelector("[data-thread=浏览区细节]")'), false);
    assert.deepEqual(await js('[...document.querySelectorAll(".project-sidebar-project:last-child .project-sidebar-group,.project-sidebar-project:last-child .project-sidebar-reason")].map(n=>n.textContent)'), []);
    assert.equal(await js('!!document.querySelector("[data-thread=桌边小想法]")'), true);
    assert.match(await js('document.querySelector(".project-sidebar-group.doing h3").textContent'), /进行中/);
    assert.equal(await js('!!document.querySelector(".project-sidebar-question")'), false);
    assert.equal(await js('window.projectFixture.calls.some(call=>call.route.includes("parent="))'), false);
    assert.equal(await js('[...document.querySelectorAll(".project-sidebar-toggle")].every(n=>n.querySelector("svg[aria-hidden=true]") && !/[▸▾]/.test(n.textContent))'), true);
    assert.equal(await js('[...document.querySelectorAll(".project-thread-toggle")].every(n=>!n.querySelector(".project-sidebar-chevron") && !/[▸▾]/.test(n.textContent))'), true);
    if (kind === 'open') {
      await click('[data-project=shell] .project-sidebar-toggle .project-sidebar-name');
      assert.equal(await js('document.querySelector("[data-project=shell] .project-sidebar-toggle").getAttribute("aria-expanded")'), 'false');
      assert.equal(await js('!!document.querySelector("[data-thread=发布准备]")'), false);
      await click('[data-project=shell] .project-sidebar-toggle .project-sidebar-name');
      await wait('!!document.querySelector("[data-thread=发布准备]")');
      await click('[data-thread=发布准备] .project-sidebar-name');
      await wait('!!document.querySelector("[data-thread=发布准备] .project-sidebar-windows")');
      assert.equal(await js('document.querySelector("[data-thread=发布准备] .project-thread-toggle").getAttribute("aria-expanded")'), 'true');
      await click('[data-thread=发布准备] .project-sidebar-name');
      assert.equal(await js('document.querySelector("[data-thread=发布准备] .project-thread-toggle").getAttribute("aria-expanded")'), 'false');
      assert.equal(await js('!!document.querySelector("[data-thread=发布准备] .project-sidebar-windows")'), false);
    }
    if (['thread', 'collected'].includes(kind)) {
      await click('[data-thread=发布准备] .project-thread-toggle');
      await wait('!!document.querySelector(".project-sidebar-windows [data-window=sleepy]")');
      assert.equal(await js('document.querySelector(".project-sidebar-windows").firstElementChild.dataset.owner'), 'true');
      assert.equal(await js('document.querySelector(".project-sidebar-windows [data-owner]").disabled'), false);
      assert.deepEqual(await js('[...document.querySelectorAll(".project-sidebar-windows [data-window]")].map(n=>n.dataset.window)'), ['maker', 'sleepy']);
      const target = kind === 'collected' ? 'sleepy' : 'maker';
      await click(`.project-sidebar-window[data-window=${target}]`);
      await wait('!!document.querySelector(".conversation-surface")');
      assert.equal(await js('document.querySelector(".tabs [aria-pressed=true]").textContent'), 'project');
      assert.equal(await js('document.querySelector(".project-sidebar-window.selected").dataset.window'), target);
      if (kind === 'collected') {
        // 收着的副窗不再换成提示块：输入框常驻，占位一句就是那句叫她回来的话。
        assert.equal(await js('!!document.querySelector(".collected-side-notice")'), false);
        assert.equal(await js('document.querySelector("textarea").placeholder'), '这只副窗收了，发一句话就叫回来');
        assert.equal(await js('parseFloat(getComputedStyle(document.querySelector(".project-sidebar-window.collected")).opacity)<parseFloat(getComputedStyle(document.querySelector(".project-sidebar-window:not(.collected)")).opacity)'), true);
      }
    }
    if (kind === 'decision') {
      await click('[data-thread=安装体验] .project-thread-toggle');
      await wait('!!document.querySelector("[data-thread=安装体验] .project-sidebar-windows")');
      assert.equal(await js('document.querySelector("[data-thread=安装体验]").textContent.includes("你希望第一版直接安装")'), false);
      await wait('document.querySelector("[data-thread=安装体验] [data-window=asker]").textContent.includes("等她决定")');
      assert.equal(await js('document.querySelector("[data-thread=安装体验] .project-sidebar-board").textContent'), '去看板里拍 ›');
    }
    if (kind === 'rest') {
      await click('[data-project=shell] .project-rest-toggle');
      await wait('!!document.querySelector("[data-thread=浏览区细节]")');
      assert.match(await js('document.querySelector("[data-thread=同步资料]").textContent'), /卡住：等接口说明/);
    }
    if (['create', 'created'].includes(kind)) {
      await wait('!!document.querySelector(".sidebar-add[aria-label=新建项目]")');
      await click('.sidebar-add'); await wait('!!document.querySelector(".project-dialog")');
      if (kind === 'created') {
        await js(`(()=>{const n=document.querySelector('.project-dialog input[aria-label=名字]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,'桌边新项目');n.dispatchEvent(new Event('input',{bubbles:true}))})()`);
        await wait('document.querySelector(".project-dialog input[aria-label=单号前缀]").value === "PJ"');
        await click('.project-dialog button[type=submit]');
        await wait('!document.querySelector(".project-dialog") && window.projectFixture.calls.some(call=>call.route === "/api/projects" && call.method === "POST")');
        assert.equal(await js('!!document.querySelector("[data-project=new]")'), false);
      }
    }
    if (kind === 'readonly') {
      await wait('window.projectFixture.calls.some(call=>call.route === "/api/projects")');
      assert.equal(await js('!!document.querySelector(".sidebar-add")'), false);
    }
    await js('document.fonts.ready');
    if (kind === 'thread') report.conversation = await checkConversationOverflow({ js, wait, click });
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    report.layout = await js(`(()=>{const pane=document.querySelector('.sidebar'),r=pane.getBoundingClientRect();return{viewport:{width:innerWidth,height:innerHeight},overflow:document.documentElement.scrollWidth>innerWidth,alerts:[...document.querySelectorAll('[role=alert]')].filter(n=>n.getClientRects().length).map(n=>n.textContent),projects:[...document.querySelectorAll('[data-project]')].map(n=>n.dataset.project),rows:[...document.querySelectorAll('.project-thread-toggle,.project-sidebar-window')].filter(n=>n.getClientRects().length).map(n=>{const a=n.getBoundingClientRect();return{fits:a.left>=r.left&&a.right<=r.right,text:n.textContent}})}})()`);
    assert.deepEqual(report.layout.viewport, { width, height: 900 }); assert.equal(report.layout.overflow, false);
    assert.deepEqual(report.layout.alerts, []); assert.ok(report.layout.rows.every(row => row.fits));
    report.requests = await js('window.projectFixture.calls');
    assert.ok(report.requests.every(call => call.route !== '/api/threads'));
    assert.ok(report.requests.filter(call => call.route.startsWith('/api/threads?')).every(call => call.route.includes('kind=main') || call.route.includes('kind=branch&parent=')));
    assert.deepEqual(report.console.filter(event => event.level === 'error'), []);
    if (screenshots) fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG());
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { if (screenshots) win?.webContents.endFrameSubscription(); win?.destroy(); fs.writeFileSync(path.join(output, name + '.json'), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
