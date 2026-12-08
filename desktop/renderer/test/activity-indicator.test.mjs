import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { activityForEvent, applyAgentEvent, finishTurn, replaceTurnSnapshot } from '../src/messages.js';
import { beginPendingSend, clearPendingSend, emptyRoom, roomEvent } from '../src/roomEvents.js';
import { createCrewStatus } from '../src/crewStatus.js';
import { createSeatReads } from '../src/crewSeats.js';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const empty = () => ({ id: 'one', state: 'idle', workspace: 'desk', effort: 'max', messages: [] });

test('activity phases, elapsed time and duplicate busy polls preserve the current turn', () => {
 let room = empty();
 room = { ...room, activity: activityForEvent(room,{type:'activity',phase:'waiting_model'},1000) };
 const first=room.activity;
 assert.equal(first.phase,'waiting_model');
 assert.equal(activityForEvent(room,{type:'state',state:'busy'},2000),first);
 room.activity=activityForEvent(room,{type:'chunk',text:'Hello'},3000);
 assert.equal(room.activity.phase,'streaming');
 room.activity=activityForEvent(room,{type:'reply',text:'Hello'},5000);
 assert.equal(room.activity.endedAt-room.activity.startedAt,4000);
 assert.equal(activityForEvent(room,{type:'state',state:'busy'},6000),room.activity);
 assert.equal(activityForEvent(room,{type:'state',state:'idle'},6500),room.activity);
 room.state='idle';
 assert.notEqual(activityForEvent(room,{type:'activity',phase:'waiting_model'},7000).id,first.id);
});

test('concurrent same-name tools match IDs, preserve inputs and retain errors', () => {
 let room=applyAgentEvent(empty(),{type:'activity',phase:'waiting_model'});
 for(const id of ['a','b'])room=applyAgentEvent(room,{type:'tool',phase:'start',id,name:'Read',input:JSON.stringify({file_path:id+'.js'})});
 room=applyAgentEvent(room,{type:'tool',phase:'start',id:'a',name:'Read'});
 assert.equal(room.activity.tools.length,2);
 room=applyAgentEvent(room,{type:'tool',phase:'end',id:'b',isError:true});
 assert.equal(room.activity.tools[0].status,'running');
 assert.equal(room.activity.tools[1].status,'error');
 room=applyAgentEvent(room,{type:'tool',phase:'end',id:'a',isError:false});
 assert.equal(room.activity.tools[0].input,'{"file_path":"a.js"}');
 assert.equal(room.messages[0].traces.length,2);
 room=applyAgentEvent(room,{type:'reply',text:'Done'});
 assert.equal(room.activity.phase,'done');
 assert.equal(room.active,null);
 assert.equal(room.messages[0].text,'Done');
 const completed=room.activity;
 assert.equal(activityForEvent(room,{type:'tool',phase:'end',id:'b'},Date.now()),completed);
});

test('interruption stops thinking even before any chat message, and session changes clear activity', () => {
 let room=applyAgentEvent(empty(),{type:'activity',phase:'waiting_model'});
 assert.equal(room.active,undefined);
 room=finishTurn(room);
 assert.equal(room.activity.phase,'interrupted');
 assert.ok(room.activity.endedAt);
 room=applyAgentEvent(room,{type:'activity',phase:'waiting_model'});
 assert.equal(room.activity.phase,'waiting_model');
 room=applyAgentEvent(room,{type:'tool',phase:'start',id:'a',name:'Bash'});
 room=applyAgentEvent(room,{type:'error',text:'Stopped'});
 assert.equal(room.activity.phase,'error');
 assert.equal(room.activity.tools[0].status,'incomplete');
 for(const type of ['session','seat'])assert.equal(applyAgentEvent(room,{type}).activity,null);
 const next=applyAgentEvent(room,{type:'done'});
 assert.equal(next.activity,room.activity);
});

