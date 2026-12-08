import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url), { build } = require('esbuild');

test('compact header keeps names and controls; hover scrollbars preserve geometry and scrolling including xterm', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'layout-polish-'));
  try {
    await build({ stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';
      import Header from './ConversationHeader.jsx';import BoardSwitch from './BoardSwitch.jsx';import TodoPanel from './TodoPanel.jsx';import{BrowserOwner}from './BrowserPanel.jsx';import{createTerminalView}from './terminalView.js';import{collapseBelow,threePaneStyle}from './threePaneLayout.js';
      import './style.css';import './conversation.css';import './inspector.css';import './profile.css';import './chat-header.css';import './terminal-board.css';import './terminal.css';import './composer.css';
      const avatar='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0kAAAAASUVORK5CYII=';
      let fixtureName='示例 · Example Mouse with a long name';window.savedNames=[];const root=createRoot(document.getElementById('app'));window.renderHeader=inspector=>root.render(<div className={'desktop'+(inspector?' inspector-open':'')+(inspector&&innerWidth<collapseBelow({right:'inspector'})?' sidebar-hidden':'')} style={threePaneStyle}><div className="windowbar"><header className="conversation-header"><button className="conversation-menu-button" aria-label="侧栏">S</button><Header name={fixtureName} presentation={{name:fixtureName,thread:undefined}} avatar={avatar} status="idle" deviceLabel="Remote device · Very long workspace name" onRename={next=>{window.savedNames.push(next);fixtureName=next;window.renderHeader(inspector)}}/><div className="header-actions"><TodoPanel todo={{items:[{title:'Keep the name visible',status:'pending'}]}}/><BrowserOwner state={{available:true,owner:'example'}} agents={{example:{displayName:'Example with long name'}}} avatars={{example:avatar}} onOpen={()=>{}}/><button className="conversation-menu-button" aria-label="浏览器">B</button><BoardSwitch mode="conversation" onChange={()=>{}}/>{['配对','设置','菜单'].map(label=><button key={label} className="conversation-menu-button" aria-label={label}>·</button>)}<button className="inspector-toggle" aria-label="检查栏">I</button></div></header></div><div className="workspace-toggle"><span lang="en">Companion</span><span>小桌子</span></div></div>);
      window.mountTerminal=()=>{window.view=createTerminalView(document.getElementById('terminal'),'layout-fixture');view.fit.fit();return new Promise(resolve=>view.terminal.write(Array.from({length:80},(_,i)=>'line-'+i+'\\r\\n').join(''),resolve))};`, loader: 'jsx', resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }, bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), loader: { '.ttf': 'file', '.otf': 'file' }, plugins: [{ name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: fileURLToPath(new URL(`../public${args.path}`, import.meta.url)) })); } }], logLevel: 'silent' });
    writeFileSync(path.join(dir, 'probe.css'), '#app{height:80px}.desktop{height:80px}.scroll-probes{display:flex;position:absolute;top:130px;left:20px;gap:20px}.scroll-probe{height:90px;width:180px;overflow:auto;margin:0;padding:0;flex:none}.scroll-probe>div{width:310px;height:400px;flex-shrink:0}.scroll-probes textarea{height:90px;min-height:90px;width:180px}.ui-dialog-body>div{height:1000px}#terminal{position:absolute;left:20px;top:280px;width:700px;height:220px}#terminal > .xterm > .xterm-scrollable-element > .scrollbar.vertical{transition:opacity 0s linear}');
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="en"><link rel="stylesheet" href="./app.css"><link rel="stylesheet" href="./probe.css"><div id="app"></div><div class="scroll-probes"><div class="sidebar-scroll scroll-probe"><div>sidebar</div></div><div class="conversation-content scroll-probe"><div>conversation</div></div><div class="board-stream scroll-probe"><div>board</div></div><div class="composer"><textarea class="composer-textarea">'+ 'line\n'.repeat(60) +'</textarea></div></div><dialog class="ui-dialog window-settings"><div class="ui-dialog-content"><div class="ui-dialog-body"><div>settings</div></div></div></dialog><div id="terminal" class="terminal-screen"></div><script type="module" src="./app.js"></script></html>');
    const checks = async function () {
      const js = code => w.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const check = async (label, code) => { if (!await js(code)) throw Error(label); };
      for (const [width, inspector] of [[1440, false], [1200, true], [960, true], [1100, false]]) {
        w.setContentSize(width, 650); await js(`renderHeader(${inspector})`); await delay(80);
        const layout = await js(`(()=>{const r=n=>n.getBoundingClientRect();const header=r(document.querySelector('.conversation-header')),name=r(document.querySelector('.private-caption .window-name')),caption=r(document.querySelector('.private-caption')),actions=r(document.querySelector('.header-actions'));return {width:header.width,name:name.width,center:Math.abs(name.y+name.height/2-header.y-header.height/2),overlap:caption.right>actions.left,overflow:actions.right>header.right,buttons:[...document.querySelectorAll('.header-actions button')].filter(n=>getComputedStyle(n).display!=='none'&&n.getBoundingClientRect().width).every(n=>{const q=r(n);return q.left>=actions.left&&q.right<=header.right})}})()`);
        if (layout.name < 26 || layout.center > 1 || layout.overlap || layout.overflow || !layout.buttons) throw Error('header '+JSON.stringify({ width, inspector, ...layout }));
        await js(`document.querySelector('.private-caption .name-pencil').click()`); await delay(80);
        const editor = await js(`(()=>{const r=n=>n.getBoundingClientRect(),header=r(document.querySelector('.conversation-header')),clip=r(document.querySelector('.conversation-name')),actions=r(document.querySelector('.header-actions'));return [...document.querySelectorAll('.private-caption input,.private-caption .name-save,.private-caption .name-cancel')].map(n=>{const q=r(n);return {width:q.width,height:q.height,inside:q.top>=header.top&&q.bottom<=header.bottom&&q.left>=clip.left&&q.right<=clip.right&&q.right<=actions.left,hit:document.elementFromPoint(q.x+q.width/2,q.y+q.height/2)===n}})})()`);
        if (editor.length !== 3 || editor.some(n => !n.inside || !n.hit || n.width < 20 || n.height < 14)) throw Error('name editor '+JSON.stringify({ width, inspector, editor }));
        await js(`document.querySelector('.private-caption input').select()`); await w.webContents.insertText('Changed example '+width); await delay(40);
        await js(`document.querySelector('.private-caption .name-save').click()`); await delay(80);
        await check('name saved and editor closed', `!document.querySelector('.private-caption form')&&document.querySelector('.private-caption .window-name').textContent==='Changed example ${width}'&&savedNames.at(-1)==='Changed example ${width}'`);
        const savedCount = await js('savedNames.length');
        await js(`document.querySelector('.private-caption .name-pencil').click()`); await delay(40);
        await js(`document.querySelector('.private-caption input').select()`); await w.webContents.insertText('Unsaved example'); await delay(40);
        await js(`document.querySelector('.private-caption .name-cancel').click()`); await delay(40);
        await check('cancel restores saved name without another write', `!document.querySelector('.private-caption form')&&document.querySelector('.private-caption .window-name').textContent==='Changed example ${width}'&&savedNames.length===${savedCount}`);
      }
      await check('functional headings use system text while identity keeps its font', `[...document.querySelectorAll('.workspace-toggle span')].every(n=>getComputedStyle(n).fontFamily===getComputedStyle(document.body).fontFamily)&&getComputedStyle(document.querySelector('.private-caption .window-name')).fontFamily.includes('Cormorant')`);
      await js(`document.documentElement.style.setProperty('--functional-font','Allura, cursive')`);
      await check('one functional font token changes both headings, not identity', `[...document.querySelectorAll('.workspace-toggle span')].every(n=>getComputedStyle(n).fontFamily.includes('Allura'))&&getComputedStyle(document.querySelector('.private-caption .window-name')).fontFamily.includes('Cormorant')`);
      await js(`document.documentElement.style.removeProperty('--functional-font')`);
      w.setContentSize(1100, 650); await delay(80);
      const debug = w.webContents.debugger;
      debug.attach('1.3');
      const hover = (x, y) => debug.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
      for (const selector of ['.sidebar-scroll', '.conversation-content', '.board-stream', '.composer-textarea', '.ui-dialog-body']) {
        if (selector === '.ui-dialog-body') await js(`document.querySelector('.ui-dialog').showModal()`);
        await hover(1090, 640); await delay(60);
        const gutter = await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)}),r=n.getBoundingClientRect();return {x:Math.floor(r.left+n.clientLeft+n.clientWidth),y:Math.floor(r.top),width:Math.max(1,Math.floor(r.right-(r.left+n.clientLeft+n.clientWidth))),height:Math.floor(r.height)}})()`);
        const drawn = async () => selector === '.sidebar-scroll' ? (await w.webContents.capturePage(gutter)).toPNG().toString('base64') : null;
        const before = { ...await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)}),r=n.getBoundingClientRect();return {width:n.clientWidth,height:n.clientHeight,color:getComputedStyle(n).scrollbarColor,x:Math.round(r.x+r.width/2),y:Math.round(r.y+20)}})()`) };
        before.drawn = await drawn();
        await hover(before.x, before.y); await delay(60);
        const shown = await drawn();
        const after = await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});n.scrollTop=40;return {width:n.clientWidth,height:n.clientHeight,color:getComputedStyle(n).scrollbarColor,scroll:n.scrollTop}})()`);
        if (selector === '.sidebar-scroll') { before.color = before.drawn.length; after.color = before.drawn === shown ? before.color : -shown.length; }
        delete before.drawn;
        if (after.color === before.color || before.width !== after.width || before.height !== after.height || after.scroll !== 40) throw Error('hover scrollbar '+selector+' '+JSON.stringify({before,after}));
        if (selector === '.ui-dialog-body') await js(`document.querySelector('.ui-dialog').close()`);
      }
      await js('mountTerminal()'); await delay(200);
      await hover(1090, 640); await delay(120);
      const xtermFailure = () => js(`(()=>{const host=document.getElementById('terminal'),scrollbar=host.querySelector('.scrollbar.vertical'),hit=document.elementFromPoint(200,350),style=getComputedStyle(scrollbar),r=host.getBoundingClientRect();return {hit:hit&&{tag:hit.tagName,className:hit.className},hover:host.matches(':hover'),className:scrollbar.className,transition:style.transition,opacity:style.opacity,host:{x:r.x,y:r.y,width:r.width,height:r.height},scrollbar:{clientHeight:scrollbar.clientHeight,scrollHeight:scrollbar.scrollHeight},rows:view.terminal.rows,length:view.terminal.buffer.active.length,viewportY:view.terminal.buffer.active.viewportY,visibility:document.visibilityState}})()`);
      const before = await js(`({cols:view.terminal.cols,width:document.querySelector('.xterm-screen').clientWidth,opacity:getComputedStyle(document.querySelector('.xterm .scrollbar.vertical')).opacity,hover:document.getElementById('terminal').matches(':hover')})`);
      await hover(200, 350); await delay(200);
      const after = await js(`view.terminal.scrollToTop();({cols:view.terminal.cols,width:document.querySelector('.xterm-screen').clientWidth,opacity:getComputedStyle(document.querySelector('.xterm .scrollbar.vertical')).opacity,scroll:view.terminal.buffer.active.viewportY,hover:document.getElementById('terminal').matches(':hover'),visible:document.querySelector('.xterm .scrollbar.vertical').classList.contains('visible')})`);
      if (before.opacity !== '0' || before.hover || !after.hover || !after.visible) throw Error('xterm hover state '+JSON.stringify({before,after,details:await xtermFailure()}));
      if (after.opacity !== '1' || before.cols !== after.cols || before.width !== after.width || after.scroll !== 0) throw Error('xterm hover '+JSON.stringify({before,after,details:await xtermFailure()}));
      await hover(1090, 640);
      debug.detach();
      await js('view.dispose()');
    };
    writeFileSync(path.join(dir, 'driver.cjs'), `const{app,BrowserWindow}=require('electron');const fs=require('node:fs');let w;app.setPath('home',${JSON.stringify(path.join(dir, 'home'))});app.setPath('userData',${JSON.stringify(path.join(dir, 'user'))});app.whenReady().then(async()=>{try{w=new BrowserWindow({show:false,width:1100,height:650,webPreferences:{backgroundThrottling:false,contextIsolation:true,nodeIntegration:false,sandbox:true}});await w.loadFile(${JSON.stringify(path.join(dir, 'index.html'))});await(${checks.toString()})();fs.writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))},JSON.stringify({pass:true}));}catch(error){fs.writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))},JSON.stringify({pass:false,error:error.stack}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 45000 });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report)); assert.equal(result.status, 0, result.stderr.slice(-1500));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
