import { build } from 'esbuild';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron } from './test-electron.mjs';
import { viteFileUrl } from './vite-file-url.mjs';

const renderer = fileURLToPath(new URL('..', import.meta.url));
const out = path.resolve(process.argv[2]); mkdirSync(out, { recursive: true });
const bundle = mkdtempSync(path.join(tmpdir(), 'mobile-board-bundle-'));
const css = readFileSync(path.join(renderer, 'mobile/main.jsx'), 'utf8').split('\n').filter(line => /import .*\.css/.test(line)).join('\n').replaceAll("'../src/", "'./src/").replaceAll("'./", "'./mobile/").replaceAll("'./mobile/src/", "'./src/");
const entry = `import React from 'react'; import { createRoot } from 'react-dom/client'; import MobileApp from './mobile/MobileApp.jsx';
${css}
import { mobileSourceFixture } from './test/mobile-source-fixture.mjs';
const session={phase:'connected',revision:1}; const source={...mobileSourceFixture(), subscribe:()=>()=>{}, session:()=>session, retry(){}};
createRoot(document.getElementById('root')).render(<MobileApp source={source}/>);`;
const crew = `const side=(id,thread)=>({id,displayName:'实现鼠 · '+thread,workspace:'shell-ws',side:{parentThread:thread,collected:false}});
const sides=[side('shell-side','压缩与换窗'),side('shell-side-2','日用树收口'),side('shell-side-3','菜谱整理')];
const agents=Object.fromEntries([['shell-main','实现鼠'],...sides.map(s=>[s.id,s.displayName])].map(([id,displayName])=>[id,{displayName,state:'idle',activity:null,turn:null}]));
const cache={};
const make=mode=>({agents, agentsReady:true, rooms:{}, workspaces:[{id:'shell-ws',displayName:'壳子工位',mouseName:'实现鼠',windows:Object.keys(agents)}], avatars:{}, orders:[], orderRows:{}, orderSequences:{}, refreshOrders(){}, providers:[],
  sideWindows:mode==='read-fail'?null:mode==='queue'?sides.slice(1):sides, sideWindowWorkspaces:[{workspace:'shell-ws',awake:mode==='queue'?2:3,limit:mode==='queue'?2:4}], refreshSideWindows(){},
  sideWindowQueued:[{workspace:'shell-ws',thread:'表情包',count:1,since:'2026-11-01T00:00:00Z'}],
  meetingRequests:[], meetingUpdates:{connection:0,ids:{}}, transport:'ready', projectsReady:true, profile:{name:'Home'}, notice:'', setNotice(){}});
export default () => { const mode=window.__boardMode||'normal'; return cache[mode]||=make(mode); };`;
const client = `import { makeBoardApi } from './test/mobile-board-fixtures.mjs'; const api=makeBoardApi();
export const createDeviceClient=()=>({api,deviceId:'home',dispose(){},key:(...s)=>s.join(':'),revision:()=>0,subscribe:()=>()=>{},device:()=>({id:'home',kind:'local',capabilities:[]})});`;
const driver = String.raw`const {app,BrowserWindow}=require('electron'); const fs=require('node:fs');
const [bundle,dir,out,scene]=process.argv.slice(2);
fs.mkdirSync(dir+'/home'); fs.mkdirSync(dir+'/data'); app.setPath('home',dir+'/home'); app.setPath('userData',dir+'/data');
let win; const checks=[], errors=[]; const delay=ms=>new Promise(r=>setTimeout(r,ms));
const js=s=>win.webContents.executeJavaScript(s,true);
const wait=async s=>{for(let n=0;n<300;n++){if(await js(s))return;await delay(20);}throw Error('wait: '+s);};
const check=(name,ok)=>{checks.push({name,pass:!!ok});if(!ok)throw Error(name);};
const click=async (scope,label)=>{await js('(()=>{const b=[...document.querySelectorAll('+JSON.stringify(scope)+')].find(b=>b.textContent.includes('+JSON.stringify(label)+')||b.getAttribute("aria-label")==='+JSON.stringify(label)+');if(!b)throw Error("button missing");b.click()})()');await delay(350);await wait('!document.querySelector(".mnav-under")');};
const search=async value=>{await js('(()=>{const t=document.querySelector("[aria-label=\\"搜索工单\\"]");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(t,'+JSON.stringify(value)+');t.dispatchEvent(new Event("input",{bubbles:true}));})()');await delay(60);};
const inView=s=>js('(()=>{const n=document.querySelector('+JSON.stringify(s)+');n.scrollIntoView({block:"start"});return true})()');
const fits=s=>js('[...document.querySelectorAll('+JSON.stringify(s)+')].every(n=>{const r=n.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1})');
const field=async value=>{await js('(()=>{const t=document.querySelector("#mobile-reply-text");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(t,'+JSON.stringify(value)+');t.dispatchEvent(new Event("input",{bubbles:true}));})()');await delay(60);};
app.whenReady().then(async()=>{try{
  check('fresh native paths',app.getPath('home')===dir+'/home'&&app.getPath('userData')===dir+'/data');
  console.log('paths',JSON.stringify({scene,home:app.getPath('home'),userData:app.getPath('userData')}));
  win=new BrowserWindow({show:false,useContentSize:true,width:390,height:844,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
  win.webContents.on('console-message',event=>{if(event.level==='error'){errors.push(event.message);console.log('CONSOLE_ERROR',event.message);}});
  await win.loadFile(bundle+'/index.html');
  console.log('storage',JSON.stringify(await js('window.__initialStorage')));
  await wait('!!document.querySelector(".mobile-windows")');
  check('empty storage before product loads',await js('window.__initialStorage.local===0&&window.__initialStorage.session===0'));
  if(['loading','empty','error','offline','promoted','blocked','waiting','reply-error','long','orders-loading','orders-error','queue','read-fail','forward-error','forward-retry'].includes(scene))await js('window.__boardMode='+JSON.stringify(scene));
  await click('.mobile-header button','Dashboard');
  if(scene==='dashboard'){await wait('document.querySelector(".mobile-board-count")?.textContent.includes("3 件")');}
  else{
    await click('.mobile-dashboard-links button','看板');
    if(!['loading','empty','error','offline'].includes(scene))await wait('!!document.querySelector(".mobile-pending-card")');
    if(scene==='threads')await click('[aria-label="看板栏目"] button','线 ·');
    if(['thread-detail','promoted','blocked','waiting'].includes(scene)) {await click('.mobile-pending-card button','看这条线');await wait('!!document.querySelector(".mobile-thread-head")');}
    if(['idea','discussing'].includes(scene)){await click('[aria-label="看板栏目"] button','线 ·');await click('.mobile-thread-card','表情包');await wait('!!document.querySelector(".mobile-thread-head")');await wait('document.querySelector(".mobile-thread-map-link")?.textContent==="功能地图：壳子 › 聊天里的小东西"');check('discussion offers reply and the two chat actions, no promote',await js('(()=>{const t=[...document.querySelectorAll(".mobile-board button")].map(b=>b.textContent);return !!document.querySelector(".mobile-pending-card button")&&t.includes("开副窗聊")&&t.includes("和主窗聊")&&!t.some(x=>/升格/.test(x))})()'));}
    if(['projects','long'].includes(scene)){await click('[aria-label="看板栏目"] button','项目');await wait('document.querySelectorAll(".project-card").length===2');
      check('three summary cells',await js('document.querySelectorAll(".summary-strip .metric").length===3'));
      check('public building lines only',await js('(()=>{const t=document.querySelector(".mobile-board-projects").textContent;return t.includes("压缩与换窗")&&!t.includes("私有想法")})()'));
      check('project cards and line rows stay on screen',await fits('.project-card')&&await fits('.board-summary-row'));}
    if(scene.startsWith('orders')){await click('[aria-label="看板栏目"] button','工单');
      if(scene==='orders')await wait('document.querySelectorAll(".order-card").length===3'),check('order cards stay on screen',await fits('.order-card')&&await fits('.order-meta span'));
      if(scene==='orders-loading')await wait('document.querySelector(".mobile-board").textContent.includes("正在读取工单")');
      if(scene==='orders-empty'){await wait('document.querySelectorAll(".order-card").length===3');await search('没有这张');await wait('document.querySelector(".mobile-board").textContent.includes("这个筛选下没有工单")');check('show all offered',await js('[...document.querySelectorAll(".mobile-board button")].some(b=>b.textContent==="查看全部工单")'));}
      if(scene==='orders-error'){await wait('document.querySelector(".mobile-board").textContent.includes("工单读不到")');check('reread offered',await js('[...document.querySelectorAll(".mobile-board button")].some(b=>b.textContent==="重新读取")'));}
    }
    if(['map-focus','thread-actions','queue','read-fail','forward-error','forward-retry'].includes(scene)){await click('.mobile-pending-card button','看这条线');await wait('!!document.querySelector(".mobile-thread-actions")');}
    if(scene==='map-focus'){await wait('document.querySelector(".mobile-thread-map-link")?.textContent==="功能地图：壳子 › 换窗不丢手上的事"');await click('.mobile-thread-map-link','功能地图');await wait('!!document.querySelector(".map-node-located")');
      check('located item highlighted under its open parent',await js('document.querySelector(".map-node-located").textContent.includes("换窗不丢手上的事")&&document.querySelector(".mobile-board-map").textContent.includes("压缩卡片")'));}
    if(scene==='thread-actions'){await wait('document.querySelector(".thread-actions-select")?.value==="shell-ws"');check('existing side window offered',await js('[...document.querySelectorAll(".thread-actions button")].some(b=>b.textContent==="去那个窗口")'));
      await click('.thread-actions button','和主窗聊');await wait('document.querySelector(".thread-actions").textContent.includes("已把「压缩与换窗」交给 壳子工位 的主窗「实现鼠」")');}
    if(scene==='queue'){await wait('document.querySelector(".thread-actions-select")?.value==="shell-ws"');await click('.thread-actions button','开副窗聊');await wait('!!document.querySelector(".idea-state-panel")');
      check('queue counts and awake list',await js('(()=>{const t=document.querySelector(".idea-state-panel").textContent;return t.includes("当前 2 / 2")&&t.includes("实现鼠 · 日用树收口")})()'));}
    if(scene==='read-fail'){await wait('!!document.querySelector(".thread-actions-failure")');check('both failures named with reread',await js('(()=>{const n=document.querySelector(".thread-actions-failure");return n.textContent.includes("主 Agent 读不到")&&n.textContent.includes("副窗清单读不到")&&n.textContent.includes("重新读取")})()'));}
    if(['forward-error','forward-retry'].includes(scene)){await wait('document.querySelector(".thread-actions-select")?.value==="shell-ws"');await click('.thread-actions button','和主窗聊');
      if(scene==='forward-error')await wait('document.querySelector(".thread-actions").textContent.includes("请到电脑上处理")');
      else await wait('[...document.querySelectorAll(".thread-actions button")].some(b=>b.textContent==="重新试")');}
    if(['reply','replied','reply-error'].includes(scene)){
      await click('.mobile-pending-card button','回复');await wait('document.querySelector("#mobile-reply-to")?.value==="frontend"');
      check('blank cannot send',await js('document.querySelector(".mobile-reply-actions button[type=submit]").disabled'));
      await field('收了的副窗放进“已收副窗”折叠组，不完全隐藏。');
      if(scene==='reply'){
        await click('.mobile-header button','返回看板');await click('.mobile-pending-card button','回复');await wait('!!document.querySelector("#mobile-reply-text")');
        check('actual app draft survives back',await js('document.querySelector("#mobile-reply-text").value.includes("不完全隐藏")'));
        win.setContentSize(390,430);await delay(150);await js('document.querySelector("#mobile-reply-text").focus();document.querySelector("#mobile-reply-text").scrollIntoView({block:"center"})');await delay(150);
        check('compressed viewport input scrolls into view',await js('(()=>{const r=document.querySelector("#mobile-reply-text").getBoundingClientRect();return r.top>=60&&r.bottom<=innerHeight+1})()'));
        win.setContentSize(390,844);await delay(150);await js('document.querySelector(".mobile-ask-reply").scrollTop=0');
      }else{
        await click('.mobile-reply-actions button','发送');
        if(scene==='reply-error'){check('server error keeps text and screen',await js('document.querySelector("#mobile-reply-text")?.value.includes("不完全隐藏")&&document.querySelector(".mobile-ask-reply").textContent.includes("暂时没有递出去")'));}
        else {await wait('document.querySelector(".mobile-pending-card")?.textContent.includes("没递到：方案鼠")');check('one simulated post and supplemental reply',await js('window.__boardPosts===1&&document.querySelector(".mobile-pending-card").textContent.includes("补充回复")'));await click('.mobile-pending-card button','补充回复');await wait('!!document.querySelector("#mobile-reply-text")');check('successful draft cleared',await js('document.querySelector("#mobile-reply-text").value===""'));await click('.mobile-header button','返回看板');}
      }
    }
  }
  await delay(100);await js('document.activeElement?.blur();document.querySelector(".mobile-page").scrollTop=0');
  if(['thread-actions','read-fail','forward-error','forward-retry'].includes(scene))await inView('.mobile-thread-actions');
  if(scene==='queue')await inView('.idea-state-panel');
  if(scene==='map-focus')await js('document.querySelector(".map-node-located").scrollIntoView({block:"center"})');
  await delay(100);
  check('390x844 content viewport',await js('innerWidth===390&&innerHeight===844'));
  check('no horizontal overflow',await js('[...document.querySelectorAll(".mobile-page")].every(n=>n.scrollWidth<=n.clientWidth+1)'));
  if(scene==='promoted')check('discussion starts collapsed',await js('document.querySelector(".discussion-head").getAttribute("aria-expanded")==="false"'));
  if(scene==='blocked')check('blocker visible',await js('document.querySelector(".mobile-thread-head").textContent.includes("卡在：等接口合同确认")'));
  if(scene==='waiting')check('waiting badge visible',await js('document.querySelector(".mobile-thread-head").textContent.includes("等结题")'));
  fs.writeFileSync(out+'/m-'+scene+'.png',(await win.webContents.capturePage()).toPNG());
  check('no console errors',errors.length===0);
  fs.writeFileSync(out+'/m-'+scene+'.json',JSON.stringify({scene,checks,errors,paths:{home:app.getPath('home'),userData:app.getPath('userData')}},null,2));
}catch(error){fs.writeFileSync(out+'/m-'+scene+'.json',JSON.stringify({scene,error:error.stack,checks,errors},null,2));process.exitCode=1;}finally{app.quit();}});`;
try {
  await build({ stdin: { contents: entry, loader: 'jsx', resolveDir: renderer }, bundle: true, format: 'esm', outdir: bundle, entryNames: 'app', loader: { '.ttf': 'file', '.otf': 'file', '.webp': 'file', '.md': 'text' }, plugins: [viteFileUrl, { name: 'fixtures', setup(builder) {
    builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: which }) => ({ contents: which === 'crew' ? crew : which === 'client' ? client : 'export default()=>({enabled:false})', loader: 'js', resolveDir: renderer }));
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) }));
  } }] });
  writeFileSync(path.join(bundle, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script>window.__initialStorage={local:localStorage.length,session:sessionStorage.length};</script><script type="module" src="./app.js"></script>');
  writeFileSync(path.join(bundle, 'driver.cjs'), driver);
  cpSync(path.join(renderer, 'public/assets'), path.join(bundle, 'assets'), { recursive: true });
  for (const scene of ['dashboard', 'pending', 'reply', 'replied', 'threads', 'thread-detail', 'idea', 'loading', 'empty', 'error', 'offline', 'discussing', 'promoted', 'blocked', 'waiting', 'reply-error',
    'projects', 'long', 'orders', 'orders-loading', 'orders-empty', 'orders-error', 'map-focus', 'thread-actions', 'queue', 'read-fail', 'forward-error', 'forward-retry']) {
    const dir = mkdtempSync(path.join(tmpdir(), `mobile-board-${scene}-`));
    try {
      const run = spawnSync(testElectron(), [path.join(bundle, 'driver.cjs'), bundle, dir, out, scene], { encoding: 'utf8', timeout: 45000 });
      let result; try { result = JSON.parse(readFileSync(path.join(out, `m-${scene}.json`), 'utf8')); } catch { throw Error(run.stderr); }
      if (result.error) throw Error(result.error);
      console.log(`PASS ${scene}: ${result.checks.length} checks, 390x844, fresh storage`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  console.log('PASS mobile board samples: 28 scenes, native data directories removed');
} finally { rmSync(bundle, { recursive: true, force: true }); }
