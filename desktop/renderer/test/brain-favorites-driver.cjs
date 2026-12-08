const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const contrast = require('./rendered-contrast.cjs');

module.exports = async ({ runtime, buildDir, output, scene, width }) => {
  const home = path.join(runtime, 'home'), data = path.join(runtime, 'data');
  fs.mkdirSync(data); assert.deepEqual(fs.readdirSync(data), []);
  app.setPath('home', home); app.setPath('appData', path.join(runtime, 'app-data')); app.setPath('userData', data);
  assert.equal(process.env.HOME, home); assert.equal(app.getPath('userData'), data);
  const report = { scene, width, paths: { home: app.getPath('home'), data: app.getPath('userData') }, console: [] };
  let win;
  try {
    await app.whenReady();
    win = new BrowserWindow({ width, height: 800, useContentSize: true, show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async code => { const until = Date.now() + 6000; while (!await js(code)) { if (Date.now() > until) throw Error('Timed out: ' + code + '\n' + await js('document.body.innerText')); await new Promise(resolve => setTimeout(resolve, 25)); } };
    await win.loadURL('data:text/html,' + encodeURIComponent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">'));
    win.webContents.debugger.attach('1.3');
    win.webContents.debugger.on('message', (_event, method, data) => {
      if (method === 'Runtime.consoleAPICalled') report.console.push({ type: data.type, text: data.args.map(arg => arg.value ?? arg.description).join(' ') });
      if (method === 'Runtime.exceptionThrown') report.console.push({ type: 'error', text: data.exceptionDetails.text });
      if (method === 'Log.entryAdded') report.console.push({ type: data.entry.level, text: data.entry.text });
    });
    for (const domain of ['Runtime', 'Log']) await win.webContents.debugger.sendCommand(domain + '.enable');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await win.loadFile(path.join(buildDir, 'index.html'), { query: { scene } });
    report.storageBefore = await js('window.storageBefore'); assert.equal(report.storageBefore, 0);
    await wait('!!document.querySelector("[aria-label=选择模型]")');
    report.adjacentBefore = await js('JSON.stringify(document.querySelector("textarea").getBoundingClientRect())');
    await js('document.querySelector("[aria-label=选择模型]").click()');
    if (scene === 'loading') {
      await wait('!!document.querySelector(".brain-favorites .ui-state-loading") && !!favoriteSample.finishRead');
      report.loading = await js('document.querySelector(".brain-favorites .ui-state-loading").textContent');
      fs.writeFileSync(path.join(output, `${scene}-${width}-reading.png`), (await win.webContents.capturePage()).toPNG());
      await js('favoriteSample.finishRead()');
    }
    await wait('!!document.querySelector(".brain-favorites button") && !document.querySelector(".brain-favorites .ui-state-loading")');
    const click = text => js(`[...document.querySelectorAll('.brain-favorites button')].find(node => node.textContent === ${JSON.stringify(text)}).click()`);
    if (['candidates', 'claude', 'full', 'magpie'].includes(scene)) await click('添加常用模型');
    if (scene === 'magpie') {
      await js(`document.querySelector('[id^="favorite-provider-"]').value='magpie'; document.querySelector('[id^="favorite-provider-"]').dispatchEvent(new Event('change', {bubbles:true}));`);
      await wait('document.querySelectorAll("input[type=search]").length === 2');
      const type = (index, value) => js(`(()=>{const input=document.querySelectorAll('input[type=search]')[${index}];Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
      await type(0, '型号 37'); await wait('[...document.querySelectorAll(".favorite-candidates .choice-option")].map(node=>node.textContent).join()==="Magpie · Magpie 型号 37"');
      await type(1, 'nothing'); await wait('document.querySelector(".choice-popover > .model-search")?.textContent.includes("没有匹配的型号")');
      report.search = await js('[...document.querySelectorAll(".choice-popover .model-search")].map(node=>node.textContent)');
      await type(1, '');
    }
    if (scene === 'claude') await js(`document.querySelector('[id^="favorite-provider-"]').value='claude'; document.querySelector('[id^="favorite-provider-"]').dispatchEvent(new Event('change', {bubbles:true}));`);
    if (scene === 'carry') await click('sonnetClaude · second@example.test');
    if (scene === 'full') {
      await click('ChatGPT · GPT-6'); await wait('document.querySelector(".brain-favorites")?.textContent.includes("另有 2 个所在的账号没登录，登录后才能看到、删掉")');
      assert.equal(await js('document.querySelectorAll(".favorite-row").length'), 10);
      assert.equal(await js('favoriteSample.requests.filter(row=>row.route==="/api/brain-favorites" && row.method==="GET").length'), 2);
    }
    if (scene === 'busy') { await click('GPT-6 AstraChatGPT✓'); await wait('document.querySelector(".brain-favorites")?.textContent.includes("窗口还在忙")'); }
    report.state = await js(`({text:document.querySelector('.brain-favorites').textContent,selected:[...document.querySelectorAll('.brain-favorites [aria-pressed=true]')].map(node=>node.textContent),defaultCarry:document.querySelector('.brain-favorites input:checked')?.value,requests:favoriteSample.requests})`);
    if (scene === 'carry') assert.equal(report.state.defaultCarry, 'handoff');
    if (scene === 'empty') assert.equal(await js('document.querySelectorAll(".brain-favorites button").length'), 1);
    const rect = await js(`(()=>{const r=document.querySelector('.brain-favorites button:not(:disabled)').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
    await wait('!!document.querySelector(".brain-favorites button:hover")');
    report.hover = true;
    if (scene === 'filled') fs.writeFileSync(path.join(output, `${scene}-${width}-hover.png`), (await win.webContents.capturePage()).toPNG());
    win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', x: Math.round(rect.x), y: Math.round(rect.y), clickCount: 1 });
    report.pressed = await js('!!document.querySelector(".brain-favorites button:active")');
    if (scene === 'filled') fs.writeFileSync(path.join(output, `${scene}-${width}-pressed.png`), (await win.webContents.capturePage()).toPNG());
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 1, y: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', x: 1, y: 1, clickCount: 1 });
    await js('document.querySelector("[aria-label=选择模型]").focus()');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    report.keyboard = await js('({inPanel:!!document.activeElement.closest(".brain-favorites"),visible:document.activeElement.matches(":focus-visible"),shadow:getComputedStyle(document.activeElement).boxShadow})');
    report.scrollers = await js('[document.querySelector(".choice-popover"),...document.querySelectorAll(".choice-popover *")].filter(node=>["auto","scroll"].includes(getComputedStyle(node).overflowY)&&node.scrollHeight>node.clientHeight).map(node=>node.className)');
    assert.ok(report.scrollers.every(name => name === 'choice-popover'), JSON.stringify(report.scrollers));
    if (scene === 'magpie') {
      assert.deepEqual(report.scrollers, ['choice-popover']);
      await js('document.querySelector(".choice-popover").scrollTop = 1e6');
      report.saveVisible = await js('(()=>{const p=document.querySelector(".choice-popover").getBoundingClientRect(),b=[...document.querySelectorAll(".choice-popover button")].find(n=>n.textContent==="保存型号").getBoundingClientRect();return b.top>=p.top&&b.bottom<=p.bottom})()');
      assert.equal(report.saveVisible, true);
    }
    report.geometry = await js(`(()=>{const r=document.querySelector('.choice-popover').getBoundingClientRect();return {width:innerWidth,height:innerHeight,pageOverflow:document.documentElement.scrollWidth>innerWidth,panelInView:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}})()`);
    assert.equal(report.geometry.pageOverflow, false); assert.equal(report.geometry.panelInView, true);
    report.adjacentAfter = await js('JSON.stringify(document.querySelector("textarea").getBoundingClientRect())');
    assert.equal(report.adjacentBefore, report.adjacentAfter);
    report.contrasts = await js(`(${contrast.toString()})([['text','.brain-favorites .choice-title,.brain-favorites button:not(:disabled),.favorite-target,.brain-favorites .handoff-mode-label,.brain-favorites .handoff-mode-copy,.brain-favorites [role=alert]'],['icon','.favorite-remove:not(:disabled) svg,.brain-favorites .choice-check']])`);
    report.targets = await js('[...document.querySelectorAll(".brain-favorites button:not(:disabled)")].map(node=>({label:node.getAttribute("aria-label")||node.textContent,width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height}))');
    await new Promise(resolve => setTimeout(resolve, 120));
    fs.writeFileSync(path.join(output, `${scene}-${width}.png`), (await win.webContents.capturePage()).toPNG());
    assert.deepEqual(report.console.filter(row => ['error', 'warning'].includes(row.type)), []);
    if (scene === 'carry') {
      await js('document.querySelector(".brain-favorites input[value=transcribe]").click()'); await click('更换模型');
      await wait('!document.querySelector(".choice-popover")');
      report.transcribeRequest = await js('favoriteSample.requests.at(-1)'); assert.equal(report.transcribeRequest.body.carry, 'transcribe');
      await wait('document.activeElement?.matches("[data-choice=model]")'); report.switchedFocusReturned = true;
    }
    if (scene === 'filled') {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await wait('!document.querySelector(".choice-popover")'); report.escapeReturnedFocus = await js('document.activeElement.getAttribute("aria-label") === "选择模型"'); assert.equal(report.escapeReturnedFocus, true);
    }
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally { fs.writeFileSync(path.join(output, `${scene}-${width}.json`), JSON.stringify(report, null, 2)); win?.destroy(); app.exit(report.error ? 1 : 0); }
};
