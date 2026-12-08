import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));
const DRIVER = String.raw`const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), dir = process.argv[2], scene = process.argv[3];
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
let win; const checks = [], delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = async source => {
  const result = await win.webContents.executeJavaScript('(async()=>{try{return {value:await eval(' + JSON.stringify(source) + ')}}catch(error){return {error:error.stack}}})()', true);
  if (result.error) throw Error(result.error + '\nSource: ' + source);
  return result.value;
};
const wait = async source => { for (let i = 0; i < 200; i++) { if (await js(source)) return; await delay(25); } throw Error('Timed out: ' + source); };
const check = (name, pass, info) => { checks.push({ name, pass: !!pass, info }); if (!pass) throw Error(name + ': ' + JSON.stringify(info)); };
const settle = () => delay(100);
const setText = (selector, value) => js('(()=>{const n=document.querySelector(' + JSON.stringify(selector) + ');Object.getOwnPropertyDescriptor(Object.getPrototypeOf(n),"value").set.call(n,' + JSON.stringify(value) + ');n.dispatchEvent(new Event("input",{bubbles:true}));})()');
app.whenReady().then(async () => { try {
  check('native home/userData隔离', app.getPath('home') === dir + '/home' && app.getPath('userData') === dir + '/user-data');
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  console.log('MOBILE_INPUT_STAGE loading ' + scene);
  await win.loadFile(dir + '/index.html', { hash: scene }); win.setContentSize(390, 844);
  console.log('MOBILE_INPUT_STAGE loaded ' + scene);
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Page.enable');
  await win.webContents.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
  console.log('MOBILE_INPUT_STAGE picker-intercepted ' + scene);
  await wait('window.innerWidth===390 && window.innerHeight===844 && !!document.querySelector(".mobile-shell")');
  if (scene === 'chat') {
    await wait('document.querySelectorAll(".chat-message").length===15'); await settle();
    await js('window.previousComposer=document.querySelector("textarea"); window.previousComposer.scrollTop=0; window.mobileProbe.set({chatKey:1})');
    await wait('document.querySelector("textarea")!==window.previousComposer');
    check('切回窗口时草稿末行立刻可见、不抢焦点', await js('(()=>{const t=document.querySelector("textarea");return t.value.endsWith("第60行 草稿保留在原处") && t.scrollHeight>t.clientHeight && t.scrollHeight-t.clientHeight-t.scrollTop<=1 && document.activeElement!==t})()'));
    const layout = await js('(()=>{const n=document.querySelector(".mobile-messages"),r=n.getBoundingClientRect();return {client:n.clientWidth,scroll:n.scrollWidth,offenders:[...n.querySelectorAll("*")].filter(x=>x.getBoundingClientRect().right>r.right+1).slice(0,8).map(x=>({tag:x.tagName,class:x.className,right:x.getBoundingClientRect().right}))}})()');
    console.log('MOBILE_INPUT_LAYOUT ' + JSON.stringify(layout));
    check('长名字、长链接、代码和表格不撑宽消息列', layout.scroll <= layout.client, layout);
    check('宽表格在自己的容器滚动', await js('(()=>{const n=document.querySelector(".message-markdown table");return n.scrollWidth>n.clientWidth && getComputedStyle(n).overflowX==="auto"})()'));
    await js('(()=>{const n=document.querySelector(".mobile-messages");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=(n.scrollHeight-n.clientHeight)/2;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));window.savedMessageTop=n.scrollTop;const t=document.querySelector("textarea");t.focus();t.setSelectionRange(t.value.length,t.value.length);t.scrollTop=0;window.dispatchEvent(new Event("pageshow"));})()'); await settle();
    check('恢复时无须打字就能看见末行', await js('document.querySelector("textarea").scrollTop>0'));
    await js('(()=>{const t=document.querySelector("textarea"),p=t.value.indexOf("第21行");t.setSelectionRange(p,p);t.scrollTop=0;window.dispatchEvent(new Event("pageshow"));})()'); await settle();
    const caret = await js('(()=>{const t=document.querySelector("textarea"),s=getComputedStyle(t),top=20*parseFloat(s.lineHeight)+parseFloat(s.paddingTop)-t.scrollTop;return {start:t.selectionStart,expected:t.value.indexOf("第21行"),visible:top>=0&&top+parseFloat(s.lineHeight)<=t.clientHeight,atEnd:t.scrollTop>=t.scrollHeight-t.clientHeight}})()');
    check('中段选择保留且光标行可见，不跳草稿末尾', caret.start === caret.expected && caret.visible && !caret.atEnd, caret);
    check('校准输入不把阅读位置拉到底', await js('document.querySelector(".mobile-messages").scrollTop===window.savedMessageTop'));
    const keyboard = open => js('window.keyboardGeometry(' + open + ')').then(settle);
    await keyboard(true);
    check('键盘升起时仍在读旧消息，光标行留在可见输入框内', await js('(()=>{const m=document.querySelector(".mobile-messages"),t=document.querySelector("textarea"),s=getComputedStyle(t);const y=20*parseFloat(s.lineHeight)+parseFloat(s.paddingTop)-t.scrollTop,r=t.getBoundingClientRect();return m.scrollTop===window.savedMessageTop&&y>=0&&y+parseFloat(s.lineHeight)<=t.clientHeight&&r.bottom<=window.visualViewport.height})()'));
    await keyboard(false);
    check('收键盘后仍在原来的阅读位置', await js('document.querySelector(".mobile-messages").scrollTop===window.savedMessageTop'));
    await js('(()=>{const n=document.querySelector(".mobile-messages");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:120}));n.scrollTop=n.scrollHeight;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()'); await settle();
    for (const open of [true, false]) {
      const readBottom = () => js('(()=>{const m=document.querySelector(".mobile-messages");return {scrollHeight:m.scrollHeight,clientHeight:m.clientHeight,scrollTop:m.scrollTop,ratio:devicePixelRatio}})()');
      const before = await readBottom();
      await keyboard(open);
      let bottom = await readBottom();
      for (let i = 0; i < 200 && bottom.scrollHeight-bottom.clientHeight-bottom.scrollTop>1; i++) { await delay(25); bottom = await readBottom(); }
      check('原本贴底时键盘起落仍贴底', bottom.scrollHeight-bottom.clientHeight-bottom.scrollTop<=1, {open,before,bottom});
    }
    await js('document.querySelector("textarea").blur();window.dispatchEvent(new Event("pageshow"))'); await settle();
    check('未编辑时恢复不会抢回焦点', await js('document.activeElement!==document.querySelector("textarea")'));
    await js('window.mobileProbe.set({attachments:[{id:"original",file:new File(["kept"],"original.txt",{type:"text/plain"})}]})'); await settle();
    check('一个原生选择入口', await js('document.querySelectorAll(".mobile-composer input[type=file]").length===1 && !document.querySelector(".mobile-attachment-menu")'));
    await js('(()=>{const p=document.querySelector("input[type=file]");window.pickerCalls=0;p.showPicker=()=>{window.pickerCalls++;window.pickerOpenHeight=parseFloat(document.documentElement.style.getPropertyValue("--mobile-height"));};const t=document.querySelector("textarea"),b=document.querySelector("[aria-label=添加图片或文件]");t.focus();t.setSelectionRange(40,40);window.keyboardGeometry(true);b.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"touch"}));b.focus();b.click();b.click();})()');
    check('键盘仍在收起时不提前打开，也不重复排队', await js('window.pickerCalls===0'));
    await keyboard(false);
    check('沿唯一视口恢复通知打开一次原生选择器，不使用固定延时', await js('window.pickerCalls===1 && window.pickerOpenHeight===document.documentElement.clientHeight'));
    await js('(()=>{const p=document.querySelector("input[type=file]"),d=new DataTransfer();d.items.add(new File(["new"],"next.txt",{type:"text/plain"}));p.files=d.files;p.dispatchEvent(new Event("change",{bubbles:true}));})()'); await settle();
    check('原生结果交原附件入口，不清旧附件或草稿', await js('window.mobileProbe.state.adds[0]?.[0]?.name==="next.txt" && !!document.querySelector(".remove-attachment") && document.querySelector("textarea").value.startsWith("第1行")'));
    check('选文件后恢复原中段选择', await js('document.activeElement===document.querySelector("textarea") && document.querySelector("textarea").selectionStart===40'));
    await js('document.querySelector("[aria-label=继续添加附件]").click();document.querySelector("input[type=file]").dispatchEvent(new Event("cancel"))'); await settle();
    check('预览加号复用同一入口，取消不送文件或丢旧内容', await js('window.pickerCalls===2 && window.mobileProbe.state.adds.length===1 && window.mobileProbe.state.attachments.length===1'));
    await js('document.querySelector("textarea").blur();document.querySelector("[aria-label=继续添加附件]").click();document.querySelector("input[type=file]").dispatchEvent(new Event("cancel"))'); await settle();
    check('未编辑时取消选择不召回键盘焦点', await js('document.activeElement!==document.querySelector("textarea") && window.mobileProbe.state.adds.length===1 && window.pickerCalls===3'));
    await js('(()=>{const t=document.querySelector("textarea"),b=document.querySelector("[aria-label=添加图片或文件]");window.leavingComposer=t;t.focus();window.keyboardGeometry(true);b.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"touch"}));b.click();window.mobileProbe.set({chatKey:2});})()');
    await wait('document.querySelector("textarea")!==window.leavingComposer');
    await keyboard(false);
    check('等收键盘时离开原窗口，不再迟到打开旧选择器', await js('window.pickerCalls===3'));
    await js('window.mobileProbe.set({draft:"",attachments:[]})'); await settle();
    check('运行中空稿是打断且可点', await js('document.querySelector(".mobile-send").getAttribute("aria-label")==="打断" && !document.querySelector(".mobile-send").disabled'));
    await js('document.querySelector(".mobile-send").click();document.querySelector(".mobile-send").click()'); await settle();
    check('中断请求互斥且只指向当前窗', await js('window.mobileProbe.state.aborts.length===1 && window.mobileProbe.state.aborts[0]==="one"'));
    await js('window.mobileProbe.resolveAbort()'); await settle();
    check('不把请求完成假切成idle', await js('window.mobileProbe.state.running && document.querySelector(".mobile-send").getAttribute("aria-label")==="打断"'));
    await js('window.mobileProbe.set({draft:"插一句"})'); await settle(); await js('document.querySelector(".mobile-send").click()'); await settle();
    check('运行中有文字只插话，不先中断', await js('window.mobileProbe.state.aborts.length===1 && window.mobileProbe.state.sends.length===1 && window.mobileProbe.state.sends[0].text==="插一句"'));
    await js('window.mobileProbe.set({draft:"",attachments:[{id:"only",file:new File(["x"],"only.txt",{type:"text/plain"})}]})'); await settle(); await js('document.querySelector(".mobile-send").click()'); await settle();
    check('仅附件也走发送，不走中断', await js('window.mobileProbe.state.aborts.length===1 && window.mobileProbe.state.sends.length===2 && window.mobileProbe.state.sends[1].attachments.length===1'));
  } else if (scene === 'settings') {
    await wait('!!document.querySelector(".window-settings[open]")');
    check('手机去说明与legend、不可改MCP组', await js('!document.querySelector(".window-settings .profile-description") && !document.querySelector(".window-settings legend") && !document.querySelector("#local-mcp-label")'));
    check('默认选模型，其他面板收起', await js('document.querySelector("[role=tab][aria-selected=true]").textContent==="模型" && document.querySelectorAll("[role=tabpanel]:not([hidden])").length===1 && !!document.querySelector("#settings-panel-model [data-choice=model]")'));
    await js('document.querySelector("#settings-tab-model").focus()');
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await wait('document.activeElement.id==="settings-tab-tools" && !document.querySelector("#settings-panel-tools").hidden');
    check('顶上一排标签可键盘切换，控件不越出面板', await js('(()=>{const t=document.querySelector(".settings-tabs"),p=document.querySelector(".settings-tab-pages");return t.getBoundingClientRect().bottom<=p.getBoundingClientRect().top && t.firstElementChild.getBoundingClientRect().right<=t.lastElementChild.getBoundingClientRect().left && p.scrollWidth<=p.clientWidth})()'));
    await js('document.querySelector("#settings-tab-session").click()');
    check('窗口设置保留同源只读用量', await js('(()=>{const n=document.querySelector("#settings-panel-session:not([hidden]) .settings-usage");return n&&/Session:/.test(n.textContent)&&/12.5%/.test(n.textContent)&&/24.0 tok\\/s/.test(n.textContent)&&/压缩2 次/.test(n.textContent)&&!n.querySelector("button")})()'));
    await js('document.querySelector("#settings-tab-wake").click()'); await setText('#wake-message', '换页不丢的草稿');
    await js('document.querySelector("#settings-tab-model").click();document.querySelector("#settings-tab-wake").click()');
    check('自主唤醒保留草稿及叫醒设置', await js('!!document.querySelector("#settings-panel-wake:not([hidden]) #lifetick-label") && document.querySelector("#wake-message").value==="换页不丢的草稿"'));
    await js('document.querySelector("#settings-tab-model").click()');
    check('两个独立保存按钮都简称保存', await js('[...document.querySelectorAll(".auto-wash-controls button,.wake-message-setting button")].filter(n=>n.textContent==="保存").length===2'));
    console.log('MOBILE_SETTINGS_STYLES ' + JSON.stringify(await js('(()=>{const s=n=>{const r=getComputedStyle(n),b=n.getBoundingClientRect();return {font:r.fontSize,lineHeight:r.lineHeight,width:b.width,height:b.height}};return {label:s(document.querySelector("#permission-label")),aux:s(document.querySelector("#permission-consequence")),input:s(document.querySelector("#wake-message")),switch:s(document.querySelector(".ui-switch"))}})()')));
    check('手机开关只留可见轨道并保留原状态语义', await js('[...document.querySelectorAll(".ui-switch")].every(n=>n.getAttribute("role")==="switch"&&n.hasAttribute("aria-checked")&&!n.querySelector(".ui-switch-state")&&getComputedStyle(n.querySelector(".ui-switch-track")).display!=="none")'));
    await js('document.querySelector("[data-choice=model]").click()'); await wait('!!document.querySelector(".model-custom input")');
    await js('document.querySelector(".model-custom input").focus()');
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await wait('!document.querySelector(".model-custom")');
    check('Escape只关闭内层型号菜单，不丢整个窗口设置', await js('!!document.querySelector(".window-settings[open]")'));
    await js('document.querySelector("[data-choice=model]").click()'); await wait('!!document.querySelector(".model-custom input")');
    await js('window.mobileProbe.set({failSave:true})'); await setText('.model-custom input', 'custom-model'); await js('document.querySelector(".model-custom button").click()'); await wait('document.querySelector(".window-settings [role=alert]")?.textContent.includes("合成的保存失败")');
    check('模型保存失败保留输入，不假成功', await js('document.querySelector(".model-custom input").value==="custom-model" && window.mobileProbe.state.model==="sample-model"'));
    await js('window.mobileProbe.set({failSave:false})'); await js('document.querySelector(".model-custom button").click()'); await wait('!document.querySelector(".model-custom")');
    check('只改当前登录下model字段', await js('window.mobileProbe.state.model==="custom-model"&&Object.keys(window.mobileProbe.state.saves.at(-1)).join() === "model" && window.mobileProbe.state.modelReads.every(route=>route==="/api/login/models?provider=sample-provider")'));
    await js('window.mobileProbe.set({deferSave:true});document.querySelector("[data-choice=model]").click()'); await wait('!!document.querySelector(".model-custom input")'); await setText('.model-custom input', 'late-model'); await js('document.querySelector(".model-custom button").click()'); await wait('typeof window.mobileProbe.resolveSave==="function"');
    await js('window.mobileProbe.set({revision:2});window.mobileProbe.resolveSave({model:"late-model"})'); await settle();
    check('旧连接晚回执不关当前输入、不报成功', await js('document.querySelector(".model-custom input")?.value==="late-model"&&!document.querySelector(".window-settings").textContent.includes("已保存")'));
  } else {
    await wait('!!document.querySelector(".mobile-send")');
    check('群里没有停止全员入口', await js('document.querySelector(".mobile-send").getAttribute("aria-label")!=="打断" && !document.querySelector("[aria-label*=停止全员]")'));
  }
  fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass:true, checks }));
} catch(error) { fs.writeFileSync(dir + '/result.json',JSON.stringify({pass:false,error:error.stack,checks})); } finally { app.quit(); } });`;

