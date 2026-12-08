import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron } from './test-electron.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');

test('real message groups keep manual tool disclosure visible through normal streaming events', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'process-disclosure-'));
  try {
    await build({ stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';import ChatMessage from './Conversation.jsx';import {OrdinaryConversation} from './ordinaryConversation.js';import TerminalBoard from './TerminalBoard.jsx';import{applyAgentEvent,finishTurn,replaceTurnSnapshot}from './messages.js';import './theme.css';import './typography.css';import './conversation.css';
const root=createRoot(document.getElementById('app'));let room,mobile,legacy,waiting,serial=0;
const render=()=>root.render(<OrdinaryConversation.Provider value={true}><div className={(mobile?'mobile-messages':'conversation-content')+' ordinary-conversation'}><ChatMessage key={serial+':'+room.messages[0].id} activity={room.activity} waiting={waiting} message={{...room.messages[0],...(legacy?{turn:undefined}:{}),name:'Example',avatar:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'}}/></div></OrdinaryConversation.Provider>);
window.start=(m,n,l)=>{serial++;mobile=m;legacy=l;waiting=false;document.body.className=m?'mobile-shell':'';document.getElementById('app').className=m?'mobile-conversation':'';document.getElementById('mobile-style').media=m?'all':'not all';room={id:'sample',messages:[],active:null};for(let i=0;i<n;i++)room=applyAgentEvent(room,{type:'tool',phase:'start',id:'tool-'+i,name:'Tool '+i,turnId:'turn-'+serial,input:'input',output:'first'});render()};
window.sendEvent=event=>{room=applyAgentEvent(room,event);render()};
window.setWaiting=value=>{waiting=value;render()};
window.update=(index,phase,output='updated')=>{room=applyAgentEvent(room,{type:'tool',phase,id:'tool-'+index,name:'Tool '+index,output});render()};
window.finish=()=>{room=applyAgentEvent(room,{type:'reply',text:'finished'});render()};
window.say=()=>{room=applyAgentEvent(room,{type:'chunk',text:'I checked the first part.'});room=applyAgentEvent(room,{type:'text:end',content:'I checked the first part.'});room=applyAgentEvent(room,{type:'activity',phase:'waiting_model'});render()};
window.restore=()=>{const turn=room.messages[0].turn;room={...finishTurn({...room,active:null}),active:room.active};room=replaceTurnSnapshot(room,turn);render()};
window.streaming=()=>room.messages[0].phase==='streaming';
window.toggleProcess=()=>flushSync(()=>document.querySelector('.turn-process-summary').click());
const renderBoard=()=>root.render(<TerminalBoard name="Example" room={room} messages={room.messages} value="" onChange={()=>{}} onSend={()=>{}}/>);
window.showBoard=()=>{room={id:'sample',messages:[],active:null};for(let i=0;i<2;i++)room=applyAgentEvent(room,{type:'tool',phase:'start',id:'board-'+i,name:'Tool '+i,input:'sample',output:'output'});room=applyAgentEvent(room,{type:'tool',phase:'end',id:'board-1'});room=applyAgentEvent(room,{type:'thinking',phase:'start',id:'board-thought',startedAt:Date.now()});renderBoard()};
window.completeBoard=()=>{room=applyAgentEvent(room,{type:'tool',phase:'end',id:'board-0'});room=applyAgentEvent(room,{type:'thinking',phase:'end',id:'board-thought',durationMs:1000});renderBoard()};`, loader: 'jsx', resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }, bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), logLevel: 'silent', plugins: [{ name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: fileURLToPath(new URL(`../public${args.path}`, import.meta.url)) })); } }], loader: { '.ttf': 'file', '.otf': 'file' } });
    await build({ stdin: { contents: "@import './mobile.css';@import './mobile-conversation.css';", loader: 'css', resolveDir: fileURLToPath(new URL('../mobile', import.meta.url)) }, bundle: true, outfile: path.join(dir, 'mobile.css'), logLevel: 'silent' });
    mkdirSync(path.join(dir, 'assets'));
    cpSync(fileURLToPath(new URL('../public/assets/terminal-mouse.png', import.meta.url)), path.join(dir, 'assets/terminal-mouse.png'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\';img-src \'self\' data:;connect-src \'none\'"><link rel="stylesheet" href="./app.css"><link rel="stylesheet" href="./mobile.css" id="mobile-style" media="not all"><div id="app"></div><script type="module" src="./app.js"></script>');
    const result = spawnSync(testElectron(), [fileURLToPath(new URL('./process-disclosure-driver.cjs', import.meta.url)), dir], { encoding: 'utf8', timeout: 45000 });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    console.log(JSON.stringify(report));
    assert.equal(report.pass, true, JSON.stringify(report));
    assert.equal(result.status, 0, result.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
