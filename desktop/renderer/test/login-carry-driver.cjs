const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async ({ runtime, buildDir, output, scene, width }) => {
  const home = path.join(runtime, 'home'), userData = path.join(runtime, 'user-data');
  fs.mkdirSync(userData); assert.deepEqual(fs.readdirSync(userData), []);
  app.setPath('home', home); app.setPath('appData', path.join(runtime, 'app-data')); app.setPath('userData', userData);
  const report = { scene, width, paths: { home: app.getPath('home'), userData: app.getPath('userData') }, console: [], devtools: [], network: [], screenshots: [] };
  assert.equal(report.paths.home, home); assert.equal(report.paths.userData, userData); assert.equal(process.env.HOME, home);
  let win;
  app.on('window-all-closed', () => {});
  try {
    await app.whenReady();
    win = new BrowserWindow({ show: false, width, height: width === 620 ? 640 : 1000, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, width === 620 ? 640 : 1000);
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async predicate => {
      const deadline = Date.now() + 8000;
      while (!await predicate()) { if (Date.now() > deadline) throw Error('Sample did not reach its expected state: ' + await js('document.body.innerText')); await new Promise(resolve => setTimeout(resolve, 25)); }
    };
    win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
    const urls = new Map();
    report.phase = 'create-renderer';
    await win.loadURL('about:blank');
    win.webContents.on('render-process-gone', (_event, detail) => { report.rendererGone = detail; });
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    win.webContents.debugger.on('message', (_event, method, data) => {
      if (method === 'Runtime.consoleAPICalled') report.devtools.push({ type: data.type, text: data.args.map(arg => arg.value ?? arg.description).join(' ') });
      if (method === 'Log.entryAdded') report.devtools.push({ type: data.entry.level, text: data.entry.text, url: data.entry.url });
      if (method === 'Network.requestWillBeSent') urls.set(data.requestId, data.request.url);
      if (method === 'Network.loadingFailed') report.network.push({ url: urls.get(data.requestId), error: data.errorText });
    });
    for (const domain of ['Runtime', 'Log', 'Network']) { report.phase = domain; await win.webContents.debugger.sendCommand(domain + '.enable'); }
    report.phase = 'load-component';
    await win.loadFile(path.join(buildDir, 'app.html'), { query: { scene: JSON.stringify(scene) } });
    await wait(() => js('window.loginCarrySample?.state().providers.length > 0 && !!document.querySelector(".login-connection-card")'));
    report.storageBefore = await js('window.storageBefore'); assert.equal(report.storageBefore, 0);
    await js('document.querySelector(".login-connection-card").click()');
    await js('document.querySelector(".ui-dialog-actions [data-variant=primary]").click()');
    await wait(() => js('!!document.querySelector(".login-scroll-options .login-option")'));
    const label = scene.target === 'openai' ? 'ChatGPT' : scene.target === 'kiro' ? 'Kiro' : 'Claude';
    await js(`[...document.querySelectorAll('.login-scroll-options .login-option')].find(node => node.textContent.startsWith(${JSON.stringify(label)})).click()`);
    if (scene.target === 'claude') {
      const accountName = scene.account === 'primary' ? '常用账号' : scene.account === 'new' ? '用别的账号登录' : '备用账号';
      await wait(() => js('!!document.querySelector(".login-claude-accounts")'));
      await js(`[...document.querySelectorAll('.login-claude-accounts button')].find(node => node.textContent.startsWith(${JSON.stringify(accountName)})).click()`);
    }
    await js('document.querySelector(".ui-dialog-actions [data-variant=primary]").click()');
    await wait(() => js('window.loginCarrySample.state().step === 3 && !window.loginCarrySample.state().loading'));
    if (scene.target === 'kiro') await js('document.querySelector(".login-points-confirm input").click()');
    else if (scene.target === 'openai') await js('const select=document.querySelector("#login-model");select.value="sample-model";select.dispatchEvent(new Event("change",{bubbles:true}))');
    else await js('const input=document.querySelector("#login-model-override");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"sample-model");input.dispatchEvent(new Event("input",{bubbles:true}))');
    if (scene.long) await js('for(const [selector,value] of [["#login-model-override","ABCDEFGHIJKLMNOPQRSTUVWXYZ".repeat(5)],["#login-extra-args","--add-dir /sample/"+"long-path-segment/".repeat(24)]]){const node=document.querySelector(selector);Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(node,value);node.dispatchEvent(new Event("input",{bubbles:true}))}');
    await wait(() => js('!document.querySelector(".ui-dialog-actions [data-variant=primary]").disabled'));
    assert.equal(await js('!!document.querySelector("#login-session-carry-label")'), scene.choice);
    if (scene.mode === 'transcribe') await js('document.querySelector("input[name=login-session-carry][value=transcribe]").click()');
    if (scene.changeAccount) {
      await js('[...document.querySelectorAll(".ui-dialog-actions button")].find(node=>node.textContent.includes("返回")).click()');
      await wait(() => js('loginCarrySample.state().step === 2'));
      await js('[...document.querySelectorAll(".login-claude-accounts button")].find(node=>node.textContent.startsWith("常用账号")).click()');
      await js('document.querySelector(".ui-dialog-actions [data-variant=primary]").click()');
      await wait(() => js('loginCarrySample.state().step === 3'));
      assert.equal(await js('document.querySelector("input[name=login-session-carry][value=handoff]").checked'), true);
      report.changedTargetDefault = await js('loginCarrySample.state().carryMode');
    }
    if (scene.phase) {
      await js('document.querySelector(".ui-dialog-actions [data-variant=primary]").click()');
      await wait(() => js('window.loginCarrySample.state().busy && !window.loginCarrySample.state().starting'));
      if (scene.afterAuthorization) {
        await js('loginCarrySample.authorize()');
        await wait(() => js('document.querySelector(".login-auth-status")?.textContent.includes("正在等待授权")'));
        await wait(() => js(`document.body.textContent.includes('没能打开浏览器，可以点链接再试') === ${!!scene.linkFailure}`));
        report.beforeAuthorization = await js('({authorizationVisible:!!document.querySelector(".login-auth-box"),waiting:document.querySelector(".login-auth-status").textContent,linkErrorVisible:document.body.textContent.includes("没能打开浏览器，可以点链接再试")})');
        assert.equal(report.beforeAuthorization.authorizationVisible, true);
        assert.equal(report.beforeAuthorization.linkErrorVisible, !!scene.linkFailure);
        await js('loginCarrySample.beginSwitch()');
        await wait(() => js('loginCarrySample.state().loginPhase === "switching" && !!document.querySelector(".login-carry-wait")'));
        await js('loginCarrySample.reconnect()');
        report.afterAuthorization = await js('({phase:loginCarrySample.state().loginPhase,authorizationVisible:!!document.querySelector(".login-auth-box"),waiting:document.querySelector(".login-carry-wait")?.textContent,linkErrorVisible:document.body.textContent.includes("没能打开浏览器，可以点链接再试")})');
        assert.equal(report.afterAuthorization.phase, 'switching');
        assert.equal(report.afterAuthorization.authorizationVisible, false);
        assert.equal(report.afterAuthorization.linkErrorVisible, false);
        assert.match(report.afterAuthorization.waiting, scene.mode === 'transcribe' ? /正在整理这段对话/ : /正在请旧模型写交接/);
      }
      if (scene.phase === 'authorization') {
        report.beforeAuthorization = await js('({phase:loginCarrySample.state().loginPhase,authorizationVisible:!!document.querySelector(".login-auth-box"),carryWaiting:!!document.querySelector(".login-carry-wait"),waiting:document.querySelector(".login-auth-status")?.textContent})');
        assert.equal(report.beforeAuthorization.authorizationVisible, false);
        assert.equal(report.beforeAuthorization.carryWaiting, false);
        assert.match(report.beforeAuthorization.waiting, /正在等待授权/);
      } else if (scene.phase === 'wait' && !scene.afterAuthorization) {
        await js('loginCarrySample.beginSwitch()');
        await wait(() => js('loginCarrySample.state().loginPhase === "switching" && !!document.querySelector(".login-carry-wait")'));
      } else if (scene.phase !== 'wait') {
        await js(`window.loginCarrySample.fail(${JSON.stringify(scene.phase)})`);
        await wait(() => js('!window.loginCarrySample.state().busy && !!document.querySelector(".ui-state-error")'));
      }
    }
    await js('document.fonts.ready');
    await js('console.error("sample-console-control");const missing=new Image();missing.src=new URL("sample-missing-control.png",location.href).href');
    await wait(async () => report.devtools.some(entry => entry.text === 'sample-console-control') && report.network.some(entry => entry.url?.endsWith('/sample-missing-control.png')));
    assert.ok(report.console.some(entry => entry.message === 'sample-console-control'));
    const geometry = () => {
      const rect = node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
      const layers = [document.documentElement, document.body, document.querySelector('.ui-dialog'), document.querySelector('.ui-dialog-body')];
      const group = document.querySelector('#login-session-carry-label')?.parentElement;
      return { width: innerWidth, height: innerHeight, dialog: rect(document.querySelector('.ui-dialog')), body: rect(document.querySelector('.ui-dialog-body')), footer: rect(document.querySelector('.ui-dialog-actions')), group: group && rect(group), overflow: layers.some(node => node.scrollWidth > node.clientWidth), options: group ? [...group.querySelectorAll('label')].map(node => ({ ...rect(node), checked: node.querySelector('input').checked, disabled: node.querySelector('input').disabled })) : [] };
    };
    await js('window.overflowControl=document.createElement("div");overflowControl.style.cssText="width:200vw;height:1px;flex-shrink:0";document.querySelector(".ui-dialog-body").append(overflowControl)');
    report.overflowPositive = (await js(`(${geometry})()`)).overflow; assert.equal(report.overflowPositive, true);
    await js('overflowControl.remove()');
    const capture = async suffix => {
      await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      const current = await js(`(${geometry})()`);
      assert.equal(current.width, width); assert.equal(current.overflow, false);
      assert.ok(current.dialog.x >= 0 && current.dialog.right <= current.width && current.dialog.y >= 0 && current.dialog.bottom <= current.height);
      assert.ok(current.footer.y >= current.body.bottom - 1 && current.footer.bottom <= current.height);
      const file = `${scene.name}-${width}${suffix}.png`;
      fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
      report.screenshots.push(file); report.geometry = current;
    };
    if (scene.phase && !['wait', 'authorization'].includes(scene.phase)) await js('document.querySelector(".ui-state-error").scrollIntoView({block:"start"})');
    else if (scene.choice) await js('document.querySelector("#login-session-carry-label").parentElement.scrollIntoView({block:"center"})');
    await capture('');
    if (width === 620 && scene.choice && (scene.phase && !['wait', 'authorization'].includes(scene.phase) || scene.long)) {
      await js('document.querySelector("#login-session-carry-label").parentElement.scrollIntoView({block:"center"})');
      await capture('-choices');
    }
    if (scene.name === 'family' && width === 1100) {
      const target = await js('(()=>{const r=document.querySelector("input[name=login-session-carry][value=transcribe]").getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');
      win.webContents.sendInputEvent({ type: 'mouseMove', ...target }); await capture('-hover');
      win.webContents.sendInputEvent({ type: 'mouseDown', ...target, button: 'left', clickCount: 1 }); await capture('-pressed');
      win.webContents.sendInputEvent({ type: 'mouseUp', ...target, button: 'left', clickCount: 1 });
      await wait(() => js('window.loginCarrySample.state().carryMode === "transcribe"'));
      await js('document.querySelector("[aria-label=关闭登录]").focus()');
      for (let index = 0; index < 12 && !await js('document.activeElement?.name === "login-session-carry"'); index++) {
        for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await js('Promise.resolve()');
      }
      assert.equal(await js('document.activeElement?.name === "login-session-carry"'), true);
      report.keyboardFocus = await js('(()=>{const s=getComputedStyle(document.activeElement);return{outline:s.outline,shadow:s.boxShadow,focusVisible:document.activeElement.matches(":focus-visible")}})()');
      assert.equal(report.keyboardFocus.focusVisible, true); await capture('-focus');
      for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
      await wait(() => js('window.loginCarrySample.state().carryMode === "handoff"'));
      report.keyboardChangedChoice = true;
    }
    report.appearance = await js(`(() => {
      const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
      const rgba=color=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data]};
      const blend=(front,back)=>front.slice(0,3).map((v,i)=>v*front[3]/255+back[i]*(1-front[3]/255));
      const background=node=>{const chain=[];for(let n=node;n;n=n.parentElement)chain.unshift(n);return chain.reduce((color,n)=>blend(rgba(getComputedStyle(n).backgroundColor),color),[255,255,255])};
      const luminance=color=>color.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((total,v,i)=>total+v*[.2126,.7152,.0722][i],0);
      const contrast=(front,back)=>{const a=luminance(front),b=luminance(back);return(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
      return [...document.querySelectorAll('.handoff-mode-label,.handoff-mode-copy,.handoff-mode-hint,.login-description,.ui-field-label,.ui-field-hint,.ui-field-control,.ui-dialog-actions button,.ui-state-error,.login-carry-wait small')].map(node=>{const s=getComputedStyle(node),bg=background(node);return{tag:node.tagName,className:node.className,text:node.textContent.slice(0,100),font:s.fontSize,lineHeight:s.lineHeight,color:s.color,background:s.backgroundColor,border:s.borderColor,outline:s.outline,shadow:s.boxShadow,disabled:node.disabled===true,textContrast:contrast(blend(rgba(s.color),bg),bg),borderContrast:contrast(blend(rgba(s.borderColor),background(node.parentElement)),background(node.parentElement))}});
    })()`);
    const state = await js('(()=>{const s=loginCarrySample.state();return{step:s.step,carryMode:s.carryMode,model:s.model,modelOverride:s.modelOverride,extraArgs:s.extraArgs,effort:s.effort,claudeAccountId:s.claudeAccountId,error:s.error,busy:s.busy}})()');
    report.state = state; report.requests = await js('loginCarrySample.requests');
    if (scene.phase) assert.equal(report.requests.filter(row => row.route === '/api/login').length, 1);
    if (scene.phase && !['wait', 'authorization'].includes(scene.phase)) { assert.equal(state.step, 3); assert.equal(state.carryMode, 'transcribe'); assert.ok(state.error); }
    const unexpected = report.devtools.filter(entry => entry.type === 'error' && entry.text !== 'sample-console-control' && !entry.url?.endsWith('/sample-missing-control.png'));
    assert.deepEqual(unexpected, []);
    assert.equal(report.network.length, 1); assert.ok(report.network[0].url.endsWith('/sample-missing-control.png'));
    assert.equal(await js('!!loginCarrySample.error'), false);
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally {
    fs.writeFileSync(path.join(output, `${scene.name}-${width}.json`), JSON.stringify(report, null, 2));
    if (win && !win.isDestroyed()) { if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach(); win.destroy(); } app.exit(process.exitCode || 0);
  }
};