test('idle and done finish tool activity without inventing successful tool results', () => {
 for(const event of [{type:'state',state:'idle'},{type:'done'}]){
  let room=applyAgentEvent(empty(),{type:'tool',phase:'start',id:'a',name:'Read'});
  room=applyAgentEvent(room,event);
  assert.equal(room.activity.phase,'done');
  assert.equal(room.activity.tools[0].status,'incomplete');
 }
 const room=applyAgentEvent(empty(),{type:'activity',phase:'waiting_model'});
 const awaiting={...room,state:'waiting_approval'};
 assert.equal(activityForEvent(awaiting,{type:'state',state:'busy'}),room.activity);
});

test('textStreaming flag: chunks mark streaming, tool events clear it, newest running tool wins', () => {
 let room=empty();
 room=applyAgentEvent(room,{type:'activity',phase:'waiting_model'});
 assert.equal(room.activity.textStreaming,false);
 room=applyAgentEvent(room,{type:'chunk',text:'Hello'});
 assert.equal(room.activity.textStreaming,true);
 room=applyAgentEvent(room,{type:'tool',phase:'start',id:'a',name:'bash'});
 assert.equal(room.activity.textStreaming,false);
 room=applyAgentEvent(room,{type:'tool',phase:'end',id:'a'});
 assert.equal(room.activity.textStreaming,false);
 room=applyAgentEvent(room,{type:'chunk',text:'写完了'});
 assert.equal(room.activity.textStreaming,true);
 room=applyAgentEvent(room,{type:'tool',phase:'start',id:'b',name:'write'});
 assert.equal(room.activity.textStreaming,false);
 room=applyAgentEvent(room,{type:'tool',phase:'start',id:'c',name:'edit'});
 const running=room.activity.tools.filter(tool=>tool.status==='running');
 assert.equal(running.length,2);
 assert.equal(running[running.length-1].name,'edit');
});

