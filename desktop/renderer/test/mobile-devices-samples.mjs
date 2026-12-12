import { build } from 'esbuild';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron } from './test-electron.mjs';
import { viteFileUrl } from './vite-file-url.mjs';

const renderer = fileURLToPath(new URL('..', import.meta.url));
const out = path.resolve(process.argv[2]); mkdirSync(out, { recursive: true });
const bundle = mkdtempSync(path.join(tmpdir(), 'mobile-devices-bundle-'));
const css = readFileSync(path.join(renderer, 'mobile/main.jsx'), 'utf8').split('\n').filter(line => /import .*\.css/.test(line)).join('\n').replaceAll("'../src/", "'./src/").replaceAll("'./", "'./mobile/").replaceAll("'./mobile/src/", "'./src/");
const entry = `import React from 'react'; import {createRoot} from 'react-dom/client'; import MobileApp from './mobile/MobileApp.jsx'; import {withApiVersion, outdatedDeviceDetail} from './mobile/phoneApiVersion.js'; window.__outdatedDetail = outdatedDeviceDetail;
${css}
const scene = location.hash.slice(1), listeners = new Set(); let session = {phase:'connected', revision:1};
history.replaceState(null,'',location.pathname);
const home = {id:'home',name:'家这台',baseUrl:'https://home.example',state:'ready',kind:'web',capabilities:[]};
const listed = {id:'https://server.example',name:'我的服务器',baseUrl:'https://server.example',residenceDevice:'server',state:scene==='offline'?'offline':'ready',kind:'web',capabilities:[]};
const remote = scene==='outdated' ? withApiVersion(listed, {capabilities:[]}) : listed;
let offers = scene==='offer' ? [{id:'sample-offer',deviceName:'我的服务器'}] : [];
const source = {devices:()=>scene==='offer'?[home]:[home,remote],offers:()=>offers,session:()=>session,subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},retry(){},async connectOffer(){offers=[];listeners.forEach(fn=>fn())},async dismissOffer(){offers=[];listeners.forEach(fn=>fn())}};
window.__sampleSource = source; window.__calls=[]; window.__sampleScene = scene;
window.__setPairingNotice = message => {session={...session,message};listeners.forEach(fn=>fn())};
createRoot(document.getElementById('root')).render(<MobileApp source={source}/>);`;
const crew = `import {useMemo} from 'react';
export default function useCrew(client, selected){return useMemo(()=>{
const remote=client.deviceId!=='home', ready=client.device().state==='ready';
const agents={one:{displayName:remote?'服务器小机':'家中的小机',state:'idle',transport:'local',runner:'pi',launchReady:true,capabilities:{}}};
if(!remote)agents.bridge={displayName:'服务器小机',state:'unknown',online:true,residence:{device:'server',name:'我的服务器',mouse:'one',kind:'main'}};
const rooms={one:{messages:[],disconnected:false,approvals:{},approvalsReady:true}};if(!remote)rooms.bridge={...rooms.one};
return {agents,agentsReady:true,rooms,workspaces:[{id:'desk',displayName:remote?'服务器工位':'家里的工位',windows:['one'],workDir:'/sample'}],avatars:{},profile:{name:'Home'},transport:ready?'ready':'offline',projectsReady:ready,approvalStream:selected,projectRevision:0,group:[],sideWindows:[],meetingRequests:[],meetingRequestsReady:true,meetingUpdates:{connection:0,ids:{}},orders:[],ordersReady:true,quotas:{},sessions:{one:{sessions:[]}},notice:'',setNotice(){},send:async(id,text)=>{window.__calls.push({device:client.deviceId,action:'send',id,text});return true},loadSessions(){},saveSettings:async()=>{},abort(){},readOlder(){},noteKeep(){},readOlderGroup(){},noteKeepGroup(){}};
},[client,selected])}`;
const clients = `import {deviceSurfaceClient} from './test/device-surface-data.mjs';
import {threadReads} from './test/thread-reads-fake.mjs';
export const createDeviceClient=(source,id)=>{const device=source.devices().find(d=>d.id===id),client=deviceSurfaceClient('device-connected',id,device);
const api=client.api;client.readGroupNames=async()=>({app:null,home:null});client.api=async(route,options)=>{window.__calls.push({device:id,route});if(window.__sampleScene==='project'){
if(route==='/api/projects?archived=all')return [{id:'sample',name:'合成项目'}];
if(route.startsWith('/api/threads?'))return threadReads({threads:[{name:'公开主线',project:'sample',kind:'main',space:'public',owner:'desk',status:'building',needs_human:'等一个决定'},{name:'私有主线',project:'sample',kind:'main',space:'private',owner:'desk',status:'building'}]},route);
if(route==='/api/asks')return {asks:[]};
}
if(route==='/api/asks')return [];if(route.startsWith('/api/logs'))return {entries:[{seq:1,ts:new Date().toISOString(),level:'info',text:device.name+'：合成日志，只检查选中设备的读取'}],oldest:1,newest:1};return api(route,options)};return client};`;
const driver = String.raw`const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),assert=require('node:assert/strict');
const [bundle,dir,out,scene]=process.argv.slice(2);for(const p of ['home','data','session'])fs.mkdirSync(dir+'/'+p);
app.setPath('home',dir+'/home');app.setPath('userData',dir+'/data');app.setPath('sessionData',dir+'/session');
let win,lastScript;const errors=[],checks=[],delay=ms=>new Promise(r=>setTimeout(r,ms)),js=s=>{lastScript=s;return win.webContents.executeJavaScript(s,true)};
const wait=async s=>{for(let n=0;n<250;n++){if(await js(s))return;await delay(20)}throw Error('wait: '+s)};
const check=(name,ok)=>{assert.ok(ok,name);checks.push(name)};
const click=async s=>{await js('document.querySelector('+JSON.stringify(s)+').click()');await delay(300);await wait('!document.querySelector(".mnav-under")')};
app.whenReady().then(async()=>{try{
check('isolated native paths',app.getPath('home')===dir+'/home'&&app.getPath('userData')===dir+'/data');
win=new BrowserWindow({show:false,useContentSize:true,width:390,height:844,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
win.webContents.on('console-message',event=>{if(event.level===3)errors.push(event.message)});
await win.loadFile(bundle+'/index.html',{hash:scene});await wait('document.querySelectorAll("[data-phone-device]").length==='+ (scene==='offer'?1:2));
check('fresh local and session storage',await js('window.__initialStorage.local===0&&window.__initialStorage.session===0'));
if(scene==='offline')check('offline section falls back to the single home registration',await js('document.querySelectorAll("[data-window=bridge]").length===1&&document.querySelectorAll("[data-window=one]").length===1&&document.querySelector("[data-phone-device=\\"https://server.example\\"]").textContent.includes("连不上")'));
else if(scene==='outdated')check('outdated device says the computer app needs an update and falls back to the home registration',await js('document.querySelectorAll("[data-window=bridge]").length===1&&document.querySelector("[data-phone-device=\\"https://server.example\\"]").textContent.includes(window.__outdatedDetail)'));
else if(scene==='offer')check('pending card has not created a direct device',await js('document.querySelectorAll("[data-window=bridge]").length===1&&document.querySelectorAll("[data-window=one]").length===1'));
else check('direct roster replaces bridged registration',await js('document.querySelectorAll("[data-window=bridge]").length===0&&document.querySelectorAll("[data-window=one]").length===2'));
if(scene==='offer')await wait('document.querySelector("dialog[open]")?.textContent.includes("电脑让你连上 我的服务器")');
if(scene==='project'){
const button='[data-phone-device="https://server.example"] .mobile-device-fold';
await click(button);
check('only the chosen device folds',await js('(()=>{const remote=document.querySelector("[data-phone-device=\\"https://server.example\\"]"),home=document.querySelector("[data-phone-device=home]");return remote.querySelector("button").getAttribute("aria-expanded")==="false"&&remote.querySelector("[data-window=one]").getClientRects().length===0&&home.querySelector("[data-window=one]").getClientRects().length>0})()'));
fs.writeFileSync(out+'/m-folded.png',(await win.webContents.capturePage()).toPNG());
await click(button);
check('expanding keeps the original window',await js('document.querySelector("[data-phone-device=\\"https://server.example\\"] [data-window=one]").getClientRects().length>0'));
await js('[...document.querySelectorAll(".mobile-nav button")].find(button=>button.textContent==="project").click()');
await wait('!!document.querySelector("[data-thread=公开主线]")');
check('project lists public lines and keeps private ones off this surface',await js('document.querySelector("[data-project=sample]").textContent.includes("等你拍")&&!document.querySelector("[data-thread=私有主线]")'));
await click('[data-thread=公开主线] .project-thread-toggle');
await wait('!!document.querySelector("[data-owner=true]:not(:disabled)")');
check('branches request is wired',await js('window.__calls.some(c=>c.route?.startsWith("/api/threads?kind=branch&parent="))&&!document.querySelector("[data-project=sample]").textContent.includes("分支的下一步没取到")'));
fs.writeFileSync(out+'/m-project-list.png',(await win.webContents.capturePage()).toPNG());
await click('[data-owner=true]');
await wait('document.querySelector(".mobile-private-name").textContent.includes("家中的小机")');
}
if(scene==='logs'){
await click('[aria-label="Dashboard"]');await click('.mobile-dashboard-links button:nth-child(3)');
await js('const s=document.querySelector("select[aria-label=选择设备]");s.value="https://server.example";s.dispatchEvent(new Event("change",{bubbles:true}))');
await wait('document.querySelector(".device-log-section")?.textContent.includes("我的服务器：合成日志")');
check('log reader uses selected device',await js('window.__calls.some(c=>c.device==="https://server.example"&&c.route?.startsWith("/api/logs"))'));
}
await wait('[...document.images].every(image=>image.complete&&image.naturalWidth>0)');
await delay(150);check('390x844 content viewport',await js('innerWidth===390&&innerHeight===844'));
check('no horizontal overflow',await js('document.documentElement.scrollWidth<=innerWidth&&[...document.querySelectorAll(".mobile-page,.mobile-windows")].every(n=>n.scrollWidth<=n.clientWidth+1)'));
fs.writeFileSync(out+'/m-'+scene+'.png',(await win.webContents.capturePage()).toPNG());
if(scene==='logs'){
await js('window.__logReturnStart=window.__calls.length');await click('[aria-label=返回Dashboard]');await wait('!!document.querySelector(".mobile-dashboard-links")');
await wait('window.__calls.slice(window.__logReturnStart).some(c=>c.device==="home"&&c.route==="/api/asks")');
check('returning to Dashboard restores the home connection',true);
}
if(scene==='connected'){
await js('window.__setPairingNotice("Server 已经不认这台手机了")');await wait('document.querySelector(".mobile-pair-notice")?.textContent.includes("已经不认这台手机了")');
check('revocation notice appears on the home list',true);
await click('[data-phone-device="https://server.example"] [data-window=one]');await wait('!!document.querySelector(".mobile-composer textarea")');
check('revocation notice does not follow into a window',await js('!document.querySelector(".mobile-pair-notice")'));
check('selected remote window exposes its controls',await js('!!document.querySelector("[aria-label=窗口菜单]")&&document.querySelector(".mobile-heading").textContent.includes("服务器小机")'));
await js('window.sampleDraft=Array.from({length:14},(_,index)=>"留给服务器的草稿 "+(index+1)).join(String.fromCharCode(10));const t=document.querySelector(".mobile-composer textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(t,window.sampleDraft);t.dispatchEvent(new Event("input",{bubbles:true}))');
await js('(async()=>{const t=document.querySelector(".mobile-composer textarea"),transfer=new DataTransfer();'+
'for(const [index,color] of ["#ded4e1","#cad8cf"].entries()){const canvas=document.createElement("canvas");canvas.width=96;canvas.height=72;const ctx=canvas.getContext("2d");ctx.fillStyle=color;ctx.fillRect(0,0,96,72);const png=await new Promise(resolve=>canvas.toBlob(resolve));transfer.items.add(new File([png],"样张-"+index+".png",{type:"image/png"}));}'+
' t.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:transfer}));})()');
await wait('document.querySelectorAll(".mobile-private-attachments .attachment-image img").length===2');
await click('[aria-label=返回小机列表]');await click('[data-phone-device=home] [data-window=one]');await wait('!!document.querySelector(".mobile-composer textarea")');
check('same window id on home borrows neither draft nor attachments',await js('document.querySelector(".mobile-composer textarea").value===""&&!document.querySelector(".mobile-private-attachments .attachment-card")'));
await click('[aria-label=返回小机列表]');await click('[data-phone-device="https://server.example"] [data-window=one]');
await wait('[...document.querySelectorAll(".mobile-private-attachments .attachment-image img")].filter(img=>img.complete&&img.naturalWidth).length===2');
check('remote draft shows its final lines immediately without new input',await js('(()=>{const t=document.querySelector(".mobile-composer textarea");return t.value===window.sampleDraft&&t.scrollHeight>t.clientHeight&&t.scrollHeight-t.clientHeight-t.scrollTop<=1})()'));
check('two restored images share a row and leave the add button accessible',await js('(()=>{const [a,b]=[...document.querySelectorAll(".mobile-private-attachments .image-card")].map(n=>n.getBoundingClientRect());const c=document.querySelector(".mobile-add-attachment").getBoundingClientRect();return a.top<b.bottom&&b.top<a.bottom&&a.right<=b.left&&b.right<=c.left&&c.right<=innerWidth&&c.top<b.bottom&&b.top<c.bottom})()'));
fs.writeFileSync(out+'/m-draft-attachments.png',(await win.webContents.capturePage()).toPNG());
await click('.mobile-send');check('direct private send goes to selected server',await js('window.__calls.some(c=>c.action==="send"&&c.device==="https://server.example"&&c.text===window.sampleDraft)'));
await click('[aria-label=窗口菜单]');await wait('[...document.querySelectorAll("[role=menuitem]")].some(n=>n.textContent==="窗口设置")');
await js('[...document.querySelectorAll("[role=menuitem]")].find(n=>n.textContent==="窗口设置").click()');await wait('!!document.querySelector(".window-settings")');
check('selected remote window reaches its window settings through the gear menu',true);
}
if(scene==='offline'){
await click('[data-phone-device="https://server.example"] [data-window=bridge]');await wait('!!document.querySelector(".mobile-composer textarea")');
check('resident window offers search but no window menu or window settings',await js('!!document.querySelector("[aria-label=在这扇窗里搜]")&&!document.querySelector("[aria-label=窗口菜单],[aria-label=窗口设置]")'));
await js('const t=document.querySelector(".mobile-composer textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(t,"离线时经家私聊");t.dispatchEvent(new Event("input",{bubbles:true}))');
await delay(50);await click('.mobile-send');
check('offline fallback private send goes through home',await js('window.__calls.some(c=>c.action==="send"&&c.device==="home"&&c.id==="bridge"&&c.text==="离线时经家私聊")'));
}
check('no console errors',errors.length===0);console.log('PASS '+scene+': '+checks.length+' checks, 390x844, fresh storage');
fs.writeFileSync(out+'/m-'+scene+'.json',JSON.stringify({scene,checks,errors},null,2));
}catch(error){fs.writeFileSync(out+'/m-'+scene+'.json',JSON.stringify({scene,error:error.stack,lastScript,checks,errors},null,2));console.error(error);process.exitCode=1}finally{app.quit()}});`;
try {
  await build({ stdin: { contents: entry, loader: 'jsx', resolveDir: renderer }, bundle: true, format: 'esm', outdir: bundle, entryNames: 'app', loader: { '.ttf': 'file', '.otf': 'file', '.webp': 'file', '.md': 'text' }, plugins: [viteFileUrl, { name: 'devices-fixture', setup(builder) {
    builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: which }) => ({ contents: which === 'crew' ? crew : which === 'client' ? clients : 'export default()=>({enabled:false})', loader: 'js', resolveDir: renderer }));
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) }));
  } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(bundle, 'assets'), { recursive: true });
  writeFileSync(path.join(bundle, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script>window.__initialStorage={local:localStorage.length,session:sessionStorage.length};</script><script type="module" src="./app.js"></script>');
  writeFileSync(path.join(bundle, 'driver.cjs'), driver);
  const scenes = process.argv.slice(3);
  for (const scene of scenes.length ? scenes : ['connected', 'offline', 'outdated', 'offer', 'logs', 'project']) {
    const dir = mkdtempSync(path.join(tmpdir(), `mobile-devices-${scene}-`));
    try {
      const run = spawnSync(testElectron(), [path.join(bundle, 'driver.cjs'), bundle, dir, out, scene], { encoding: 'utf8', timeout: 45000 });
      const result = JSON.parse(readFileSync(path.join(out, `m-${scene}.json`), 'utf8'));
      if (result.error) throw Error(result.error + '\n' + result.lastScript + '\n' + JSON.stringify(result.errors));
      if (run.status !== 0) throw Error(run.stderr);
      console.log(run.stdout.trim());
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  console.log(`PASS phone devices samples: ${scenes.length || 6} scenes, temporary native data removed`);
} finally { rmSync(bundle, { recursive: true, force: true }); }
