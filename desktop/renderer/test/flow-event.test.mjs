import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');

test('long stderr folds to six lines and expands to the exact full block', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flow-event-'));
  try {
    await build({
      stdin: {
        contents: `import React from 'react';import{createRoot}from'react-dom/client';import FlowEvent from './FlowEvent.jsx';import{Trace}from './Conversation.jsx';import './conversation.css';const root=createRoot(document.getElementById('app'));window.renderFlow=event=>root.render(<FlowEvent event={event}/>);window.renderTrace=trace=>root.render(<Trace trace={trace}/>);`,
        loader: 'jsx',
        resolveDir: fileURLToPath(new URL('../src', import.meta.url)),
      },
      bundle: true,
      format: 'esm',
      outfile: path.join(dir, 'app.js'),
      logLevel: 'silent',
    });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><link rel="stylesheet" href="./app.css"><div id="app"></div><script type="module" src="./app.js"></script>');
    const longText = `stderr · ${Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n')}`;
    const shortText = 'stderr · line 1\nline 2\nline 3';
    const upstreamText = Array.from({ length: 20 }, (_, index) => `upstream ${index + 1}`).join('\n');
    writeFileSync(path.join(dir, 'driver.cjs'), `const{app,BrowserWindow}=require('electron');const fs=require('node:fs');let w,step='load';const longEvent=${JSON.stringify({ kind: 'process', text: longText, ts: '2026-01-01T00:00:00Z' })};const shortEvent=${JSON.stringify({ kind: 'process', text: shortText })};const upstreamEvent=${JSON.stringify({ kind: 'error', text: upstreamText })};const delay=ms=>new Promise(r=>setTimeout(r,ms));const js=s=>w.webContents.executeJavaScript(s,true);const render=event=>js('renderFlow('+JSON.stringify(event)+')');const trace=event=>js('renderTrace('+JSON.stringify(event)+')');const check=async(name,s)=>{step=name;if(!await js(s))throw Error(name)};app.setPath('userData',${JSON.stringify(path.join(dir, 'user'))});app.whenReady().then(async()=>{try{w=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});await w.loadFile(${JSON.stringify(path.join(dir, 'index.html'))});for(let i=0;i<100&&!await js('typeof renderFlow==="function"');i++)await delay(20);await check('renderer ready','typeof renderFlow==="function"');step='render long';await render(longEvent);await delay(40);await check('long stderr is collapsed','!!document.querySelector("details.stderr-collapsible")&&!document.querySelector("details").open');await check('only six lines are visible','document.querySelector(".stderr-preview").textContent.match(/line/g).length===6&&getComputedStyle(document.querySelector(".stderr-full")).display==="none"');step='expand';await js('document.querySelector("summary").click()');await delay(40);await check('expanded stderr is exact','document.querySelector("details").open&&document.querySelector(".stderr-full").textContent==='+JSON.stringify(longEvent.text)+'&&getComputedStyle(document.querySelector(".stderr-preview")).display==="none"');step='render short';await render(shortEvent);await delay(40);await check('three-line stderr does not fold','!document.querySelector("details")&&document.querySelector(".flow-text").textContent==='+JSON.stringify(shortEvent.text));step='render upstream';await render(upstreamEvent);await delay(40);await check('upstream errors do not fold','!document.querySelector("details")&&document.querySelector(".flow-text").textContent==='+JSON.stringify(upstreamEvent.text));step='empty thought';await trace({type:'thought',id:'empty',status:'done',durationMs:29000,text:'',effort:'high'});await delay(40);await check('empty thought is not expandable','!!document.querySelector("div.thought-row")&&!document.querySelector("details")&&document.querySelector(".thought-row").textContent.includes("Thought for 29s")');step='full thought';await trace({type:'thought',id:'full',status:'done',durationMs:81000,text:'exact thought\\nsecond line',effort:'high'});await delay(40);await check('full thought is collapsed','!!document.querySelector("details.thought-row")&&!document.querySelector("details").open');await js('document.querySelector("summary").click()');await delay(40);await check('full thought expands exactly','document.querySelector("details").open&&document.querySelector(".thought-row pre").textContent.split(String.fromCharCode(10)).join("|")==="exact thought|second line"');fs.writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))},JSON.stringify({pass:true}));}catch(error){fs.writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))},JSON.stringify({pass:false,error:step+': '+error.stack}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], {
      encoding: 'utf8', timeout: 40_000,
    });
    const reportPath = path.join(dir, 'result.json');
    assert.equal(existsSync(reportPath), true, result.error?.message || result.stderr);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report));
    assert.equal(result.status, 0, result.stderr.slice(-1500));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
