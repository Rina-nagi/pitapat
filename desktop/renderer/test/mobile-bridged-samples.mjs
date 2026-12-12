import { build } from 'esbuild';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { testElectron } from './test-electron.mjs';
import { viteFileUrl } from './vite-file-url.mjs';

const renderer = fileURLToPath(new URL('..', import.meta.url));
const [output, sceneFile] = process.argv.slice(2);
const out = path.resolve(output), data = JSON.parse(readFileSync(sceneFile, 'utf8'));
const realHome = realpathSync.native(userInfo().homedir), home = realpathSync.native(process.env.HOME);
const outside = (a, b) => { const rel = path.relative(a, b); return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel); };
assert.ok(outside(realHome, home) && outside(home, realHome), 'sampling requires an isolated HOME, not the real home or its ancestor');
assert.equal(new URL(data.baseUrl).hostname, '127.0.0.1');
const token = JSON.parse(readFileSync(data.authFile, 'utf8')).token;
const run = mkdtempSync(path.join(tmpdir(), 'mobile-bridged-'));
const bundle = path.join(run, 'bundle'); mkdirSync(bundle); mkdirSync(out, { recursive: true });
const requests = [], sockets = new Set();
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/') || req.url === '/healthz') {
    requests.push({ method: req.method, route: req.url });
    const captured = req.method === 'GET' && (req.url === '/api/agents/status' ? data.status : req.url === '/api/workspaces' ? data.workspaces : data.seats[req.url]);
    if (captured) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(captured)); return; }
    const upstream = http.request(new URL(req.url, data.baseUrl), { method: req.method, headers: { ...req.headers, host: new URL(data.baseUrl).host, authorization: `Bearer ${token}` } }, reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
    req.pipe(upstream); res.on('close', () => upstream.destroy());
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    return;
  }
  const base = req.url.startsWith('/assets/') ? path.join(renderer, 'public') : bundle;
  const file = path.resolve(base, req.url === '/' ? 'index.html' : `.${req.url}`);
  if (!file.startsWith(base + path.sep)) { res.writeHead(403); res.end(); return; }
  try { res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.html') ? 'text/html' : 'application/octet-stream'); res.end(readFileSync(file)); }
  catch { res.writeHead(404); res.end(); }
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
const preferences = () => JSON.parse(execFileSync('/usr/bin/python3', ['-c', 'import subprocess,plistlib,json; print(json.dumps(plistlib.loads(subprocess.check_output(["/usr/bin/defaults","export","com.github.Electron","-"])),default=str))'], { encoding: 'utf8' }));
const before = process.platform === 'darwin' ? preferences() : {};
const css = readFileSync(path.join(renderer, 'mobile/main.jsx'), 'utf8').split('\n').filter(line => /import .*\.css/.test(line)).join('\n').replaceAll("'../src/", "'./src/").replaceAll("'./", "'./mobile/").replaceAll("'./mobile/src/", "'./src/");
const entry = `import React from 'react'; import {createRoot} from 'react-dom/client'; import MobileApp from './mobile/MobileApp.jsx';
${css}
const session={phase:'connected',revision:1},devices=[{id:'home',name:'隔离的家',baseUrl:location.origin,kind:'web',state:'ready',capabilities:${JSON.stringify(data.health.capabilities)}}];
const source={kind:'web',origin:location.origin,session:()=>session,devices:()=>devices,offers:()=>[],subscribe:()=>()=>{},localBridge:()=>undefined,connection:async()=>({baseUrl:location.origin,token:'isolated-sample-only'}),retry(){},unauthorized(){throw Error('sample authorization failed')}};
createRoot(document.getElementById('root')).render(<MobileApp source={source}/>);`;
const driver = String.raw`const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),assert=require('node:assert/strict'),path=require('node:path');
const [url,dir,out,target,text]=process.argv.slice(2); const errors=[],checks=[];
for(const p of ['home','data','session'])fs.mkdirSync(path.join(dir,p));
app.setPath('home',path.join(dir,'home')); app.setPath('userData',path.join(dir,'data')); app.setPath('sessionData',path.join(dir,'session'));
assert.equal(app.getPath('home'),path.join(dir,'home'));assert.equal(app.getPath('userData'),path.join(dir,'data'));
const delay=ms=>new Promise(r=>setTimeout(r,ms)); let win;
app.whenReady().then(async()=>{try{
win=new BrowserWindow({show:false,useContentSize:true,width:390,height:844,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
win.webContents.on('console-message',e=>{if(e.level===3)errors.push(e.message)});
const js=s=>win.webContents.executeJavaScript(s,true);
const wait=async s=>{for(let i=0;i<400;i++){if(await js(s))return;await delay(25)}throw Error('wait '+s+'\n'+await js('document.body.innerText'))};
await win.loadURL(url);await wait('!!document.querySelector("[data-resident-device]")');
assert.deepEqual(await js('window.initialStorage'),{local:0,session:0}); checks.push('fresh local/session storage');
await wait('[...document.querySelectorAll(".mobile-window strong")].some(n=>n.textContent.includes("B鼠"))');await js('document.fonts.ready');
assert.deepEqual(await js('({width:innerWidth,height:innerHeight})'),{width:390,height:844});
assert.equal(await js('document.querySelector(".mobile-page").scrollWidth<=390'),true);
await wait('[...document.images].every(image=>image.complete&&image.naturalWidth>0)');
fs.writeFileSync(out+'/phone-list.png',(await win.webContents.capturePage()).toPNG());
await js('document.querySelector("[data-window='+target+']").click()');await wait('!!document.querySelector(".mobile-conversation textarea")&&!document.querySelector(".mnav-under")');
await wait('!document.querySelector(".mobile-send").disabled||!document.querySelector(".mobile-connection").textContent.trim()');
assert.equal(await js('[...document.querySelectorAll("button")].some(n=>["终端看板","窗口菜单","窗口设置","添加图片或文件"].includes(n.getAttribute("aria-label")))'),false);
assert.equal(await js('!!document.querySelector("input[type=file]")'),false);
await js('(()=>{const t=document.querySelector("textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(t,'+JSON.stringify(text)+');t.dispatchEvent(new Event("input",{bubbles:true}));})()');
await wait('!document.querySelector(".mobile-send").disabled');await js('document.querySelector(".mobile-send").click()');
await wait('document.querySelector("textarea").value===""');await wait('document.querySelector(".mobile-messages").textContent.includes('+JSON.stringify(text)+')');
assert.equal(await js('document.body.innerText.includes("这一轮没补上")'),false);
checks.push('real MobileApp/useCrew/deviceClient sends text, with no local controls, attachment input or snapshot warning');
fs.writeFileSync(out+'/phone-chat.png',(await win.webContents.capturePage()).toPNG());
assert.deepEqual(errors,[]);checks.push('no captured JavaScript console errors; DevTools network console is not covered');
fs.writeFileSync(out+'/phone-report.json',JSON.stringify({checks,errors,paths:{home:app.getPath('home'),userData:app.getPath('userData')},viewport:{width:390,height:844}},null,2));
}catch(error){fs.writeFileSync(out+'/phone-report.json',JSON.stringify({checks,errors,error:error.stack},null,2));process.exitCode=1}finally{app.quit()}});`;
try {
  await build({ stdin: { contents: entry, loader: 'jsx', resolveDir: renderer }, bundle: true, format: 'esm', outdir: bundle, entryNames: 'app', loader: { '.ttf': 'file', '.otf': 'file', '.webp': 'file' }, plugins: [viteFileUrl, { name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }] });
  writeFileSync(path.join(bundle, 'index.html'), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="app.css"><div id="root"></div><script>window.initialStorage={local:localStorage.length,session:sessionStorage.length};</script><script type="module" src="app.js"></script>');
  writeFileSync(path.join(run, 'driver.cjs'), driver);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(testElectron(), [path.join(run, 'driver.cjs'), `http://127.0.0.1:${server.address().port}/`, run, out, data.target, data.message], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; }); child.stdout.resume();
  const timer = setTimeout(() => child.kill('SIGTERM'), 40000);
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }); clearTimeout(timer);
  const report = JSON.parse(readFileSync(path.join(out, 'phone-report.json'), 'utf8'));
  assert.equal(code, 0, report.error || stderr); assert.ok(!report.error, report.error);
  assert.ok(requests.some(row => row.method === 'POST' && row.route === `/api/agent/${data.target}/chat`));
  assert.ok(!requests.some(row => /\/sessions|\/settings|\/files\//.test(row.route)));
  assert.ok(!requests.some(row => row.route === `/api/agent/${data.target}/turn`));
  const after = process.platform === 'darwin' ? preferences() : {};
  const preferenceChanges = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  assert.ok(preferenceChanges.every(key => ['AppleTextDirection', 'NSForceRightToLeftWritingDirection', 'NSTreatUnknownArgumentsAsOpen', 'SKPurchaseIntentUpdatesLastChecked'].includes(key)));
  writeFileSync(path.join(out, 'phone-requests.json'), JSON.stringify({ requests, preferenceChanges }, null, 2));
  console.log(`PASS bridged phone: ${report.checks.length} checks, 390x844, real MobileApp/useCrew/deviceClient, captured A status unchanged; text POST forwarded to isolated A; preferences changed keys=${preferenceChanges.join(',') || 'none'}`);
} finally {
  for (const socket of sockets) socket.destroy(); server.close(); rmSync(run, { recursive: true, force: true });
}
