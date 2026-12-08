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

test('real Electron renders safe Markdown/Mermaid and preserves disclosure/scroll on refresh', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'project-renderer-'));
  try {
    await build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import DocumentRenderer from './DocumentRenderer.jsx'; import {safeMarkdown,checkDiagram} from './markdownRender.js'; import './document.css'; const root=createRoot(document.getElementById('app')); window.safeMarkdown=safeMarkdown;window.checkDiagram=checkDiagram;window.update=markdown=>root.render(<DocumentRenderer markdown={markdown} title="Feature map"/>);`, loader: 'jsx', resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }, bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent' });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\';img-src \'self\' blob: data:;connect-src \'none\'"><link rel="stylesheet" href="./app.css"><link rel="stylesheet" href="./fixture.css"><div id="app"></div><script type="module" src="./app.js"></script>');
    writeFileSync(path.join(dir, 'fixture.css'), 'html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column;padding:10px;box-sizing:border-box;font-family:Arial;background:#fffaf5}.document-scroll{height:400px}');
    writeFileSync(path.join(dir, 'driver.cjs'), `const {app,BrowserWindow,session}=require('electron');const fs=require('node:fs');let w;const outside=[];const delay=ms=>new Promise(r=>setTimeout(r,ms));const js=s=>w.webContents.executeJavaScript(s,true);const check=async(label,s)=>{if(!await js(s))throw Error(label)};app.setPath('userData',${JSON.stringify(path.join(dir,'user'))});app.whenReady().then(async()=>{try{session.defaultSession.webRequest.onBeforeRequest((details,cb)=>{if(!details.url.startsWith('file:')&&!details.url.startsWith('data:'))outside.push(details.url);cb({cancel:!details.url.startsWith('file:')&&!details.url.startsWith('data:')})});w=new BrowserWindow({show:false,width:900,height:640,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});await w.loadFile(${JSON.stringify(path.join(dir,'index.html'))});for(let i=0;i<100&&!await js('typeof update==="function"');i++)await delay(20);
const input='# Feature map ✅\\n\\n| Item | State |\\n| --- | --- |\\n| Reader | 🧪 |\\n\\n<details><summary>More</summary>Kept text</details>\\n\\n'+'Paragraph.\\n\\n'.repeat(30)+'\\n\`\`\`mermaid\\nflowchart LR\\n A[Start] --> B[Done]\\n\`\`\`\\n<script>window.__projectDocumentAttack=true</script><img src="https://invalid.example/spy"><a href="https://invalid.example">external</a><style>@import "https://invalid.example/css";</style><svg onload="window.__projectDocumentAttack=true"></svg>';
await js('update('+JSON.stringify(input)+')');for(let i=0;i<300&&!await js('!!document.querySelector(".project-diagram")||!!document.querySelector(".diagram-error")');i++)await delay(20);
await check('Markdown table, heading and progress remain','!!document.querySelector("h1") && document.querySelectorAll("td").length===2 && document.body.textContent.includes("✅")');
await check('Mermaid produced visible geometry','!!document.querySelector("svg.project-diagram path") && document.querySelector("svg.project-diagram").getBoundingClientRect().width>0');
await check('Untrusted HTML and links cannot execute or fetch','!window.__projectDocumentAttack && !document.querySelector("article script,article img,article style,article iframe,article a[href],article [onload]")');
await js('document.querySelector("details").open=true;document.querySelector(".document-scroll").scrollTop=240');
await js('update('+JSON.stringify(input.replace('Reader','Updated reader'))+')');for(let i=0;i<300&&!await js('!!document.querySelector(".project-diagram") && document.body.textContent.includes("Updated reader")');i++)await delay(20);
await check('Details and scroll retained after content change','document.querySelector("details").open && document.querySelector(".document-scroll").scrollTop===240');
const unsafe=['%%{init: {"securityLevel":"loose"}}%%\\nflowchart LR\\nA-->B','flowchart LR\\nA["<img src=x onerror=alert(1)>"]','flowchart LR\\nclick A "https://invalid.example"','flowchart LR\\nclassDef attack fill:url(https://invalid.example)'];
for(const source of unsafe)await check('Unsafe Mermaid rejected','(()=>{try{checkDiagram('+JSON.stringify(source)+');return false}catch{return true}})()');
if(outside.length)throw Error('External requests were attempted');
fs.writeFileSync(${JSON.stringify(path.join(dir,'result.json'))},JSON.stringify({pass:true,outside}));
}catch(e){fs.writeFileSync(${JSON.stringify(path.join(dir,'result.json'))},JSON.stringify({pass:false,error:e.stack,body:w?await js('document.body.innerText').catch(()=>null):null,unsafe:w?await js('Array.from(document.querySelectorAll("article script,article img,article style,article iframe,article a[href],article [onload]")).map(x=>x.outerHTML)').catch(()=>null):null,outside}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir,'driver.cjs')], { encoding: 'utf8', timeout: 40000 });
    const report = JSON.parse(readFileSync(path.join(dir,'result.json'),'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report)); assert.equal(result.status, 0, result.stderr.slice(-1500));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
