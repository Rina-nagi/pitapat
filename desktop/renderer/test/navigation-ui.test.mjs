import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url), { build } = require('esbuild');

test('native row selection is once per click and cross-device slots move without disconnecting their rows', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'navigation-ui-'));
  try {
    const devices = `const devices=['A','B'].map(id=>({id,name:id,kind:id==='A'?'local':'ssh',state:'ready',enabled:true,capabilities:[]}));export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>({onOpenVoiceSettings:()=>()=>{}})};`;
    const crew = `const avatar='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0kAAAAASUVORK5CYII=';export default function useCrew(client){return {meetingUpdates:{connection:0,ids:{}},agents:Object.fromEntries(['one','two','three'].map(id=>[id,{displayName:client.deviceId+' '+id,transport:'local',state:'idle'}])),rooms:{one:{messages:[],state:'idle',approvals:{ask:{requestId:'ask'}}},two:{messages:[],state:'idle'},three:{messages:[],state:'idle'}},workspaces:[{id:'desk',displayName:'Workshop',windows:['one','two','three']}],avatars:{one:avatar,two:avatar,three:avatar},profile:{name:'Example',avatar},group:[],orders:[],quotas:{},sessions:{},transport:'ready',notice:'',saveProfileAvatar(){},saveProfileName(){},saveAvatar(){},saveName(){},refreshOrders(){}}}`;
    await build({ entryPoints: [fileURLToPath(new URL('../src/main.jsx', import.meta.url))], bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'navigation-boundaries', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /^\.\/deviceSource\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /^\.\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'crew' ? crew : devices, loader: 'js' }));
      builder.onLoad({ filter: /WindowRow\.jsx$/ }, args => {
        const source = readFileSync(args.path, 'utf8'), anchor = '  const select = useRef(null), returnFocus = useRef(null);';
        assert.ok(source.includes(anchor), 'row selection probe anchor exists');
        return { contents: source.replace(anchor, '  const originalSelect = onSelect; onSelect = () => { (window.selections ||= []).push(id); originalSelect(); };\n' + anchor), loader: 'jsx' };
      });
    } }] });
    cpSync(fileURLToPath(new URL('../public/assets', import.meta.url)), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
    const checks = async function () {
      const js = code => w.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const check = async (label, code) => { if (!await js(code)) throw Error(label + ': ' + await js(`JSON.stringify({selections:window.selections,probe:window.probe,focus:document.activeElement.className,focusText:document.activeElement.textContent.slice(0,100),dialogs:[...document.querySelectorAll('dialog')].map(n=>({open:n.open,cls:n.className})),menu:!!document.querySelector('.ui-context-menu:popover-open')})`)); };
      const click = async (selector, edge = false, button = 'left') => {
        await js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'nearest'})`);
        await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        const point = await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)}),r=n.getBoundingClientRect(),x=Math.round(r.x+${edge ? '3' : 'r.width/2'}),y=Math.round(r.y+r.height/2);if(!n.contains(document.elementFromPoint(x,y)))throw Error('click target is occluded: '+${JSON.stringify(selector)});return{x,y}})()`);
        w.webContents.sendInputEvent({ type: 'mouseDown', ...point, button, clickCount: 1 }); await delay(40);
        w.webContents.sendInputEvent({ type: 'mouseUp', ...point, button, clickCount: 1 }); await delay(80);
      };
      const key = async keyCode => { w.webContents.sendInputEvent({ type: 'keyDown', keyCode }); if (keyCode === 'Enter') w.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); w.webContents.sendInputEvent({ type: 'keyUp', keyCode }); await delay(80); };
      for (let i = 0; i < 100 && !await js('document.querySelectorAll(".window-row").length===6'); i++) await delay(30);
      const row = (device, id) => `[data-sidebar-device=${device}] [data-window=${id}]`;
      for (const [id, suffix, edge] of [['one', ' .window-name', false], ['two', ' .window-status', false], ['three', '', true]]) {
        await click(row('A', id) + suffix, edge);
        await check('one native click selects ' + id, `document.querySelector('${row('A', id)}').classList.contains('selected')&&selections.length===${['one','two','three'].indexOf(id)+1}`);
      }
      await js(`window.probe={disconnects:0,moves:0};customElements.define('navigation-probe',class extends HTMLElement{disconnectedCallback(){probe.disconnects++}connectedMoveCallback(){probe.moves++}});window.rowBefore=document.querySelector('${row('B','one')}');rowBefore.appendChild(document.createElement('navigation-probe'));window.slotsBefore=[...document.querySelectorAll('[data-sidebar-slot]')];`);
      await click(row('B', 'one') + ' .window-select');
      await check('cross-device click selects once without remount or disconnect', `document.querySelector('.desktop:not([hidden])').dataset.device==='B'&&selections.length===4&&rowBefore===document.querySelector('${row('B','one')}')&&probe.disconnects===0&&probe.moves===1&&slotsBefore.every(n=>n.isConnected)`);
      await check('cross-device focus stays on selected button', `document.activeElement===rowBefore.querySelector('.window-select')`);
      await click(row('B', 'two') + ' .editable-avatar');
      await check('avatar editor does not select row', '!!document.querySelector("dialog[open]")&&selections.length===4'); await key('Escape');
      await click(row('B', 'two'), false, 'right');
      await check('right click opens menu without selecting', '!!document.querySelector(".ui-context-menu:popover-open")&&selections.length===4');
      await key('Down'); await check('menu down reaches archive', 'document.activeElement.textContent.includes("归档")');
      await key('Up'); await check('menu up reaches rename', 'document.activeElement.textContent.includes("重命名")'); await key('Enter'); await check('menu Enter opens rename without selecting', '!!document.querySelector("dialog[open]")&&selections.length===4'); await key('Escape');
      await js(`document.querySelector('${row('A','two')} .window-select').focus()`); await key('Enter');
      await check('keyboard Enter selects once across devices', `document.querySelector('.desktop:not([hidden])').dataset.device==='A'&&selections.length===5`);
      await click(row('B', 'one') + ' .window-approval-button');
      await check('approval button selects once without row bubbling', `document.querySelector('.desktop:not([hidden])').dataset.device==='B'&&selections.length===6&&probe.disconnects===0`);
    };
    writeFileSync(path.join(dir, 'driver.cjs'), `const{app,BrowserWindow}=require('electron');const fs=require('node:fs');let w;app.setPath('home',${JSON.stringify(path.join(dir,'home'))});app.setPath('userData',${JSON.stringify(path.join(dir,'user'))});app.whenReady().then(async()=>{try{w=new BrowserWindow({show:false,width:1000,height:800,webPreferences:{backgroundThrottling:false,contextIsolation:true,nodeIntegration:false,sandbox:true}});await w.loadFile(${JSON.stringify(path.join(dir,'index.html'))});await(${checks.toString()})();fs.writeFileSync(${JSON.stringify(path.join(dir,'result.json'))},JSON.stringify({pass:true}));}catch(error){fs.writeFileSync(${JSON.stringify(path.join(dir,'result.json'))},JSON.stringify({pass:false,error:error.stack}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir,'driver.cjs')], { encoding:'utf8', timeout:45000 });
    assert.equal(result.error, undefined, String(result.error));
    const report = JSON.parse(readFileSync(path.join(dir,'result.json'),'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report)); assert.equal(result.status, 0, result.stderr.slice(-1500));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