for (const scene of ['chat', 'settings', 'group']) test(`mobile input/settings real layout: ${scene}`, { timeout: 150000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-input-settings-'));
  try {
    for (const name of ['home', 'user-data', 'claude', 'tmp']) mkdirSync(path.join(dir, name));
    await build({ entryPoints: [path.join(renderer, 'test/mobile-input-settings-entry.jsx')], bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.ttf': 'file', '.otf': 'file' }, plugins: [{ name: 'assets-root', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }] });
    writeFileSync(path.join(dir, 'index.html'), `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="app"></div><script>
      const viewport = Object.assign(new EventTarget(), { height: innerHeight, width: innerWidth, offsetTop: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { value: viewport });
      window.keyboardGeometry = open => {
        viewport.height = innerHeight * (open ? 0.55 : 1);
        viewport.dispatchEvent(new Event('resize'));
        window.dispatchEvent(new Event('scroll'));
        viewport.dispatchEvent(new Event('scroll'));
      };
      window.addEventListener('resize', () => Object.assign(viewport, { height: innerHeight, width: innerWidth }));
    </script><script type="module" src="./app.js"></script>`);
    writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, scene], { encoding: 'utf8', timeout: 30000, env: testElectronEnv({ home: path.join(dir, 'home'), claudeConfig: path.join(dir, 'claude'), tmp: path.join(dir, 'tmp') }) });
    if (result.stdout) console.log(result.stdout.trim());
    assert.equal(result.status, 0, String(result.error || result.stderr.slice(-1500)));
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