test('explicit phases, thought text, tool snapshots and room word groups stay stable', () => {
 const ordinary=new Set(['Nibbling','Scurrying','Squeaking','Burrowing','Foraging','Gnawing','Scampering','Sniffing','Hoarding','Tunneling','Munching','Pattering','Nesting','Skittering','Snuffling','Rummaging','Stashing']);
 const companion=new Set(['Stargazing','Moonbathing','Wishing','Glowing','Daydreaming','Musing','Drifting','Wandering','Lingering','Humming','Whispering','Serenading','Waltzing','Swaying','Blooming','Kindling']);
 for(const [workspace,compactKind,allowed] of [
  ['desk','work',ordinary],
  ['companion','work',ordinary],
  ['desk','companion',companion],
  ['desk','work-companion',companion],
 ])for(let i=0;i<200;i++){
  const room=applyAgentEvent({...empty(),workspace,compactKind},{type:'activity',phase:'waking_up'});
  assert.ok(allowed.has(room.activity.word));
 }
 const updated=applyAgentEvent(applyAgentEvent({...empty(),workspace:'desk'},{type:'settings',compactKind:'work-companion'}),{type:'activity',phase:'waking_up'});
 assert.ok(companion.has(updated.activity.word));
 const switchedBack=applyAgentEvent(applyAgentEvent({...empty(),workspace:'companion',compactKind:'companion'},{type:'settings',compactKind:'work'}),{type:'activity',phase:'waking_up'});
 assert.ok(ordinary.has(switchedBack.activity.word));
 for(const order of [['settings','idle'],['idle','settings']]){
  let pending=beginPendingSend({...empty(),workspace:'desk'},'msg-1',1000);
  const startedId=pending.activity.id;
  assert.equal(pending.activity.word,'');
  for(const step of order){
   pending=roomEvent(pending,step==='settings'?{type:'settings',compactKind:'work-companion'}:{type:'state',state:'idle'});
  }
  assert.equal(pending.activity.id,startedId);
  assert.equal(pending.activity.startedAt,1000);
  assert.ok(companion.has(pending.activity.word));
  const corrected=pending.activity.word;
  assert.equal(clearPendingSend(pending,'msg-1').activity,null);
  pending=roomEvent(pending,{type:'settings',compactKind:'work-companion',effort:'high'});
  assert.equal(pending.activity.word,corrected);
  pending=roomEvent(pending,{type:'activity',phase:'waiting_model'});
  assert.equal(pending.activity.id,startedId);
  assert.equal(pending.activity.word,corrected);
 }
 let late=applyAgentEvent({...empty(),workspace:'desk'},{type:'activity',phase:'waking_up'});
 const lateId=late.activity.id, lateStart=late.activity.startedAt;
 assert.equal(late.activity.word,'');
 late=applyAgentEvent(late,{type:'settings',compactKind:'work-companion'});
 assert.equal(late.activity.id,lateId);
 assert.equal(late.activity.startedAt,lateStart);
 assert.ok(companion.has(late.activity.word));
 const lateWord=late.activity.word;
 late=applyAgentEvent(late,{type:'reply',text:'Done'});
 late=applyAgentEvent(late,{type:'settings',compactKind:'work'});
 assert.equal(late.activity.word,lateWord);
 let snap=replaceTurnSnapshot({...empty(),workspace:'desk'},{version:1,id:'t-1',startedAt:'2026-01-01T00:00:00Z',items:[]});
 assert.equal(snap.activity.word,'');
 snap=applyAgentEvent(snap,{type:'settings',compactKind:'companion'});
 assert.ok(companion.has(snap.activity.word));
 let room=applyAgentEvent(empty(),{type:'activity',phase:'waking_up'}), word=room.activity.word;
 room=applyAgentEvent(room,{type:'activity',phase:'waiting_model'});
 room=applyAgentEvent(room,{type:'thinking',phase:'start',id:'thought-1',startedAt:1000});
 for(const text of ['one','\ntwo','🙂'])room=applyAgentEvent(room,{type:'thinking',phase:'delta',id:'thought-1',text});
 room=applyAgentEvent(room,{type:'thinking',phase:'end',id:'thought-1',durationMs:21000});
 room=applyAgentEvent(room,{type:'tool',phase:'start',id:'tool-1',name:'bash'});
 room=applyAgentEvent(room,{type:'tool',phase:'update',id:'tool-1',name:'bash',output:'one\n'});
 room=applyAgentEvent(room,{type:'tool',phase:'update',id:'tool-1',name:'bash',output:'one\ntwo\n'});
 assert.equal(room.activity.word,word);
 assert.equal(room.messages[0].traces[0].text,'one\ntwo🙂');
 assert.equal(room.messages[0].traces[0].durationMs,21000);
 assert.equal(room.messages[0].traces[1].output,'one\ntwo\n');
 assert.equal(room.activity.liveOutput,'one\ntwo\n');
 room=applyAgentEvent(room,{type:'tool',phase:'end',id:'tool-1',name:'bash'});
 assert.equal(room.activity.phase,'waiting_model');
 assert.equal(room.activity.liveOutput,'');
});

