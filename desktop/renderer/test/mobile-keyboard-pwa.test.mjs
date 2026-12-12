import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const dir = process.argv[2];
const mode = process.argv[3];
if (process.platform === 'win32') for (const name of ['disable-backgrounding-occluded-windows', 'disable-renderer-backgrounding', 'disable-background-timer-throttling']) app.commandLine.appendSwitch(name);
app.setPath('home', dir + '/home');
app.setPath('userData', dir + '/user-data');

let win;
const checks = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = async source => {
  const result = await win.webContents.executeJavaScript('(async()=>{try{return {value:await eval(' + JSON.stringify(source) + ')}}catch(error){return {error:error.stack}}})()', true);
  if (result.error) throw Error(result.error + '\nSource: ' + source);
  return result.value;
};
const wait = async (source, tries = 200) => {
  for (let i = 0; i < tries; i++) {
    if (await js(source)) return;
    await delay(20);
  }
  throw Error('Timed out: ' + source);
};
const check = (name, pass, info) => {
  checks.push({ name, pass: !!pass, info });
  if (!pass) throw Error(name + ': ' + JSON.stringify(info));
};
// 「聊天区至少留一行」的分宽：一行 44 是整像素的账，Windows 非整数缩放（测试机实测 150%）下 composer 是分数高度，
// 布局按物理像素取整后聊天区最多差一个物理像素；Mac 不管什么缩放都照旧 44 一分不让。
const minLine = async () => process.platform !== 'win32' ? 44 : 44 - (Number.isInteger(await js('window.devicePixelRatio')) ? 0 : Math.ceil(1 / await js('window.devicePixelRatio') * 1000) / 1000);

const tapEl = (selector, moveDx = 0) => js('(()=>{const el=document.querySelector(' + JSON.stringify(selector) + ');const r=el.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;const mk=(type,tx)=>new TouchEvent(type,{bubbles:true,cancelable:true,touches:type==="touchend"?[]:[new Touch({identifier:1,target:el,clientX:tx,clientY:y})],changedTouches:[new Touch({identifier:1,target:el,clientX:tx,clientY:y})]});el.dispatchEvent(mk("touchstart",x));if(' + moveDx + '!==0)el.dispatchEvent(mk("touchmove",x+' + moveDx + '));const end=mk("touchend",x+' + moveDx + ');el.dispatchEvent(end);return {defaultPrevented:end.defaultPrevented};})()');
// iOS 合成点击：按下那一下先让输入框失焦，再按失焦以后的排版判这一下落在谁身上。
const webkitTap = selector => js('(()=>{const b=document.querySelector(' + JSON.stringify(selector) + ');const r=b.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;b.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"touch",clientX:x,clientY:y}));b.dispatchEvent(new PointerEvent("pointerup",{bubbles:true,pointerType:"touch",clientX:x,clientY:y}));const t=document.querySelector("textarea");t.blur();t.dispatchEvent(new FocusEvent("blur"));t.dispatchEvent(new FocusEvent("focusout",{bubbles:true}));const hit=document.elementFromPoint(x,y);hit.dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true,clientX:x,clientY:y}));return {hit:hit.closest("button")?.getAttribute("aria-label")||hit.className};})()');
const blurField = () => js('(()=>{const t=document.querySelector("textarea");t.blur();t.dispatchEvent(new FocusEvent("blur"));t.dispatchEvent(new FocusEvent("focusout",{bubbles:true}));})()');

