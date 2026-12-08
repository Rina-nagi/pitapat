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

test('real file preview keeps HTML/SVG inert, sanitizes Markdown, decodes complete images and omits truncated images', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'file-preview-'));
  const imageBytes = readFileSync(fileURLToPath(new URL('../public/assets/dashboard-mascot.png', import.meta.url)));
  try {
    await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import FilePreview from './FilePreview.jsx';import './files.css';import './document.css';const root=createRoot(document.getElementById('app'));window.preview=file=>root.render(<FilePreview key={file.name} file={file}/>);`, loader: 'jsx', resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }, bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent' });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\';img-src \'self\' data:;connect-src \'none\'"><link rel="stylesheet" href="./app.css"><div id="app"></div><script type="module" src="./app.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), `const {app,BrowserWindow,session}=require('electron');const fs=require('node:fs');const outside=[];let w;const delay=ms=>new Promise(r=>setTimeout(r,ms));const js=s=>w.webContents.executeJavaScript(s,true);const check=async(label,s)=>{if(!await js(s))throw Error(label)};const wait=async s=>{for(let i=0;i<200;i++){if(await js(s))return;await delay(10)}throw Error('Timed out: '+s)};const mouseClick=async(point,clickCount=1)=>{w.webContents.sendInputEvent({type:'mouseDown',x:Math.round(point.x),y:Math.round(point.y),button:'left',clickCount});w.webContents.sendInputEvent({type:'mouseUp',x:Math.round(point.x),y:Math.round(point.y),button:'left',clickCount});await delay(40)};app.setPath('userData',${JSON.stringify(path.join(dir, 'user'))});app.whenReady().then(async()=>{try{
      session.defaultSession.webRequest.onBeforeRequest((details,cb)=>{const allowed=/^(file|data):/.test(details.url);if(!allowed)outside.push(details.url);cb({cancel:!allowed})});
      w=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});await w.loadFile(${JSON.stringify(path.join(dir,'index.html'))});await wait('typeof preview==="function"');
      const attack='<script>window.fileAttack=true</script><img src="https://invalid.example/spy" onerror="window.fileAttack=true"><svg onload="window.fileAttack=true"></svg>';
      for(const name of ['sample.html','sample.svg','sample.md']){
        const markdown=name.endsWith('.md');
        await js('preview('+JSON.stringify({name,type:'text',content:attack,size:attack.length})+')');await wait(markdown?'!!document.querySelector(".document-markdown")':'!!document.querySelector(".file-source")');
        if(markdown){
          await check('One named toggle, initially formatted','document.querySelectorAll(".file-preview-mode").length===1&&document.querySelector(".file-preview-mode[aria-pressed=false]").getAttribute("aria-label").includes("排好版")');
          await check('Markdown reuses sanitized path','!window.fileAttack&&!document.querySelector("article script,article img,article svg,article [onerror],article [onload]")');
          await js('document.querySelector(".file-preview-mode").click()');await wait('!!document.querySelector(".file-source")');
        }
        await check('Raw content remains text','document.querySelector("pre").textContent.includes("<script>")&&!window.fileAttack&&!document.querySelector("#app script,#app img,#app svg:not(.file-preview-mode>svg)")');
        if(markdown){
          await js('document.querySelector(".file-preview-mode[aria-pressed=true]").click()');await wait('!!document.querySelector(".document-markdown")');
          await check('Same button returns to formatted','!!document.querySelector(".file-preview-mode[aria-pressed=false]")&&!document.querySelector(".file-source")');
        } else await check('Non-Markdown raw files have no toggle','!document.querySelector(".file-preview-mode")');
      }
      const image={name:'pixel.png',type:'image',encoding:'base64',mimeType:'image/png',size:${imageBytes.length},truncated:false,content:${JSON.stringify(imageBytes.toString('base64'))}};
      await js('preview('+JSON.stringify(image)+')');await wait('document.querySelector("img")?.complete');await check('Complete image decodes','document.querySelector("img").naturalWidth===1254');
      await js('document.querySelector(\\'button[aria-label="查看图片 pixel.png"]\\').click()');await wait('document.querySelector(".image-viewer-dialog")?.open&&document.querySelector(".image-viewer-canvas img")?.complete&&document.querySelector(".image-viewer-ratio")?.textContent!=="100%"');await check('File image opens shared viewer','document.querySelector(".image-viewer-ratio")?.textContent.endsWith("%")&&document.querySelectorAll(".image-viewer-controls button").length===5');
      await check('Viewer image keeps natural layout before transform','(()=>{const image=document.querySelector(".image-viewer-canvas img"),canvas=document.querySelector(".image-viewer-canvas");return image.offsetWidth===image.naturalWidth&&image.getBoundingClientRect().width<=canvas.getBoundingClientRect().width+1})()');
      const imagePoint=await js('(()=>{const r=document.querySelector(".image-viewer-canvas img").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()');
      await mouseClick(imagePoint);await check('Real image click keeps the viewer open','document.querySelector(".image-viewer-dialog")?.open===true');await delay(400);
      await mouseClick(imagePoint,1);await mouseClick(imagePoint,2);await wait('document.querySelector(".image-viewer-ratio")?.textContent==="100%"');
      await js('document.querySelector(".image-viewer-ratio").click()');await wait('document.querySelector(".image-viewer-ratio")?.textContent!=="100%"');const fitRatio=await js('document.querySelector(".image-viewer-ratio").textContent');
      const backdropPoint=await js('(()=>{const c=document.querySelector(".image-viewer-canvas").getBoundingClientRect(),i=document.querySelector(".image-viewer-canvas img").getBoundingClientRect(),points=[{x:c.left+8,y:c.top+8},{x:c.right-8,y:c.top+8},{x:c.left+8,y:c.bottom-8},{x:c.right-8,y:c.bottom-8}];return points.find(p=>p.x<i.left||p.x>i.right||p.y<i.top||p.y>i.bottom)})()');
      await mouseClick(backdropPoint);await wait('!document.querySelector(".image-viewer-dialog")');
      await js('document.querySelector(\\'button[aria-label="查看图片 pixel.png"]\\').click()');await wait('document.querySelector(".image-viewer-dialog")?.open');
      await js('document.querySelector(\\'button[aria-label="放大图片"]\\').click()');await wait('parseInt(document.querySelector(".image-viewer-ratio")?.textContent,10)>parseInt('+JSON.stringify(fitRatio)+',10)');
      await js('[...document.querySelectorAll(".image-viewer-controls button")].find(button=>button.textContent==="复位").click()');await wait('document.querySelector(".image-viewer-ratio")?.textContent==='+JSON.stringify(fitRatio));
      await js('document.querySelector(".image-viewer-canvas").dispatchEvent(new KeyboardEvent("keydown",{key:"+",bubbles:true}))');await wait('parseInt(document.querySelector(".image-viewer-ratio")?.textContent,10)>parseInt('+JSON.stringify(fitRatio)+',10)');
      await js('document.querySelector(".image-viewer-canvas").dispatchEvent(new KeyboardEvent("keydown",{key:"0",bubbles:true}))');await wait('document.querySelector(".image-viewer-ratio")?.textContent==='+JSON.stringify(fitRatio));
      await js('document.querySelector(\\'button[aria-label="关闭大图"]\\').click()');await wait('!document.querySelector(".image-viewer-dialog")');
      await js('preview('+JSON.stringify({...image,name:'large.png',size:400000,truncated:true})+')');await wait('!!document.querySelector(".file-unavailable")');await check('Truncated image never becomes img','!document.querySelector("img")&&document.body.textContent.includes("这一版看不了完整图片")');
      await js('preview('+JSON.stringify({name:'large.txt',type:'text',content:'first line\\nsecond',size:400000,returnedBytes:262144,truncated:true})+')');await wait('!!document.querySelector(".file-source")');await check('Text keeps prefix and truncation notice','document.querySelectorAll(".file-line-number").length===2&&document.body.textContent.includes("这里只显示开头")');
      await js('preview('+JSON.stringify({name:'binary.bin',type:'binary',mimeType:'application/octet-stream',size:20,content:'hidden bytes'})+')');await wait('!!document.querySelector(".file-unavailable")');await check('Binary has metadata only','!document.body.textContent.includes("hidden bytes")&&document.body.textContent.includes("20 B")');
      await check('File content is not persisted','localStorage.length===0&&sessionStorage.length===0');
      if(outside.length)throw Error('External requests attempted');fs.writeFileSync(${JSON.stringify(path.join(dir,'result.json'))},JSON.stringify({pass:true}));
    }catch(error){fs.writeFileSync(${JSON.stringify(path.join(dir,'result.json'))},JSON.stringify({pass:false,error:error.stack}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 45000 });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report)); assert.equal(result.status, 0, result.stderr.slice(-1500));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