test('cold-start send before seat settings arrives withholds work words until window mode is known', async () => {
 const ordinary=new Set(['Nibbling','Scurrying','Squeaking','Burrowing','Foraging','Gnawing','Scampering','Sniffing','Hoarding','Tunneling','Munching','Pattering','Nesting','Skittering','Snuffling','Rummaging','Stashing']);
 const companion=new Set(['Stargazing','Moonbathing','Wishing','Glowing','Daydreaming','Musing','Drifting','Wandering','Lingering','Humming','Whispering','Serenading','Waltzing','Swaying','Blooming','Kindling']);
 async function runColdStart({ compactKind, fastReply }) {
  let room=emptyRoom('buddy'), ready=false, releaseSeat, seatFlight;
  const seatPromise=new Promise(resolve=>{releaseSeat=resolve;});
  const api=endpoint=>{
   if(endpoint==='/api/agents/status?scope=active')return Promise.resolve({buddy:{id:'buddy',transport:'local',runner:'claude',state:'unspawned',login:null}});
   if(endpoint==='/api/agents/buddy/seat')return seatPromise;
   throw new Error(`unexpected ${endpoint}`);
  };
  const refresh=async(_key,load,apply)=>{apply(await load());};
  const noop=()=>{};
  const seatReads=createSeatReads({api,refresh,memory:new Map(),known:()=>true,apply:(_,seat)=>{room=roomEvent(room,{...seat,type:'settings'});}});
  const sides=[];
  const readStatus=createCrewStatus({api,refresh,revision:()=>0,readSides:async()=>sides,currentSides:()=>sides,
   live:{mark:()=>0,prune:noop,update:(_,fn)=>{room=fn(room);},needsActivation:()=>false},activeId:()=>'buddy',
   loadProfile:noop,avatars:{sync:noop},loadAvatars:noop,seatReads:{read:(...args)=>{seatFlight=seatReads.read(...args);}},seatKey:'seat',
   setKnown:noop,setAgents:noop,setAgentsReady:noop,setTransport:state=>{ready=state==='ready';},setQuotas:noop});
  await readStatus();
  assert.equal(ready,true);
  assert.equal(room.compactKind,undefined);
  room=beginPendingSend(room,'first-message',1000);
  const startedId=room.activity.id;
  assert.equal(room.activity.word,'');
  assert.equal(ordinary.has(room.activity.word),false);
  assert.equal(companion.has(room.activity.word),false);
  if(fastReply){
   room=roomEvent(room,{type:'done'});
   assert.equal(room.activity.word,'');
  }
  releaseSeat({id:'buddy',workspace:'desk',compactKind});
  await seatFlight;
  assert.equal(room.compactKind,compactKind);
  assert.equal(room.activity.id,startedId);
  assert.equal(room.activity.startedAt,1000);
  if(fastReply){
   assert.equal(room.activity.word,'');
   const nextTurn=beginPendingSend(room,'second-message',2000);
   assert.ok((compactKind==='work'?ordinary:companion).has(nextTurn.activity.word));
   return;
  }
  room=roomEvent(room,{type:'activity',phase:'waiting_model'});
  assert.equal(room.activity.id,startedId);
  assert.equal(room.activity.startedAt,1000);
  assert.ok((compactKind==='work'?ordinary:companion).has(room.activity.word));
 }
 await runColdStart({ compactKind: 'work-companion', fastReply: false });
 await runColdStart({ compactKind: 'work-companion', fastReply: true });
 await runColdStart({ compactKind: 'work', fastReply: false });
});

