import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url), { build } = require('esbuild');

test('mobile home image uses production CSS order and real pointer input without shrinking twice or closing', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'home-image-viewer-'));
  try {
    copyFileSync(fileURLToPath(new URL('../public/assets/dashboard-mascot.png', import.meta.url)), path.join(dir, 'large.png'));
    await build({
      stdin: {
        contents: `import React from 'react';import {createRoot} from 'react-dom/client';import HomeAttachment from './HomeAttachment.jsx';import './image-viewer.css';import './home-group.css';import '../mobile/mobile-groups.css';const client={readHomeAttachment:async()=>await(await fetch('./large.png')).blob()};createRoot(document.getElementById('app')).render(<main className="mobile-shell"><HomeAttachment attachment={{name:'large.png',url:'/uploads/large.png'}} client={client}/></main>);`,
        loader: 'jsx', resolveDir: fileURLToPath(new URL('../src', import.meta.url)),
      },
      bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
    });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' blob:;connect-src \'self\'"><style>html,body,#app,.mobile-shell{box-sizing:border-box;margin:0;width:100%;height:100%}</style><link rel="stylesheet" href="./app.css"><div id="app"></div><script type="module" src="./app.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), `const{app,BrowserWindow}=require('electron');const fs=require('node:fs');let window;const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));const js=source=>window.webContents.executeJavaScript(source,true);const wait=async source=>{for(let index=0;index<300;index++){if(await js(source))return;await delay(10)}throw Error('Timed out: '+source)};const click=async point=>{window.webContents.sendInputEvent({type:'mouseDown',x:Math.round(point.x),y:Math.round(point.y),button:'left',clickCount:1});window.webContents.sendInputEvent({type:'mouseUp',x:Math.round(point.x),y:Math.round(point.y),button:'left',clickCount:1});await delay(50)};app.setPath('userData',${JSON.stringify(path.join(dir, 'user'))});app.whenReady().then(async()=>{try{window=new BrowserWindow({show:false,width:390,height:780,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});await window.loadFile(${JSON.stringify(path.join(dir, 'index.html'))});await wait('document.querySelector(".home-attachment>button")');await js('document.querySelector(".home-attachment>button").click()');await wait('document.querySelector(".home-attachment-image img")?.complete');await js('document.querySelector(".home-attachment-image").click()');await wait('document.querySelector(".image-viewer-dialog")?.open&&document.querySelector(".image-viewer-canvas img")?.complete');const layout=await js('(()=>{const image=document.querySelector(".image-viewer-canvas img"),canvas=document.querySelector(".image-viewer-canvas"),style=getComputedStyle(image),rect=image.getBoundingClientRect(),bounds=canvas.getBoundingClientRect();return{naturalWidth:image.naturalWidth,offsetWidth:image.offsetWidth,renderedWidth:rect.width,canvasWidth:bounds.width,maxWidth:style.maxWidth,maxHeight:style.maxHeight,ratio:document.querySelector(".image-viewer-ratio").textContent,point:{x:rect.left+rect.width/2,y:rect.top+rect.height/2}}})()');if(layout.naturalWidth!==1254||layout.offsetWidth!==1254||layout.renderedWidth<layout.canvasWidth*.9||layout.maxWidth!=='none'||layout.maxHeight!=='none')throw Error('bad layout '+JSON.stringify(layout));await click(layout.point);if(!await js('document.querySelector(".image-viewer-dialog")?.open'))throw Error('real image click closed viewer');const backdrop=await js('(()=>{const canvas=document.querySelector(".image-viewer-canvas").getBoundingClientRect(),image=document.querySelector(".image-viewer-canvas img").getBoundingClientRect();return{x:canvas.left+canvas.width/2,y:Math.max(canvas.top+8,Math.min(image.top-8,canvas.bottom-8))}})()');await click(backdrop);await wait('!document.querySelector(".image-viewer-dialog")');fs.writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))},JSON.stringify({pass:true,layout}));}catch(error){fs.writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))},JSON.stringify({pass:false,error:error.stack}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 45000 });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report));
    assert.equal(result.status, 0, result.stderr.slice(-1500));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
