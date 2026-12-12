const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async function({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data');
  assert.equal(process.env.HOME, home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') }; assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { paths, samples: [], storage: [], console: [] }, delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions); let win;
  try {
    for (const width of [1440, 1100]) for (const kind of ['main-exists', 'no-main', 'existing-line', 'new-topic', 'readonly', 'project-error', 'existing-side', 'rejected', 'queued', 'legacy', 'both-blocked', 'side-blocked', 'no-threads', 'settings-entry', 'settings-launch', 'settings-back', 'kiro-effort']) {
      const context = `${width}-${kind}`, storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage); report.storage.push({ context, path: storage });
      win = new BrowserWindow({ show: false, width, height: 1000, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, 1000);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + ' ' + await js('document.body.innerText')); };
      await win.loadFile(path.join(scene, 'index.html'));
      await wait('!!window.mountOpening && !!document.querySelector(".window-select")');
      await js('document.querySelector(".window-select").click()');
      await wait('!!document.querySelector(".desktop:not([hidden]) .inspector-toggle")');
      await js('document.querySelector(".desktop:not([hidden]) .inspector-toggle").click()');
      await js(`mountOpening(${JSON.stringify(kind)})`);
      await wait('!!document.querySelector(".login-shell[open]") && !openingFlow.state.loading');
      if (!kind.startsWith('settings-')) await wait(kind === 'project-error' ? 'openingFlow.state.openingStatus === "failed"' : '["ready","legacy"].includes(openingFlow.state.openingStatus)');
      await js(`prepareOpening(${JSON.stringify(kind)})`);
      assert.equal(await js('openingScene.requests.includes("/api/projects/candidates")'), false);
      if (kind === 'settings-back') {
        await js('[...document.querySelectorAll(".login-shell button")].find(n=>n.textContent==="返回").click()');
        await wait('openingFlow.state.step === 0');
      }
      await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      if (kind === 'kiro-effort') {
        await js('document.querySelector("#login-effort").focus()');
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
      }
      const item = await js(`(() => {
        const rect = node => { const r = node.getBoundingClientRect(); return { x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height }; };
        const dialog=document.querySelector('.login-shell[open]'), opening=document.querySelector('.login-opening');
        const notes=[...document.querySelectorAll('.login-opening-note')].map(n=>({text:n.textContent,font:parseFloat(getComputedStyle(n).fontSize),rect:rect(n)}));
        const fields=[...document.querySelectorAll('.login-opening .ui-field-control')].map(n=>({id:n.id,rect:rect(n),scrollWidth:n.scrollWidth,clientWidth:n.clientWidth}));
        const buttons=[...document.querySelectorAll('.login-opening .ui-button,.login-opening-next')].map(n=>({text:n.textContent,rect:rect(n),scrollWidth:n.scrollWidth,clientWidth:n.clientWidth}));
        const probe=document.createElement('span');probe.style.fontSize='var(--font-aux)';document.body.appendChild(probe);const aux=parseFloat(getComputedStyle(probe).fontSize);probe.remove();
        return {viewport:{width:innerWidth,height:innerHeight},dialog:dialog&&rect(dialog),notes,fields,buttons,aux,segment:opening?.querySelector('[role=group]')&&rect(opening.querySelector('[role=group]')),text:dialog?.innerText,step:openingFlow.state.step,windowId:openingFlow.state.windowId,problem:openingFlow.opening.problem(),nextDisabled:document.querySelector('.login-opening-next')?.disabled,notice:document.querySelector('.live-notice')?.textContent,initialStorage:openingScene.initialStorage,requests:openingScene.requests,closed:openingScene.closed,selected:openingScene.selected,sidebar:!!document.querySelector('.sidebar:not([hidden])'),inspector:!!document.querySelector('.desktop:not([hidden]) .inspector-toggle[aria-expanded=true]')};
      })()`);
      Object.assign(item, { context, kind, file: `${label}-${context}.png` }); report.samples.push(item);
      assert.deepEqual(item.viewport, { width, height: 1000 }); assert.equal(item.initialStorage, 0); assert.equal(item.sidebar, true); assert.equal(item.inspector, true);
      if (screenshots) fs.writeFileSync(path.join(output, item.file), (await win.webContents.capturePage()).toPNG());
      if (kind.startsWith('settings-')) {
        assert.equal(item.windowId, 'sample'); assert.equal(item.step, kind === 'settings-back' ? 0 : kind === 'settings-entry' ? 1 : 3);
        assert.equal(item.requests.includes('/api/window-open-options'), false);
        if (kind === 'settings-launch') assert.match(item.text, /将更换 样鼠 的模型/);
      }
      if (label === 'after') {
        if (kind === 'settings-back') assert.match(item.text, /给 样鼠 更换模型/);
        if (item.step === 0 && !item.windowId) assert.equal(await js('document.querySelector("#login-title").textContent'), '选择工作区');
        if (!kind.startsWith('settings-') && !['rejected', 'queued'].includes(kind)) assert.doesNotMatch(item.text, /选择窗口|在这个工作区再开一只鼠|· 更换模型/);
        assert.equal(item.notes.some(note => /^(主窗|副窗)：/.test(note.text)), false, 'removed parallel gate notes');
        if (kind === 'both-blocked') { assert.equal(item.nextDisabled, true); assert.equal(item.notes.filter(note => note.text === '这个工作区还没有家里身份').length, 1); }
        if (kind === 'side-blocked') assert.equal(item.notes.some(note => note.text === '这个工作区还没有家里身份'), false);
        if (['main-exists', 'new-topic', 'no-threads', 'both-blocked'].includes(kind)) {
          assert.ok(item.fields.some(field => field.id === 'login-new-topic'));
          assert.equal(item.fields.some(field => field.id === 'login-topic-filter'), false);
        }
        if (['existing-line', 'existing-side'].includes(kind)) {
          assert.ok(item.fields.some(field => field.id === 'login-topic-filter'));
          assert.equal(item.fields.some(field => field.id === 'login-new-topic'), false);
          assert.equal(item.text.includes('供筛选排除的另一条线'), false);
        }
        if (kind === 'no-threads') assert.equal(await js('[...document.querySelectorAll(".login-opening button")].find(n=>n.textContent==="选择已有线程").disabled'), true);
        for (const note of item.notes) { assert.equal(note.font, item.aux, note.text + ' has auxiliary role'); if (item.segment) assert.ok(note.rect.y >= item.segment.bottom, 'reason not on segmented control'); }
        for (const field of item.fields) { assert.ok(field.rect.x >= item.dialog.x && field.rect.right <= item.dialog.right, field.id); assert.ok(field.rect.width <= item.dialog.width); }
        for (const button of item.buttons) assert.ok(button.scrollWidth <= button.clientWidth + 1, button.text + ' fits');
        if (kind === 'existing-line') { assert.equal(item.fields.some(f => f.id === 'login-topic-choice'), true); assert.ok(item.text.includes('很长的线程主题')); }
        if (kind === 'new-topic') assert.ok(item.notes.some(n => n.text.includes('最近用的项目')));
        if (['new-topic', 'readonly'].includes(kind)) {
          item.newProjectAvailable = await js('!!document.querySelector(\'#login-topic-project option[value="new-project"]\')');
          assert.equal(item.newProjectAvailable, kind === 'new-topic');
          assert.equal(await js('!!document.querySelector(\'#login-topic-project option[value="archived-project"]\')'), false);
          assert.equal(item.requests.includes('/api/projects?archived=all'), true);
          assert.equal(item.requests.includes('/api/projects'), kind === 'readonly');
          if (kind === 'readonly') { assert.equal(item.nextDisabled, false); assert.deepEqual(await js('openingFlow.opening.payload()'), { topic: '新主题：把今天的想法做成可以运行的东西' }); }
        }
        if (kind === 'project-error') { assert.equal(item.nextDisabled, true); assert.match(item.text, /读不到开窗选项/); assert.equal(item.requests.includes('/api/projects'), false); }
        if (kind === 'legacy') assert.ok(item.notes.some(n => n.text.includes('后台太旧')));
        if (kind === 'queued') { assert.equal(item.dialog, null); assert.equal(item.notice, '排上队了，有空位就开'); assert.deepEqual(item.selected, []); assert.equal(item.closed, 1); }
        if (kind === 'rejected') assert.match(item.text, /home_identity_pending/);
      }
      if (label === 'after' && kind === 'new-topic') {
        const selectMode = async text => { await js(`[...document.querySelectorAll('.login-opening button')].find(n=>n.textContent===${JSON.stringify(text)}).click()`); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))'); };
        const input = async (id, value) => { await js(`(()=>{const n=document.getElementById(${JSON.stringify(id)});Object.getOwnPropertyDescriptor(n.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event(n.tagName==='SELECT'?'change':'input',{bubbles:true}));})()`); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))'); };
        await input('login-new-topic', '切回来还在的主题');
        const project = await js('document.querySelector("#login-topic-project").value');
        await selectMode('选择已有线程'); assert.equal(await js('!!document.querySelector("#login-new-topic")'), false);
        await input('login-topic-filter', '很长的线程主题');
        assert.equal(await js('document.querySelector("#login-topic-choice").options.length'), 2);
        const choice = await js('document.querySelector("#login-topic-choice").options[1].value'); await input('login-topic-choice', choice);
        await selectMode('新建主题'); assert.equal(await js('document.querySelector("#login-new-topic").value'), '切回来还在的主题');
        assert.equal(await js('document.querySelector("#login-topic-project").value'), project);
        await selectMode('选择已有线程'); assert.equal(await js('document.querySelector("#login-topic-choice").value'), choice); assert.equal(await js('document.querySelector("#login-topic-filter").value'), '很长的线程主题');
        item.switching = { newDraftRetained: true, projectRetained: true, existingChoiceRetained: true, filterRetained: true, filteredOptions: 2 };
        await selectMode('新建主题');
        const chooseProject = async value => { await js('document.querySelector("#login-topic-project").focus()'); await input('login-topic-project', value); };
        const projectInput = async (label, value) => {
          await js(`(()=>{const n=document.querySelector('.project-dialog input[aria-label="'+${JSON.stringify(label)}+'"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
          await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        };
        const cancelProject = async () => {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
          await wait('!document.querySelector(".project-dialog[open]")');
          assert.equal(await js('!!document.querySelector(".login-shell[open]")'), true);
          assert.equal(await js('document.activeElement.id'), 'login-topic-project');
        };
        await chooseProject('new-project'); await wait('!!document.querySelector(".project-dialog[open]")');
        assert.equal(await js('document.querySelector("#login-topic-project").value'), project);
        assert.equal(await js('document.querySelectorAll("dialog[open]").length'), 2);
        assert.equal(await js('document.querySelector(".login-shell .project-dialog")'), null);
        if (screenshots) fs.writeFileSync(path.join(output, `${label}-${width}-project-create.png`), (await win.webContents.capturePage()).toPNG());
        await cancelProject();
        assert.equal(await js('document.querySelector("#login-topic-project").value'), project);
        await chooseProject('');
        assert.equal(await js('document.querySelector(".login-opening-next").disabled'), false);
        assert.deepEqual(await js('openingFlow.opening.payload()'), { topic: '切回来还在的主题' });
        assert.doesNotMatch(await js('document.querySelector(".login-shell").textContent'), /新主题还需要选一个项目/);
        await chooseProject('new-project'); await wait('!!document.querySelector(".project-dialog[open]")'); await cancelProject();
        assert.equal(await js('document.querySelector("#login-topic-project").value'), '');
        await chooseProject('new-project'); await wait('!!document.querySelector(".project-dialog[open]")');
        await projectInput('名字', '现场新项目');
        await wait('document.querySelector(\'.project-dialog input[aria-label="单号前缀"]\').value === "NP"');
        await js('window.rejectProjectCreate=true;document.querySelector(".project-dialog form").requestSubmit()');
        await wait('!!document.querySelector(".project-dialog [role=alert]")');
        assert.equal(await js('document.querySelector(\'.project-dialog input[aria-label="名字"]\').value'), '现场新项目');
        await js('window.rejectProjectCreate=false;document.querySelector(".project-prefix-suggestion").click()');
        await js('document.querySelector(".project-dialog form").requestSubmit()');
        await wait('!document.querySelector(".project-dialog[open]")');
        assert.equal(await js('document.querySelector("#login-topic-project").value'), 'created-project');
        assert.equal(await js('document.querySelector("#login-topic-project option:checked").textContent'), '现场新项目');
        assert.deepEqual(await js('openingFlow.opening.payload()'), { topic: '切回来还在的主题', project: 'created-project' });
        assert.deepEqual(await js('openingScene.projectWrites'), [{ name: '现场新项目', prefix: 'NP' }, { name: '现场新项目', prefix: 'NPZ' }]);
        item.projectCreation = { noProjectContinues: true, cancelKeepsSelection: true, escapeKeepsParent: true, failureKeepsDraft: true, returnedProjectSelected: true };
        if (screenshots) fs.writeFileSync(path.join(output, `${label}-${width}-project-created.png`), (await win.webContents.capturePage()).toPNG());
      }
      console.log(context); win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(row => row.level === 'error'), [], 'real renderer Console');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