test('ActivityIndicator keeps the waiting indicator with bare ellipsis while waiting word is empty', async () => {
 const React = require('react'), { renderToStaticMarkup } = require('react-dom/server');
 const result = await build({ entryPoints: [fileURLToPath(new URL('../src/ActivityIndicator.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } });
 const module = { exports: {} }, hooks = { ...React, useState: initial => [typeof initial === 'function' ? 59000 : initial, () => {}], useEffect() {} };
 new Function('require', 'module', 'exports', result.outputFiles[0].text)(name => name === 'react' ? hooks : require(name), module, module.exports);
 const emptyMarkup = renderToStaticMarkup(React.createElement(module.exports.default, { activity: { id: 'one', startedAt: 0, endedAt: null, tools: [], phase: 'waiting_model', word: '' } }));
 assert.ok(emptyMarkup.includes('<span class="activity-label">…</span>'), emptyMarkup);
 assert.ok(emptyMarkup.includes('(59s · waiting for model)'), emptyMarkup);
 const filledMarkup = renderToStaticMarkup(React.createElement(module.exports.default, { activity: { id: 'one', startedAt: 0, endedAt: null, tools: [], phase: 'waiting_model', word: 'Musing' } }));
 assert.ok(filledMarkup.includes('<span class="activity-label">Musing…</span>'), filledMarkup);
 assert.ok(filledMarkup.includes('(59s · waiting for model)'), filledMarkup);
});

test('queue snapshots update each owned user line and generic busy cannot expose hidden work',()=>{
 const user=(id,text)=>({id,clientMessageId:id,role:'user',name:'You',text,date:new Date().toISOString(),phase:'done'});
 let room={...empty(),messages:[user('a','first'),user('b','second')]};
 assert.equal(applyAgentEvent(room,{type:'state',state:'busy'}).activity,undefined);
 room=applyAgentEvent(room,{type:'queue:update',messages:[{id:'a',ahead:1},{id:'b',ahead:2}]});assert.deepEqual(room.messages.map(message=>message.queueAhead),[1,2]);
 room=applyAgentEvent(room,{type:'queue:update',messages:[{id:'b',ahead:1}]});assert.deepEqual(room.messages.map(message=>message.queueAhead),[undefined,1]);
 room=applyAgentEvent(room,{type:'queue:update',messages:[]});assert.equal(room.messages.some(message=>message.queueAhead),false);
});

import { localSourceModule } from './device-fixture.mjs';

test('Activity in real App: live phase, one message-owned tool list, turn total and private scope', {timeout:60000}, async()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'activity-panel-'));
 const output=process.env.ACTIVITY_SCREENSHOT_DIR;
 try{
  if(output)mkdirSync(output,{recursive:true});
  const fixture=`import {useState} from 'react';import {applyAgentEvent,finishTurn} from './messages.js';
const avatar='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" rx="24" fill="#dfd0da"/></svg>');
const base={id:'one',state:'idle',workspace:'desk',effort:'max',messages:[{id:'m',role:'assistant',name:'Assistant',text:'I will check the project files.',date:'2026-01-01T12:00:00Z',phase:'done'}],approvals:{},backgroundTasks:{sessionId:'s1',updatedAt:'2026-01-01T12:00:00.000Z',tasks:[{taskId:'helper',runId:'helper-1',kind:'agent',subagentType:'fork',status:'running',description:'Check layout',lastActivity:'Reading layout'}]}};
const crew={meetingUpdates:{connection:0,ids:{}},agents:{one:{displayName:'Assistant',transport:'local',state:'busy'},two:{displayName:'Writer',transport:'local',state:'idle'}},workspaces:[{id:'desk',displayName:'Workspace',windows:['one','two']}],avatars:{one:avatar,two:avatar},group:[],orders:[],quotas:{},sessions:{},profile:{name:'Home',avatar},transport:'ready',notice:'',saveProfileAvatar(){},saveProfileName(){},saveAvatar(){},saveName(){},refreshOrders(){}};
export default function useFixture(){const [room,setRoom]=useState(base);window.activityEvent=event=>setRoom(room=>applyAgentEvent(room,event));window.activityDisconnect=()=>setRoom(room=>({...finishTurn(room),disconnected:true}));window.activityReconnect=()=>setRoom(room=>({...room,disconnected:false}));return {...crew,rooms:{one:room,two:{state:'idle',messages:[],approvals:{}}}};}`;
  await build({entryPoints:[fileURLToPath(new URL('../src/main.jsx',import.meta.url))],bundle:true,splitting:true,format:'esm',outdir:dir,entryNames:'app',logLevel:'silent',loader:{'.md':'text'},plugins:[{name:'fixture',setup(b){b.onResolve({filter:/^\/assets\//},a=>({path:'.'+a.path,external:true}));b.onResolve({filter:/^\.\/deviceSource\.js$/},()=>({path:'devices',namespace:'devices'}));b.onLoad({filter:/.*/,namespace:'devices'},()=>({contents:localSourceModule,loader:'js'}));b.onResolve({filter:/^\.\/useCrew\.js$/},()=>({path:'crew',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:fixture,loader:'js',resolveDir:fileURLToPath(new URL('../src',import.meta.url))}));}}]});
  cpSync(fileURLToPath(new URL('../public/assets',import.meta.url)),path.join(dir,'assets'),{recursive:true});
  writeFileSync(path.join(dir,'index.html'),`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data:;connect-src 'none';font-src 'self'"><link rel="stylesheet" href="app.css"><div id="root"></div><script type="module" src="app.js"></script>`);
  writeFileSync(path.join(dir,'driver.cjs'),`const {app,BrowserWindow}=require('electron');const fs=require('node:fs');let w;const delay=ms=>new Promise(r=>setTimeout(r,ms));const js=s=>w.webContents.executeJavaScript(s,true);const check=async(label,s)=>{if(!await js(s))throw Error(label+': '+JSON.stringify(await js('(()=>({details:[...document.querySelectorAll(".turn-process-group>details")].map(n=>({open:n.open,animations:n.getAnimations({subtree:true}).map(a=>({state:a.playState,time:a.currentTime}))})),traces:document.querySelectorAll(".trace-block").length,total:document.querySelector(".turn-total")?.textContent}))()')))};const act=async s=>{await js(s);await delay(100)};const shot=async name=>{w.webContents.invalidate();await delay(200);if(${JSON.stringify(output||'')})fs.writeFileSync(${JSON.stringify(output||'')}+'/'+name+'.png',(await w.webContents.capturePage()).toPNG())};const home=${JSON.stringify(path.join(dir,'home'))},user=${JSON.stringify(path.join(dir,'user'))};fs.mkdirSync(home,{recursive:true});fs.mkdirSync(user,{recursive:true});app.setPath('home',home);app.setPath('userData',user);app.whenReady().then(async()=>{try{if(app.getPath('home')!==home||app.getPath('userData')!==user)throw Error('isolation failed');
w=new BrowserWindow({show:false,width:1200,height:900,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});await w.loadFile(${JSON.stringify(path.join(dir,'index.html'))});for(let i=0;i<100&&!await js('!!document.querySelector(".window-select")');i++)await delay(25);
await check('dashboard hides activity','!document.querySelector(".activity-indicator")');await act('document.querySelector("[data-window=one] .window-select").click()');
await check('idle has no indicator','!document.querySelector(".activity-indicator")');await act('activityEvent({type:"activity",phase:"waiting_model"})');
await check('waiting model rotates','document.querySelector(".activity-heading").textContent.includes("waiting for model") && getComputedStyle(document.querySelector(".activity-mark")).animationName==="conversation-arc-rotation" && getComputedStyle(document.querySelector(".activity-mark circle")).animationName==="conversation-arc-length"');
await check('activity and waiting within message flow, waiting after messages','(()=>{const flow=document.querySelector(".conversation-content"),waiting=flow.querySelector(":scope>.background-task-waiting");return !!flow.querySelector(":scope>.activity-indicator")&&!!waiting&&[...flow.querySelectorAll(".chat-message,.activity-indicator")].every(n=>n.compareDocumentPosition(waiting)&Node.DOCUMENT_POSITION_FOLLOWING)})()');
await act('document.querySelector(".usage-toggle").click()');await check('usage opens with gauge icon','document.querySelector(".usage-toggle svg") && document.querySelector(".usage-toggle").getAttribute("aria-expanded")==="true" && !document.querySelector(".usage-details").hidden');await shot('usage-open');await act('document.querySelector(".usage-details").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))');await check('usage inside click keeps it open','!document.querySelector(".usage-details").hidden');await act('document.querySelector(".conversation-content").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))');await check('usage outside click closes it','document.querySelector(".usage-details").hidden && document.querySelector(".usage-toggle").getAttribute("aria-expanded")==="false"');
await delay(1100);await check('timer advances','parseInt(document.querySelector(".activity-time").textContent.replace(/[^0-9]/g,""))>=1');await shot('activity-thinking');
await act('activityEvent({type:"tool",phase:"start",id:"read",name:"Read",input:JSON.stringify({file_path:"package.json"})})');
await act('activityEvent({type:"tool",phase:"start",id:"bash",name:"Bash",input:JSON.stringify({command:"npm test"})})');
await check('folded process mounts no tools and replaces waiting','!document.querySelector(".trace-block,.activity-indicator,.activity-tools") && document.querySelector(".turn-process-summary .trace-title").textContent==="Bash"');await check('running tool names the newest one','document.querySelector(".turn-process-summary .trace-title").getAttribute("aria-description")==="Bash"');
await act('document.querySelector(".turn-process-summary").click()');
await check('expanded running tools appear once in message order','document.querySelectorAll(".trace-block.running").length===2 && [...document.querySelectorAll(".trace-block summary span:nth-child(2)")].map(node=>node.textContent).join(",")==="Read,Bash"');
await act('activityEvent({type:"tool",phase:"end",id:"read",name:"Read",isError:false})');
await check('one complete one running','document.querySelectorAll(".trace-block.done").length===1 && document.querySelectorAll(".trace-block.running").length===1');await shot('activity-tools');await check('remaining running tool still named','document.querySelector(".turn-process-summary .trace-title").textContent==="Bash"');
await act('activityEvent({type:"tool",phase:"end",id:"bash",name:"Bash",isError:true})');
await check('error marks cross','document.querySelector(".trace-block.error .trace-indicator").textContent==="×"');await check('tool end returns to model wait','document.querySelector(".activity-heading").textContent.includes("waiting for model")');
await act('document.querySelector(".turn-process-summary").click()');
await act('activityEvent({type:"reply",text:"The dependency check is finished."})');
for(let i=0;i<200&&await js('!!document.querySelector(".turn-process-group>details[open]")');i++)await delay(25);await check('completion leaves a folded tool summary and total time','!document.querySelector(".activity-indicator,.trace-block") && document.querySelector(".turn-total").textContent.startsWith("✓") && document.querySelector(".turn-process-summary .trace-title").textContent==="Used 2 tools"');await shot('activity-done');
await act('window.elapsed=document.querySelector(".turn-total").textContent;document.querySelector(".turn-process-summary").click()');await delay(1100);
await check('expanded process keeps one tool copy and stopped clock','document.querySelectorAll(".trace-block").length===2 && document.querySelector(".turn-total").textContent===elapsed');
await act('activityEvent({type:"state",state:"idle"});activityEvent({type:"activity",phase:"waiting_model"})');await check('new turn starts clean while old message keeps its tools','document.querySelectorAll(".trace-block").length===2 && document.querySelector(".activity-heading").textContent.includes("waiting for model")');
await act('activityEvent({type:"thinking",phase:"start",id:"thought",startedAt:Date.now()-21000})');await check('20 second thought shows its actual message','document.querySelector(".process-current-thought").textContent.includes("Thinking ·") && parseInt(document.querySelector(".process-current-thought").textContent.split(" · ")[1])>=20 && !document.querySelector(".activity-indicator")');await act('activityEvent({type:"thinking",phase:"start",id:"thought",startedAt:Date.now()-31000})');await check('30 second thought keeps its actual message','document.querySelector(".process-current-thought").textContent.includes("Thinking ·") && parseInt(document.querySelector(".process-current-thought").textContent.split(" · ")[1])>=30 && !document.querySelector(".activity-indicator")');
await act('activityEvent({type:"chunk",text:"Direct answer"})');await check('chunk replaces thinking','document.querySelector(".activity-heading").textContent.includes("responding")');await shot('activity-speech');
await act('activityEvent({type:"tool",phase:"start",id:"long",name:"Read",input:JSON.stringify({file_path:"<img src=x onerror=alert(1)>"+"long-path/".repeat(40)}).slice(0,256)+"…(truncated)"})');await check('tool started after a chunk names the tool','[...document.querySelectorAll(".turn-process-group:last-child .turn-process-summary .trace-title")].at(-1).textContent==="Read"');
w.setSize(620,900);await delay(250);await act('activityEvent({type:"tool",phase:"start",id:"longname",name:"mousecrew_todo_todo_list"})');await check('long tool name stays one line with ellipsis and keeps the full name for hover','getComputedStyle([...document.querySelectorAll(".turn-process-group:last-child .turn-process-summary .trace-title")].at(-1)).textOverflow==="ellipsis" && [...document.querySelectorAll(".turn-process-group:last-child .turn-process-summary .trace-title")].at(-1).getAttribute("aria-description")==="mousecrew_todo_todo_list"');await act('activityEvent({type:"tool",phase:"end",id:"longname",name:"mousecrew_todo_todo_list",isError:false})');




await act('[...document.querySelectorAll(".turn-process-group:last-child .turn-process-summary")].at(-1).click()');
await check('narrow input escapes and stays inside the conversation','!document.querySelector(".trace-block img") && [...document.querySelectorAll(".trace-block.running .trace-command")].some(node=>node.textContent.includes("<img")) && document.querySelector(".conversation-content").scrollWidth<=document.querySelector(".conversation-content").clientWidth');await shot('activity-narrow');
await w.webContents.debugger.attach('1.3');await w.webContents.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});await check('reduced motion stops spinner','[...document.querySelectorAll(".turn-process-group:last-child .trace-spinner,.turn-process-group:last-child .trace-spinner circle")].length===2 && [...document.querySelectorAll(".turn-process-group:last-child .trace-spinner,.turn-process-group:last-child .trace-spinner circle")].every(node=>getComputedStyle(node).animationName==="none")');w.webContents.debugger.detach();
await act('activityDisconnect()');await check('disconnect interrupts without fake success','!document.querySelector(".activity-indicator") && document.querySelector(".turn-total.is-incomplete") && document.body.textContent.includes("Turn incomplete · output above is kept")');
await act('activityEvent({type:"session",sessionId:"next"});activityReconnect()');await check('session clears','!document.querySelector(".activity-indicator")');await act('activityEvent({type:"settings",effort:""});activityEvent({type:"activity",phase:"waiting_model"});activityEvent({type:"thinking",phase:"start",id:"plain",startedAt:Date.now()})');await check('missing effort omits qualifier','[...document.querySelectorAll(".process-current-thought")].at(-1).textContent.includes("Thinking ·")&&![...document.querySelectorAll(".process-current-thought")].at(-1).textContent.includes("with")');await act('activityEvent({type:"session",sessionId:"after-plain"})');
await act('activityEvent({type:"tool",phase:"start",id:"new",name:"Read"})');await act('document.querySelector("[data-window=two] .window-select").click()');await check('other window isolated','!document.querySelector(".activity-indicator")');
await act('document.querySelector("[data-window=one] .window-select").click()');await act('[...document.querySelectorAll(".tabs button")].find(b=>b.textContent==="group").click()');await act('document.querySelector(".sidebar .session").click()');await check('group excludes activity','!document.querySelector(".activity-indicator")');
fs.writeFileSync(${JSON.stringify(path.join(dir,'result.json'))},JSON.stringify({pass:true}));
}catch(e){fs.writeFileSync(${JSON.stringify(path.join(dir,'result.json'))},JSON.stringify({pass:false,error:e.stack,body:w?await js('document.body.innerText').catch(()=>null):null}));}finally{app.quit()}});`);
  const result=spawnSync(testElectron(),[path.join(dir,'driver.cjs')],{encoding:'utf8',timeout:45000});
  assert.equal(result.error,undefined,String(result.error)+result.stderr);assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(readFileSync(path.join(dir,'result.json'),'utf8'));assert.equal(report.pass,true,JSON.stringify(report));
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('activity duration switches seconds to minutes at sixty seconds and minutes to hours at sixty minutes', async t => {
 const React = require('react'), { renderToStaticMarkup } = require('react-dom/server');
 const result = await build({ entryPoints: [fileURLToPath(new URL('../src/ActivityIndicator.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } });
 for (const [seconds, expected] of [[59, '59s'], [60, '1m 00s'], [86, '1m 26s'], [3599, '59m 59s'], [3600, '1h 00m'], [5430, '1h 30m']]) await t.test(`${seconds} seconds => ${expected}`, () => {
  const module = { exports: {} }, hooks = { ...React, useState: initial => [typeof initial === 'function' ? seconds * 1000 : initial, () => {}], useEffect() {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(name => name === 'react' ? hooks : require(name), module, module.exports);
  const markup = renderToStaticMarkup(React.createElement(module.exports.default, { activity: { id: 'one', startedAt: 0, endedAt: null, tools: [], phase: 'waiting_model', word: 'Munching' } }));
  assert.ok(markup.includes(`(${expected} · waiting for model)`), markup);
 });
});