const matchedPaddingBottom = async selector => {
  const doc = await win.webContents.debugger.sendCommand('DOM.getDocument', { depth: -1 });
  const q = await win.webContents.debugger.sendCommand('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
  const styles = await win.webContents.debugger.sendCommand('CSS.getMatchedStylesForNode', { nodeId: q.nodeId });
  const hits = [];
  for (const entry of styles.matchedCSSRules || []) {
    const sel = entry.rule.selectorList.text;
    for (const prop of entry.rule.style.cssProperties || []) {
      if (prop.name === 'padding-bottom' || prop.name === 'padding') hits.push({ sel, name: prop.name, value: prop.value });
    }
  }
  return hits;
};

app.whenReady().then(async () => {
  try {
    win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    if (process.platform === 'win32') win.showInactive();
    await win.loadFile(dir + '/index.html', { hash: mode === 'direct' ? 'chrome' : 'chat' });
    win.setContentSize(390, 844);
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('DOM.enable');
    await win.webContents.debugger.sendCommand('CSS.enable');
    await wait('window.innerWidth===390 && window.innerHeight===844 && !!document.querySelector(".mobile-shell")');

    if (mode === 'direct') {
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      const selectors = ['.mobile-shell', '.mobile-reply-actions', '.mobile-file-page', '.mobile-welcome'];
      for (const sel of selectors) {
        const closed = await matchedPaddingBottom(sel);
        check('关键盘时存在原底安全区规则 ' + sel, closed.some(h => h.value.includes('safe-area-inset-bottom')) && !closed.some(h => h.sel.includes('data-mobile-keyboard=open')), closed);
      }
      await js('window.setViewport({height:454,width:390,offsetTop:0})');
      await delay(50);
      check('直接路径键盘开时写入 data-mobile-keyboard=open 和高度', await js('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.style.getPropertyValue("--mobile-height")==="454px"'));
      for (const sel of selectors) {
        const open = await matchedPaddingBottom(sel);
        const last = open.at(-1);
        const zeroed = sel === '.mobile-welcome' ? last?.value === 'var(--space-6)' : (last?.value === '0' || last?.value === '0px');
        check('直接路径键盘开时最高优先级规则去掉底缝 ' + sel, /data-mobile-keyboard=["']?open["']?/.test(last?.sel || '') && zeroed, open);
      }
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      await delay(50);
      check('收键盘后清除 data-mobile-keyboard', await js('document.documentElement.dataset.mobileKeyboard===undefined'));
      win.setContentSize(844, 390);
      await js('window.setViewport({height:390,width:844,offsetTop:0,innerHeight:390,innerWidth:844})');
      await js('window.pwaProbe.set({page:"crew",draft:Array.from({length:60},(_,i)=>"短视口直连"+i).join("\\n"),attachments:window.pwaProbe.makeAttachments()})');
      await wait('!!document.querySelector(".attachment-image img") && document.querySelector(".attachment-image img").complete && document.querySelector(".attachment-image img").naturalHeight > 0');
      await delay(60);
      await js('window.setViewport({height:232,width:844,offsetTop:0,innerHeight:390,innerWidth:844})');
      await delay(60);
      const directShort = await js('(()=>{const c=document.querySelector(".mobile-composer").getBoundingClientRect(),m=document.querySelector(".mobile-messages").getBoundingClientRect(),t=document.querySelector("textarea").getBoundingClientRect(),l=document.querySelector(".attachment-list").getBoundingClientRect(),img=document.querySelector(".attachment-image img").getBoundingClientRect();return {cBot:c.bottom,taBot:t.bottom,mH:m.height,lH:l.height,imgH:img.height}})()');
      check('直接路径短视口（844x390→232）挂图+长草稿联合收紧不溢出且聊天区至少留一行', directShort.cBot <= 233 && directShort.taBot <= 233 && directShort.mH >= await minLine() && directShort.lH <= 61 && directShort.imgH <= 49, directShort);
      await js('window.setViewport({height:390,width:844,offsetTop:0,innerHeight:390,innerWidth:844})');
      await delay(40);
      win.setContentSize(390, 844);
      await js('window.setViewport({height:844,width:390,offsetTop:0,innerHeight:844,innerWidth:390})');
      await delay(40);
    } else {
      await wait('document.querySelectorAll(".chat-message").length===24');
      await delay(80);

      await js('window.pwaProbe.set({draft:"第一行\\n第二行末尾"})');
      await delay(60);
      const btnTap = await tapEl('[aria-label=添加图片或文件]');
      check('轻点按钮不拦截', btnTap.defaultPrevented === false, btnTap);
      const swipe = await tapEl('.mobile-composer textarea', 20);
      check('滑动输入框不拦截', swipe.defaultPrevented === false, swipe);

      const tap1 = await tapEl('.mobile-composer textarea');
      check('未聚焦轻点拦截并聚焦落末尾', tap1.defaultPrevented === true && await js('(()=>{const t=document.querySelector("textarea");return document.activeElement===t && t.selectionStart===t.value.length && document.documentElement.dataset.mobileKbHideCaret==="1"})()'));
      const animOpen = await js('({comp:document.querySelector(".mobile-composer").getAnimations().length,msg:document.querySelector(".mobile-messages").getAnimations().length})');
      check('follow 态输入框和消息区同时起动画', animOpen.comp > 0 && animOpen.msg > 0, animOpen);

      await delay(140);
      await js('window.setViewport({height:454,width:390,offsetTop:0})');
      await wait('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.dataset.mobileKbHideCaret===undefined');
      const afterOpen = await js('(()=>{const m=document.querySelector(".mobile-messages");return {h:document.documentElement.style.getPropertyValue("--mobile-height"),top:document.documentElement.style.getPropertyValue("--mobile-top"),atBottom:m.scrollHeight-m.clientHeight-m.scrollTop<=1,anims:document.querySelector(".mobile-composer").getAnimations().length}})()');
      check('交接完成且贴底、清动画、恢复光标', afterOpen.h === '454px' && afterOpen.top === '0px' && afterOpen.atBottom && afterOpen.anims === 0, afterOpen);

      const tapFocused = await tapEl('.mobile-composer textarea');
      check('已聚焦轻点放行原生操作', tapFocused.defaultPrevented === false, tapFocused);

      await js('(()=>{const p=document.querySelector("input[type=file]");window.pickerCalls=0;p.showPicker=()=>{window.pickerCalls++;};const b=document.querySelector("[aria-label=添加图片或文件]");b.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"touch"}));b.click();})()');
      await delay(40);
      const midPicker = await js('({calls:window.pickerCalls,h:document.documentElement.style.getPropertyValue("--mobile-height"),kb:document.documentElement.dataset.mobileKeyboard})');
      check('选附件 blur 写回全高后，真视口未收完绝不提前弹选择器', midPicker.calls === 0 && midPicker.h === '844px' && midPicker.kb === undefined, midPicker);
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      await wait('window.pickerCalls===1');
      check('真视口收起后立即弹一次选择器', await js('window.pickerCalls===1'));
      await js('document.querySelector("input[type=file]").dispatchEvent(new Event("cancel"))');
      await delay(320);

      await js('(()=>{const m=document.querySelector(".mobile-messages");m.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-200}));m.scrollTop=120;m.dispatchEvent(new Event("scroll"));m.dispatchEvent(new Event("scrollend"));})()');
      await blurField();
      await delay(60);
      await tapEl('.mobile-composer textarea');
      const readingAnim = await js('({comp:document.querySelector(".mobile-composer").getAnimations().length,msg:document.querySelector(".mobile-messages").getAnimations().length})');
      check('reading 态只移输入框、消息区不动', readingAnim.comp > 0 && readingAnim.msg === 0, readingAnim);
      await delay(120);
      await js('window.setViewport({height:454,width:390,offsetTop:0})');
      await wait('document.documentElement.dataset.mobileKeyboard==="open"');
      check('reading 态交接后阅读位置不变', await js('Math.abs(document.querySelector(".mobile-messages").scrollTop - 120) <= 1'));
      await blurField();
      await delay(40);
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      await delay(340);

      await js('document.querySelector("textarea").focus(); window.setViewport({height:454,width:390,offsetTop:390});');
      await delay(60);
      await blurField();
      await delay(20);
      const atomicCheck = await js('({anims:document.querySelector(".mobile-composer").getAnimations().length,h:document.documentElement.style.getPropertyValue("--mobile-height"),top:document.documentElement.style.getPropertyValue("--mobile-top")})');
      check('offsetTop > 0 或非轻点聚焦收起直接原子归位不起动画', atomicCheck.anims === 0 && atomicCheck.h === '844px' && atomicCheck.top === '0px', atomicCheck);
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      await delay(60);

      const sendOnce = async (way, open) => {
        await js('window.sends=0; window.pwaProbe.set({page:"chat",draft:"点一下就发",attachments:[]})');
        await delay(60);
        await open();
        const sent = await webkitTap('.mobile-composer .mobile-send');
        await delay(20);
        const after = await js('({sends:window.sends,h:document.documentElement.style.getPropertyValue("--mobile-height"),kb:document.documentElement.dataset.mobileKeyboard})');
        check(way + '：打字时点一下发送键就发出去', after.sends === 1 && sent.hit === '发送', { sent, after });
        await js('window.setViewport({height:844,width:390,offsetTop:0})');
        await delay(400);
        check(way + '：发完键盘照旧收起', await js('document.documentElement.dataset.mobileKeyboard===undefined && document.documentElement.style.getPropertyValue("--mobile-height")==="844px"'));
      };
      await sendOnce('点输入区打开的键盘', async () => { await tapEl('.mobile-composer textarea'); await delay(100); await js('window.setViewport({height:454,width:390,offsetTop:0})'); await wait('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.dataset.mobileKbHideCaret===undefined'); });
      await sendOnce('不是点输入区打开的键盘（按住输入区、切回来系统自己开）', async () => { await js('document.querySelector("textarea").focus(); window.setViewport({height:454,width:390,offsetTop:0})'); await wait('document.documentElement.dataset.mobileKeyboard==="open"'); });

      await tapEl('.mobile-composer textarea');
      await delay(100);
      await js('window.setViewport({height:454,width:390,offsetTop:0})');
      await wait('document.documentElement.dataset.mobileKeyboard==="open"');
      await js('Object.defineProperty(document,"visibilityState",{value:"hidden",configurable:true});document.dispatchEvent(new Event("visibilitychange"));Object.defineProperty(document,"visibilityState",{value:"visible",configurable:true});document.dispatchEvent(new Event("visibilitychange"));');
      await delay(40);
      await blurField();
      await delay(20);
      const bgAtomic = await js('({anims:document.querySelector(".mobile-composer").getAnimations().length,h:document.documentElement.style.getPropertyValue("--mobile-height")})');
      check('切后台再回来收键盘直接原子归位不起动画', bgAtomic.anims === 0 && bgAtomic.h === '844px', bgAtomic);
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      await delay(60);

      await js('window.pwaProbe.set({draft:Array.from({length:60},(_,i)=>"长草稿第"+(i+1)+"行").join("\\n"), attachments:[]})');
      await delay(60);
      await tapEl('.mobile-composer textarea');
      await delay(100);
      await js('window.setViewport({height:454,width:390,offsetTop:0})');
      await wait('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.dataset.mobileKbHideCaret===undefined');
      check('不挂附件且空间够时 textarea 上限照旧 154px', await js('document.querySelector("textarea").style.maxHeight==="" && getComputedStyle(document.querySelector("textarea")).maxHeight==="154px"'));
      await blurField();
      await js('window.setViewport({height:844,width:390,offsetTop:0});');
      await delay(340);

      const verifyAttachmentLongDraftContinuity = async (page, targetH) => {
        await js('window.pwaProbe.set({page:' + JSON.stringify(page) + ',draft:Array.from({length:60},(_,i)=>"长草稿第"+(i+1)+"行").join("\\n"),attachments:window.pwaProbe.makeAttachments()})');
        await wait('!!document.querySelector(".attachment-image img") && document.querySelector(".attachment-image img").complete && document.querySelector(".attachment-image img").naturalHeight > 0');
        await delay(80);
        const snap = () => js('(()=>{const c=document.querySelector(".mobile-composer").getBoundingClientRect(),m=document.querySelector(".mobile-messages").getBoundingClientRect(),t=document.querySelector("textarea"),tr=t.getBoundingClientRect();return {cTop:c.top,cBot:c.bottom,cH:c.height,mBot:m.bottom,mH:m.height,taH:tr.height,taMax:t.style.maxHeight,kb:document.documentElement.dataset.mobileKeyboard||""}})()');
        const before = await snap();
        await tapEl('.mobile-composer textarea');
        await delay(20);
        const inDelay = await snap();
        check(page + ' 挂图+长草稿 delay 期内上沿不下跳且输入框不先缩', Math.abs(inDelay.cTop - before.cTop) <= 1.5 && Math.abs(inDelay.taH - before.taH) <= 1.5 && inDelay.taMax === '', { before, inDelay });
        await delay(95);
        await js('window.setViewport({height:' + targetH + ',width:390,offsetTop:0})');
        await delay(30);
        const midOpen = await snap();
        check(page + ' 动画期间收到真实视口不抢跑改预算且上沿单调上移', midOpen.kb === '' && midOpen.taMax === '' && midOpen.cTop <= before.cTop + 1, { before, midOpen });
        await wait('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.dataset.mobileKbHideCaret===undefined');
        const opened = await snap();
        check(page + ' 挂图+长草稿交接后不溢出且聊天区至少留一行', opened.cBot <= targetH + 1 && opened.mH >= await minLine() && opened.cTop < before.cTop, { before, opened, targetH });
        await blurField();
        await delay(25);
        const closeStart = await snap();
        check(page + ' 收起起步瞬间不向上撑开盖住消息区', closeStart.cTop >= opened.cTop - 4 && closeStart.cBot >= opened.cBot - 2 && closeStart.cBot < before.cBot + 1, { opened, closeStart, before });
        await js('window.setViewport({height:844,width:390,offsetTop:0})');
        await wait('document.querySelector(".mobile-composer").getAnimations().length === 0');
        await delay(40);
        const afterClose = await snap();
        check(page + ' 收起完成后完整恢复底边与关闭态高度', Math.abs(afterClose.cBot - before.cBot) <= 1.5 && Math.abs(afterClose.cTop - before.cTop) <= 1.5 && afterClose.taMax === '', { before, afterClose });
      };

      await verifyAttachmentLongDraftContinuity('chat', 354);
      await verifyAttachmentLongDraftContinuity('crew', 354);

      await js('window.pwaProbe.set({page:"crew",draft:Array.from({length:60},(_,i)=>"契约测试"+i).join("\\n"),attachments:window.pwaProbe.makeAttachments()})');
      await wait('!!document.querySelector(".attachment-image img") && document.querySelector(".attachment-image img").complete && document.querySelector(".attachment-image img").naturalHeight > 0');
      await js('document.querySelector(".attachment-list").style.setProperty("--mobile-kb-att-cap", "96px")');
      await delay(60);
      await tapEl('.mobile-composer textarea');
      await delay(110);
      await js('window.setViewport({height:354,width:390,offsetTop:0})');
      await delay(190);
      const cssContractAnim = await js('(()=>{const l=document.querySelector(".attachment-list").getBoundingClientRect(),img=document.querySelector(".attachment-image img").getBoundingClientRect(),a=document.querySelector(".attachment-list").getAnimations()[0];const kf=a?.effect?.getKeyframes?.()||[];return {lH:l.height,imgH:img.height,endH:kf.length?parseFloat(kf[kf.length-1].height):null}})()');
      await wait('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.dataset.mobileKbHideCaret===undefined');
      const cssContractOpen = await js('(()=>{const l=document.querySelector(".attachment-list").getBoundingClientRect(),img=document.querySelector(".attachment-image img").getBoundingClientRect();return {lH:l.height,imgH:img.height}})()');
      check('单一 CSS 契约：改 --mobile-kb-att-cap 后动画终点与静态落位同源一致', cssContractAnim.endH !== null && Math.abs(cssContractAnim.endH - 96) <= 1 && Math.abs(cssContractOpen.lH - 96) <= 1 && Math.abs(cssContractOpen.imgH - 84) <= 1, { cssContractAnim, cssContractOpen });
      await blurField();
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      await wait('document.querySelector(".mobile-composer").getAnimations().length === 0');
      await js('document.querySelector(".attachment-list").style.removeProperty("--mobile-kb-att-cap")');
      await delay(40);

      for (const shortPage of ['crew', 'chat']) {
        win.setContentSize(844, 390);
        await js('window.setViewport({height:390,width:844,offsetTop:0,innerHeight:390,innerWidth:844})');
        await js('window.pwaProbe.set({page:' + JSON.stringify(shortPage) + ',draft:Array.from({length:60},(_,i)=>"横屏长草稿第"+(i+1)+"行").join("\\n"),attachments:window.pwaProbe.makeAttachments()})');
        await wait('!!document.querySelector(".attachment-image img") && document.querySelector(".attachment-image img").complete && document.querySelector(".attachment-image img").naturalHeight > 0');
        await delay(80);
        const beforeShort = await js('(()=>{const c=document.querySelector(".mobile-composer").getBoundingClientRect(),l=document.querySelector(".attachment-list").getBoundingClientRect();return {cBot:c.bottom,cTop:c.top,lH:l.height}})()');
        await tapEl('.mobile-composer textarea');
        await delay(120);
        await js('window.setViewport({height:232,width:844,offsetTop:0,innerHeight:390,innerWidth:844})');
        await wait('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.dataset.mobileKbHideCaret===undefined');
        await delay(30);
        const openShort = await js('(()=>{const c=document.querySelector(".mobile-composer").getBoundingClientRect(),m=document.querySelector(".mobile-messages").getBoundingClientRect(),t=document.querySelector("textarea").getBoundingClientRect(),l=document.querySelector(".attachment-list"),lr=l.getBoundingClientRect(),img=document.querySelector(".attachment-image img").getBoundingClientRect();return {cBot:c.bottom,cTop:c.top,taBot:t.bottom,taH:t.height,mH:m.height,lH:lr.height,lScrollH:l.scrollHeight,lClientH:l.clientHeight,lOverflowY:getComputedStyle(l).overflowY,imgH:img.height,attVar:l.style.getPropertyValue("--mobile-kb-att-height")}})()');
        const msgVisible = shortPage === 'chat' ? openShort.mH - openShort.lH : openShort.mH;
        check(shortPage + ' 短视口（844x390→232）挂图+长草稿联合收紧不溢出、附件可滚且保留至少一行消息', openShort.cBot <= 233 && openShort.taBot <= 233 && msgVisible >= await minLine() && openShort.lH <= 61 && openShort.imgH <= 49 && openShort.lOverflowY === 'auto' && openShort.lScrollH > openShort.lClientH, { openShort, msgVisible });
        await blurField();
        await delay(25);
        const closeShortStart = await js('document.querySelector(".mobile-composer").getBoundingClientRect().top');
        check(shortPage + ' 短视口收起起步不向上盖住消息区', closeShortStart >= openShort.cTop - 4, { openShort, closeShortStart });
        await js('window.setViewport({height:390,width:844,offsetTop:0,innerHeight:390,innerWidth:844})');
        await wait('document.querySelector(".mobile-composer").getAnimations().length === 0');
        await delay(40);
        const closedShort = await js('(()=>{const c=document.querySelector(".mobile-composer").getBoundingClientRect(),l=document.querySelector(".attachment-list");return {cBot:c.bottom,attVar:l.style.getPropertyValue("--mobile-kb-att-height")}})()');
        check(shortPage + ' 短视口收起后清空动态附件预算并恢复底边', Math.abs(closedShort.cBot - beforeShort.cBot) <= 1.5 && closedShort.attVar === '', { beforeShort, closedShort });
      }
      win.setContentSize(390, 844);
      await js('window.setViewport({height:844,width:390,offsetTop:0,innerHeight:844,innerWidth:390})');
      await delay(60);

      await js('window.pwaProbe.set({page:"chat",draft:"",attachments:[]})');
      await delay(60);
      await tapEl('.mobile-composer textarea');
      await delay(720);
      const extKb = await js('({anims:document.querySelector(".mobile-composer").getAnimations().length,h:document.documentElement.style.getPropertyValue("--mobile-height"),kb:document.documentElement.dataset.mobileKeyboard,caret:document.documentElement.dataset.mobileKbHideCaret})');
      check('外接键盘不弹软键盘时 650ms 超时原子落回不悬空', extKb.anims === 0 && extKb.h === '844px' && extKb.kb === undefined && extKb.caret === undefined, extKb);
      await blurField();
      await delay(60);

      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await delay(30);
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      await delay(30);
      const reducedTap = await tapEl('.mobile-composer textarea');
      const reducedAnims = await js('document.querySelector(".mobile-composer").getAnimations().length');
      check('减少动态效果时单一判定关闭拦截与动画', reducedTap.defaultPrevented === false && reducedAnims === 0, { reducedTap, reducedAnims });
      await js('window.setViewport({height:454,width:390,offsetTop:0})');
      await delay(40);
      check('减少动态效果时仍走直接路径置键盘态去缝', await js('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.style.getPropertyValue("--mobile-height")==="454px"'));
      await js('window.setViewport({height:844,width:390,offsetTop:0})');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
      await delay(40);

      await js('window.setViewport({height:390,width:844,offsetTop:0,innerHeight:390,innerWidth:844})');
      await delay(40);
      await js('window.setViewport({height:180,width:844,offsetTop:0,innerHeight:390,innerWidth:844})');
      await delay(40);
      const storedKb = await js('({p:localStorage.getItem("mousecrew.mobile.kbHeight.portrait"),l:localStorage.getItem("mousecrew.mobile.kbHeight.landscape")})');
      check('横竖屏分别记忆键盘高度互不覆盖', Number(storedKb.p) > 350 && Number(storedKb.l) === 210, storedKb);
      await js('window.setViewport({height:844,width:390,offsetTop:0,innerHeight:844,innerWidth:390})');
      await delay(40);

      for (const page of ['crew', 'home', 'meeting']) {
        const isCrew = page === 'crew';
        await js('window.pwaProbe.set({page:' + JSON.stringify(page) + ',draft:' + (isCrew ? 'Array.from({length:60},(_,i)=>"群长草稿"+i).join("\\n")' : '""') + ',attachments:' + (isCrew ? 'window.pwaProbe.makeAttachments()' : '[]') + '})');
        await wait('!!document.querySelector(".mobile-composer textarea")');
        await delay(80);
        const tap = await tapEl('.mobile-composer textarea');
        const msgSel = page === 'home' ? '.home-messages' : page === 'meeting' ? '.meeting-messages' : '.mobile-messages';
        const animInfo = await js('(()=>{const c=document.querySelector(".mobile-composer"),m=document.querySelector(' + JSON.stringify(msgSel) + ');const ma=m?.getAnimations?.()||[];const kf=ma[0]?.effect?.getKeyframes?.()||[];return {comp:c.getAnimations().length,msg:ma.length,hasClip:kf.some(k=>k.clipPath&&k.clipPath!=="none")}})()');
        check(page + ' 页轻点联动输入框与消息区', tap.defaultPrevented && animInfo.comp > 0 && animInfo.msg > 0, animInfo);
        if (page === 'meeting') {
          check('会议室有顶部标题时消息动画帧带 clipPath 不盖顶栏', animInfo.hasClip === true, animInfo);
        }
        await delay(100);
        const targetH = page === 'crew' ? 354 : 420;
        await js('window.setViewport({height:' + targetH + ',width:390,offsetTop:0})');
        await wait('document.documentElement.dataset.mobileKeyboard==="open" && document.documentElement.dataset.mobileKbHideCaret===undefined');
        if (page === 'crew') {
          const budgetCrew = await js('(()=>{const c=document.querySelector(".mobile-composer").getBoundingClientRect(),m=document.querySelector(".mobile-messages").getBoundingClientRect(),t=document.querySelector("textarea");return {compBottom:c.bottom,msgH:m.height,maxH:t.style.maxHeight}})()');
          check('工单群挂附件+长草稿在紧空间收紧 textarea 不溢出且聊天区至少留一行', budgetCrew.compBottom <= 355 && budgetCrew.msgH >= await minLine() && budgetCrew.maxH !== '', budgetCrew);
        }
        await blurField();
        await js('window.setViewport({height:844,width:390,offsetTop:0});');
        await delay(340);
      }
    }

    fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: true, checks }));
  } catch (error) {
    fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: false, error: error.stack, checks }));
  } finally {
    app.quit();
  }
});`;

for (const mode of ['direct', 'standalone']) test(`mobile PWA keyboard behavior: ${mode}`, { timeout: 150000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), `mobile-kb-pwa-${mode}-`));
  try {
    for (const name of ['home', 'user-data', 'claude', 'tmp']) mkdirSync(path.join(dir, name));
    await build({
      entryPoints: [path.join(renderer, 'test/mobile-keyboard-pwa-entry.jsx')],
      bundle: true,
      format: 'esm',
      outdir: dir,
      entryNames: 'app',
      logLevel: 'silent',
      loader: { '.ttf': 'file', '.otf': 'file' },
      plugins: [{ name: 'assets-root', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }],
    });
    const standaloneScript = mode === 'standalone' ? 'Object.defineProperty(navigator, "standalone", { value: true, configurable: true });' : '';
    writeFileSync(path.join(dir, 'index.html'), `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="app"></div><script>
      ${standaloneScript}
      const origH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
      const origW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
      let overrideH = null, overrideW = null;
      Object.defineProperty(window, 'innerHeight', { get: () => overrideH ?? origH.get.call(window), configurable: true });
      Object.defineProperty(window, 'innerWidth', { get: () => overrideW ?? origW.get.call(window), configurable: true });
      const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, width: window.innerWidth, offsetTop: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true });
      window.addEventListener('resize', () => {
        if (overrideH === null) viewport.height = window.innerHeight;
        if (overrideW === null) viewport.width = window.innerWidth;
      });
      window.setViewport = ({ height, width = viewport.width, offsetTop = 0, innerHeight: ih, innerWidth: iw }) => {
        if (ih !== undefined) overrideH = ih;
        if (iw !== undefined) overrideW = iw;
        viewport.height = height;
        viewport.width = width;
        viewport.offsetTop = offsetTop;
        viewport.dispatchEvent(new Event('resize'));
        viewport.dispatchEvent(new Event('scroll'));
      };
    </script><script type="module" src="./app.js"></script>`);
    writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, mode], {
      encoding: 'utf8',
      timeout: 60000,
      env: testElectronEnv({ home: path.join(dir, 'home'), claudeConfig: path.join(dir, 'claude'), tmp: path.join(dir, 'tmp') }),
    });
    assert.equal(result.status, 0, String(result.error || result.stderr.slice(-1500)));
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report, null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
