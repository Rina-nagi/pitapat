import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron } from './test-electron.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url)), out = path.resolve(process.argv[2]);
mkdirSync(out, { recursive: true });
const temporary = mkdtempSync(path.join(tmpdir(), 'phone-offer-app-'));
const driver = String.raw`const {app,ipcMain}=require('electron'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const [repo,temporary,out,scene]=process.argv.slice(2),checks=[],errors=[],calls=[],servers=[],contexts=[];
for(const name of ['home','data','session'])fs.mkdirSync(path.join(temporary,name),{mode:0o700});
const nativeBefore=['home','data','session'].map(name=>({name,entries:fs.readdirSync(path.join(temporary,name)).length}));
app.setPath('home',path.join(temporary,'home'));app.setPath('userData',path.join(temporary,'data'));app.setPath('sessionData',path.join(temporary,'session'));
app.on('window-all-closed',()=>{});
let win,lastScript,failed=false;const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const check=(name,ok)=>{assert.ok(ok,name);checks.push(name)};
const js=script=>{lastScript=script;return win.webContents.executeJavaScript(script,true)};
const wait=async script=>{for(let n=0;n<350;n++){if(await js(script))return;await delay(20)}throw Error('wait: '+script)};
const click=async script=>{await js('('+script+').click()');await delay(100)};
async function backend(name,home){
 const directory=path.join(temporary,'backend-'+name);fs.mkdirSync(directory,{mode:0o700});const token='fixture-desktop-'+name,tokenFile=path.join(directory,'token.json');fs.writeFileSync(tokenFile,JSON.stringify({token}),{mode:0o600});
 const config={host:'127.0.0.1',port:0,dbPath:path.join(directory,'store.db'),archivePath:path.join(directory,'archive.jsonl'),projectsDir:path.join(directory,'projects'),projectDiscoveryFile:path.join(directory,'discovery.json'),tokenFile,notify:{type:'none'},delivery:{},nudge:{enabled:false},contextWatch:{enabled:false},remoteBridge:{enabled:false},workspaces:[]};
 if(home)config.homeBridge={kind:'mousecrew',privateUrl:home.base,publicUrl:home.origin,tokenFile:home.tokenFile,group:{room:'all',name:'样张家',members:[]}};
 const ctx=require(path.join(repo,'src/server')).build({config,agents:[]},{});contexts.push(ctx);
 const server=http.createServer((req,res)=>{if(req.url.startsWith('/api/phone')||req.url==='/api/home-group')calls.push({target:name,method:req.method,path:req.url});ctx.app(req,res)});servers.push(server);
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+server.address().port,origin='https://'+name+'.fixture.ts.net:'+server.address().port;
 const request=async(method,route,body,key=token)=>{const response=await fetch(base+route,{method,headers:{Authorization:'Bearer '+key,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});assert.ok(response.ok,name+' '+method+' '+route+' '+response.status);return response.json()};
 return{base,origin,token,tokenFile,ctx,request};
}
app.whenReady().then(async()=>{try{
 check('native directories start empty before Electron initializes them',nativeBefore.every(value=>value.entries===0));
 check('native home/userData/sessionData actually point to this scene',['home','data','session'].every((name,index)=>app.getPath(['home','userData','sessionData'][index])===path.join(temporary,name)));
 console.log('NATIVE '+JSON.stringify({before:nativeBefore,afterReady:['home','data','session'].map(name=>({name,entries:fs.readdirSync(path.join(temporary,name)).length}))}));
 const home=await backend('home'),target=await backend('target',home);
 const pair=async(server,name,options)=>{const code=await server.request('POST','/api/phone/codes',options);return server.request('POST','/api/phone/pair',{code:code.code,name})};
 const first=await pair(home,'日常手机'),second=await pair(home,'备用手机');
 const one=await pair(target,'远端旧名字',{origin:home.origin,name:'远端旧名字',homePhoneId:first.phone.id});
 const two=await pair(target,'备用旧名字',{origin:home.origin,name:'备用旧名字',homePhoneId:second.phone.id});
 let door=scene==='closed'?{state:'none',url:null,message:'手机入口还没开。'}:{state:'ready',url:target.origin,message:'手机可以从这个地址连上。'};
 const ok=value=>({ok:true,value}),profile={name:'样张主人',avatar:null};
 const handlers={
 'devices:list':()=>ok([{id:'local',kind:'local',name:'家这台',state:'ready',enabled:true,capabilities:home.ctx.serverManifest.capabilities},{id:'remote',kind:'ssh',name:'我的服务器',state:'ready',enabled:true,capabilities:target.ctx.serverManifest.capabilities}]),
 'connection':(_event,id)=>ok({baseUrl:id==='local'?home.base:target.base,token:id==='local'?home.token:target.token}),
 'hub:get':()=>ok({homeDeviceId:'local',locked:false,state:'connected'}),
 'phone-serve:status':()=>({state:'ready',url:home.origin+'/m/',detail:''}),
 'phone-door:get':(_event,id)=>{assert.equal(id,'remote');return door},
 'phone-door:open':(_event,id)=>{assert.equal(id,'remote');return door={state:'ready',url:target.origin,message:'手机可以从这个地址连上。'}},
 'profile:get':()=>profile,'profile:get-sidebar':()=>ok({...profile,synced:true}),
 'browser:get-state':()=>({url:'about:blank',title:''}),'browser:popout-state':()=>({state:'docked'}),'browser:show':()=>{},'browser:hide':()=>{},'browser:set-bounds':()=>{},
 };
 for(const [name,handler]of Object.entries(handlers))ipcMain.handle(name,handler);
 const express=require(path.join(repo,'node_modules/express')),staticApp=express(),dist=path.join(repo,'desktop/renderer/dist');
 staticApp.get('/fixture-init.js',(_req,res)=>res.type('js').send('window.__initialStorage={local:localStorage.length,session:sessionStorage.length};'));
 staticApp.get('/',(_req,res)=>res.type('html').send(fs.readFileSync(path.join(dist,'index.html'),'utf8').replace('<head>','<head><script src="./fixture-init.js"></script>')));
 staticApp.use(express.static(dist));const ui=http.createServer(staticApp);servers.push(ui);await new Promise(resolve=>ui.listen(0,'127.0.0.1',resolve));
 process.env.MOUSECREW_RENDERER_URL='http://127.0.0.1:'+ui.address().port;
 win=require(path.join(repo,'desktop/main/createMainWindow'))({port:0,onLoaded(){},onClosed(){},beforeReload(){},isStopping:()=>false,browserPopout:{closeNow(){},openOptions(){throw Error('unexpected popout')}}});
 win.setContentSize(1100,720);win.webContents.setBackgroundThrottling(false);
 win.webContents.on('console-message',event=>{if(event.level===3)errors.push(event.message)});
 await new Promise(resolve=>win.webContents.once('did-finish-load',resolve));
 check('empty local/session storage before product initialization',await js('window.__initialStorage.local===0&&window.__initialStorage.session===0'));
 await wait('!!document.querySelector("[data-device=local] .dashboard-card")');
 check('local phone card retained',await js('[...document.querySelectorAll("[data-device=local] .dashboard-card")].some(n=>n.textContent.startsWith("手机"))'));
 await click('[...document.querySelectorAll("[data-device=local] .dashboard-card")].find(n=>n.textContent.startsWith("手机配对"))');
 await wait('document.querySelectorAll("[data-device=local] .phone-device-list button").length===2');
 check('device selection fits the available pane',await js('document.querySelector(".phone-device-list").scrollWidth<=document.querySelector(".phone-device-list").clientWidth+1'));
 if(scene==='closed')fs.writeFileSync(path.join(out,'phone-devices.png'),(await win.webContents.capturePage()).toPNG());
 await click('[...document.querySelectorAll("[data-device=local] .phone-device-list button")].find(n=>n.textContent.startsWith("我的服务器"))');
 await wait('!!document.querySelector("[data-device=remote]:not([hidden])")');
 await wait('!!document.querySelector("[data-device=remote] .phone-offer select")&&document.querySelectorAll("[data-device=remote] .phone-table tbody tr").length===2');
 await wait('document.querySelector("[data-device=remote] .phone-table").textContent.includes("日常手机")');
 check('remote card opens its real phone page',await js('!!document.querySelector("[data-device=remote]:not([hidden]) .phone-page")'));
 check('homePhoneId resolves current home names',await js('!document.querySelector("[data-device=remote] .phone-table").textContent.includes("旧名字")'));
 if(scene==='closed'){
 check('closed door cannot send a card',await js('document.querySelector("[data-device=remote] .phone-offer button").disabled'));
 }else check('open C door address shown',await js('document.querySelector("[data-device=remote] .phone-address").textContent==='+JSON.stringify(target.origin+'/m/')));
 if(scene==='offer'){
 await js('const select=document.querySelector("[data-device=remote] .phone-offer select");select.value='+JSON.stringify(first.phone.id)+';select.dispatchEvent(new Event("change",{bubbles:true}))');
 await wait('!document.querySelector("[data-device=remote] .phone-offer button").disabled');
 }
 await wait('[...document.images].every(image=>image.complete&&image.naturalWidth>0)');await delay(250);
 check('1100 content width',await js('innerWidth===1100'));
 check('no page or phone-section horizontal overflow',await js('document.documentElement.scrollWidth<=innerWidth&&[...document.querySelectorAll("[data-device=remote] .phone-section")].every(n=>n.scrollWidth<=n.clientWidth+1)'));
 fs.writeFileSync(path.join(out,'phone-'+scene+'.png'),(await win.webContents.capturePage()).toPNG());
 if(scene==='closed'){
 await click('[...document.querySelectorAll("[data-device=remote] .phone-page button")].find(n=>n.textContent==="开")');
 await wait('!document.querySelector("[data-device=remote] .phone-page").textContent.includes("手机入口还没开。")');check('open uses remote C bridge',door.state==='ready');
 }
 if(scene==='offer'){
 const before=calls.length;await click('document.querySelector("[data-device=remote] .phone-offer button")');
 await wait('document.querySelector("[data-device=remote] .phone-offer").textContent.includes("打开日常手机上的 Pitapat")');
 const card=await home.request('GET','/api/phone/offers',undefined,first.token);
 check('real home phone key reads exactly one delivered card',card.offers.length===1&&card.offers[0].url===target.origin&&card.offers[0].deviceName==='我的服务器');
 check('residence is the target self-reported machine identity',card.offers[0].residenceDevice===target.ctx.homeBridge.rosterDevice());
 const other=await home.request('GET','/api/phone/offers',undefined,second.token);check('another home phone receives no card',other.offers.length===0);
 check('identity then target code then home delivery order',JSON.stringify(calls.slice(before).filter(call=>call.method!=='OPTIONS'&&(call.path==='/api/home-group'||call.method==='POST')).map(call=>[call.target,call.path]))===JSON.stringify([['target','/api/home-group'],['target','/api/phone/codes'],['home','/api/phone/offers']]));
 }
 if(scene==='list'){
 const before=calls.length;await click('document.querySelector("[data-device=remote] [aria-label=收回日常手机]")');await wait('!!document.querySelector("dialog[open]")');
 check('revoke confirmation describes only this device',await js('document.querySelector("dialog[open]").textContent.includes("家和其他设备上的连接、家发的推送都保留")'));
 win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});await wait('!document.querySelector("dialog[open]")');
 check('escape does not delete',calls.slice(before).every(call=>call.method!=='DELETE'));
 await click('document.querySelector("[data-device=remote] [aria-label=收回日常手机]")');await wait('!!document.querySelector("dialog[open]")');
 await click('[...document.querySelectorAll("dialog[open] button")].find(n=>n.textContent==="只从这台收回")');
 await wait('document.querySelectorAll("[data-device=remote] .phone-table tbody tr").length===1');
 check('only selected target phone deleted',JSON.stringify(calls.slice(before).filter(call=>call.method==='DELETE'))===JSON.stringify([{target:'target',method:'DELETE',path:'/api/phone/phones/'+one.phone.id}]));
 const remaining=await target.request('GET','/api/phone/phones'),homePhones=await home.request('GET','/api/phone/phones');
 check('target other phone and both home phones remain',remaining.phones.length===1&&remaining.phones[0].id===two.phone.id&&homePhones.phones.length===2);
 }
 check('no renderer console errors',errors.length===0);console.log('PASS phone '+scene+': '+checks.length+' checks, real App and two production backends');
 fs.writeFileSync(path.join(out,'phone-'+scene+'.json'),JSON.stringify({scene,checks,errors,backend:'real production build() x2',native:'real createMainWindow/preload; existing MOUSECREW_RENDERER_URL loopback-only test path',tailnet:'C get/open replies are synthetic; no real tailscale or SSH operation'},null,2));
}catch(error){fs.writeFileSync(path.join(out,'phone-'+scene+'.json'),JSON.stringify({scene,error:error.stack,lastScript,checks,errors},null,2));console.error(error);failed=true}finally{
 if(win&&!win.isDestroyed())win.destroy();for(const ctx of contexts){ctx.homeBridge?.destroy();ctx.login.destroy();ctx.projectDocuments.detach();ctx.meetings.detach();ctx.hub.detach();ctx.dispatcher.detach();ctx.threadWatcher.stop();ctx.lifetick.stop();ctx.watchdogFollowup.stop();ctx.browserMcp?.destroy();ctx.browserClient?.destroy();ctx.manager.destroyAll()}
 for(const server of servers){await new Promise(resolve=>{server.close(resolve);server.closeAllConnections()})}for(const ctx of contexts){ctx.logbook.close();ctx.store.close()}app.exit(failed?1:0);
}});`;
try {
  const file = path.join(temporary, 'driver.cjs'); writeFileSync(file, driver);
  for (const scene of ['closed', 'open', 'offer', 'list']) {
    const directory = path.join(temporary, scene); mkdirSync(directory, { mode: 0o700 });
    const result = spawnSync(testElectron(), [file, repo, directory, out, scene], { cwd: repo, encoding: 'utf8', timeout: 90000, stdio: 'inherit', env: process.env });
    if (result.status !== 0) throw new Error('phone scene failed: ' + scene + ', status ' + result.status);
    const report = JSON.parse(readFileSync(path.join(out, 'phone-' + scene + '.json'), 'utf8'));
    if (report.error || !report.checks?.length) throw new Error('phone scene report failed: ' + scene);
    rmSync(directory, { recursive: true, force: true });
    console.log('PASS cleanup ' + scene + ': its own temporary native and backend directories removed');
  }
  console.log('PASS phone offer samples: four fresh scenes, real App and two production backends, temporary native data removed');
} finally { rmSync(temporary, { recursive: true, force: true }); }
