const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async ({ scene, output }) => {
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), userData); assert.equal(process.env.HOME, home);
  const report = { paths: { home, userData }, samples: [], cases: [], errors: [] };
  app.on('window-all-closed', () => {}); await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win;
  try {
    for (const sample of ['home', 'guides', 'intro', 'build-new', 'build-files', 'build-remote-files', 'receipt', 'model-ready', 'model-none', 'model-offline', 'login-files', 'settings-main', 'settings-side', 'replay-existing', 'replay-none', 'replay-remote', 'replay-skip']) {
      win = new BrowserWindow({ show: false, width: 1280, height: 800, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, partition: `onboarding650-${sample}` } });
      win.webContents.on('console-message', event => { if (event.level === 'error') report.errors.push({ sample, message: event.message }); });
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async expression => { for (let i = 0; i < 200; i++) { if (await js(expression)) return; await delay(30); } throw Error(sample + ' timed out: ' + expression + ': ' + await js('document.body.innerText')); };
      const click = async text => { const node = `[...document.querySelectorAll('button')].find(n=>n.checkVisibility()&&(n.textContent.trim()===${JSON.stringify(text)}||n.getAttribute('aria-label')===${JSON.stringify(text)}))`; await wait(`!!(${node})&&!(${node}).disabled`); await js(`(${node}).click()`); await delay(70); };
      const openGuides = async () => { await js('[...document.querySelectorAll(".dashboard-cards button")].find(n=>n.textContent.includes("用户指南")).click()'); await wait('!!document.querySelector(".user-guides:not([hidden]) .document-markdown h1")'); };
      const shot = async name => {
        await js('document.fonts.ready'); await delay(100);
        const geometry = await js('({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth})');
        assert.equal(geometry.overflow, false);
        fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG()); report.samples.push({ name, ...geometry });
      };
      const pick = async name => { await click('选文件'); await wait('!!document.querySelector("#wake-file-picker-title")'); await click(name); await wait('!document.querySelector("#wake-file-picker-title")'); };
      await win.loadFile(path.join(scene, 'app.html'), { query: { scene: sample } });
      await wait('!!window.onboardingSample&&!!document.querySelector(".desktop")'); assert.equal(await js('window.storageBefore'), 0);
      if (sample === 'guides' || sample.startsWith('replay')) {
        await openGuides();
        if (sample === 'guides') {
          for (const [name, first, last] of [['使用指南.md', '这是第一次打开时那一页', '不会再建窗口、也不会替你发话。'], ['常见问题.md', '只登录一家，够用吗？', '至少要留一个。'], ['从别的工具搬过来.md', '原来的东西一样都不动', '要在那台上自己装好、起好。']]) {
            await click(name); await wait(`document.querySelector('.user-guides .document-markdown').textContent.includes(${JSON.stringify(last)})`);
            const content = await js('document.querySelector(".user-guides .document-markdown").textContent');
            assert.ok(content.includes(first)); assert.ok(content.includes(last)); assert.doesNotMatch(content, /草稿注|User guide|Preview only/); await shot(name.slice(0, -3));
          }
        } else {
          const before = await js('window.onboardingSample.stored()'), start = await js('window.onboardingSample.calls.length');
          await click('再看一遍引导'); await wait('document.body.innerText.includes("先记住这几件事")'); await click('带我认一下按钮');
          for (let i = 1; i <= 7; i++) {
            await wait(`document.querySelector('.driver-popover-progress-text')?.textContent==='认识界面 ${i} / 7'`);
            assert.equal(await js('document.querySelector(".driver-active-element")?.closest(".desktop")?.dataset.device'), sample === 'replay-remote' ? 'remote' : 'local');
            if (sample === 'replay-skip') { await click('跳过'); break; }
            await click(i === 7 ? '知道了' : '下一步');
          }
          await wait('!!document.querySelector(".user-guides:not([hidden]) .document-markdown")');
          assert.equal(await js('window.onboardingSample.stored()'), before);
          assert.deepEqual(await js(`window.onboardingSample.calls.slice(${start}).filter(row=>['POST','PUT','PATCH'].includes(row[2]))`), []);
        }
      } else if (sample === 'intro') {
        await wait('document.body.innerText.includes("先记住这几件事")'); await shot(sample);
        const before = await js('window.onboardingSample.stored()'); await click('看完整版 md');
        await wait('document.querySelector(".user-guides .document-markdown h1")?.textContent==="使用指南"'); assert.equal(await js('window.onboardingSample.stored()'), before);
      } else if (sample.startsWith('build')) {
        await wait('!!document.querySelector(".onboarding-build .onboarding-doc-summary")');
        await shot(sample + '-empty');
        await pick('notes.md'); await pick('notes.md'); await wait('document.body.innerText.includes("已经加过了")');
        assert.equal(await js('window.onboardingSample.record().wakeItems.length'), 1);
        await pick('tasks.md'); await shot(sample + '-two');
        const target = await js('window.onboardingSample.targetId'), selected = await js('window.onboardingSample.record().wakeItems');
        assert.deepEqual(selected.map(item => item.path), ['notes.md', 'tasks.md'].map(name => `/fixture/${target}/companion/${name}`));
        const dirs = await js('window.onboardingSample.calls.filter(row=>row[1]==="directory")'); assert.ok(dirs.every(row => row[0] === target));
        await click(sample === 'build-new' ? '建立主窗' : '使用这个主窗，继续'); await wait('window.onboardingSample.record().step==="guide"');
        const writes = await js('window.onboardingSample.calls.filter(row=>["POST","PATCH"].includes(row[2]))');
        if (sample === 'build-new') { assert.deepEqual(writes.map(row => row[1]), ['/api/login']); assert.deepEqual(writes[0][3].wakeItems, selected); }
        else assert.deepEqual(writes.map(row => row[1]), ['/api/agents/main/settings', '/api/agents/main/session/new']);
      } else if (sample.startsWith('model') || sample === 'login-files') {
        await js('[...document.querySelectorAll(".dashboard-cards button")].find(n=>n.textContent.trim().startsWith("Login")).click()');
        await wait('!!document.querySelector(".login-shell .login-option")'); await js('[...document.querySelectorAll(".login-option")].find(n=>n.textContent.trim()==="Frontend").click()'); await click('主窗'); await click('继续');
        await wait('!!document.querySelector("#login-workspace-model")');
        const option = await js('(()=>{const n=document.querySelector("#login-workspace-model");return{value:n.value,disabled:n.options[0].disabled,text:n.options[0].textContent}})()');
        assert.equal(option.disabled, ['model-none', 'model-offline'].includes(sample));
        if (sample === 'model-none') assert.ok((await js('document.body.innerText')).includes('这个工作区还没设默认模型'));
        else if (sample === 'model-offline') assert.ok((await js('document.body.innerText')).includes('Claude 在这台设备上没登录'));
        else assert.equal(option.value, 'workspace');
        await shot(sample);
        if (sample === 'login-files') { await click('继续'); await pick('notes.md'); await js(`document.querySelector('[aria-label="开窗时带上这些文件"]').scrollIntoView({block:"start"})`); await shot('login-selected-file'); }
      } else if (sample.startsWith('settings')) {
        await click(sample === 'settings-side' ? '副窗口' : '主窗口'); await click('窗口设置');
        await wait('!!document.querySelector(".window-settings")');
        if (sample === 'settings-side') assert.equal(await js(`!!document.querySelector('#settings-tab-files, .window-settings [aria-label="开窗时带上这些文件"]')`), false);
        else {
          await js('document.querySelector("#settings-tab-files").click()');
          await wait('document.querySelector(".window-settings")?.textContent.includes("手写命令")'); await pick('notes.md'); await click('保存开窗文件');
          await wait('document.body.innerText.includes("下一个新会话起带上；这一段对话里不补发。")');
          assert.equal((await js('window.onboardingSample.files("local")'))[0].mode, 'command');
          await js(`document.querySelector('.window-settings [aria-label="开窗时带上这些文件"]').scrollIntoView({block:"start"})`);
        }
        await shot(sample);
      } else { if (sample === 'receipt') await wait('document.body.innerText.includes("开窗文件：2 项")'); await shot(sample); }
      report.cases.push({ sample, calls: await js('window.onboardingSample.calls'), record: await js('window.onboardingSample.record()') });
      await win.webContents.session.clearStorageData(); win.destroy(); win = null;
    }
    assert.deepEqual(report.errors, []);
    console.log('ONBOARDING_FILES ' + JSON.stringify({ samples: report.samples.length, cases: report.cases.length, errors: report.errors }));
  } catch (error) { report.error = error.stack; console.error(error); process.exitCode = 1; }
  finally { if (win && !win.isDestroyed()) win.destroy(); fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); app.exit(process.exitCode || 0); }
};
