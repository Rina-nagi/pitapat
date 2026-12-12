import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
export async function renderDeviceMenu(repo, output, label, screenshots = true) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repo/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'device-menu-'));
  mkdirSync(output, { recursive: true });
  const fixture = `import {deviceSurfaceData,deviceSurfaceClient} from ${JSON.stringify(path.join(here, 'device-surface-data.mjs'))};
const kind=new URLSearchParams(location.search).get('case');
window.deviceMenuFixture={initialStorage:{local:localStorage.length,session:sessionStorage.length},reads:[],terminals:{opened:[],closed:[]}};
export const bridge={onOpenVoiceSettings:()=>()=>{},styleNonce:'synthetic-terminal-style',openTerminal:async()=>{const id='synthetic-terminal-'+(deviceMenuFixture.terminals.opened.length+1);deviceMenuFixture.terminals.opened.push(id);setTimeout(()=>deviceMenuFixture.terminalListener?.({type:'data',id,data:'C001 session kept\\r\\n'}),30);return{id};},closeTerminal:async id=>deviceMenuFixture.terminals.closed.push(id),writeTerminal:async()=>{},resizeTerminal:async()=>{},onTerminalEvent:listener=>{deviceMenuFixture.terminalListener=listener;return()=>{deviceMenuFixture.terminalListener=null;};}};
export const devices=[{id:'remote',kind:'ssh',name:'样张远端',sshTarget:'synthetic-host',state:kind==='menu-disabled'?'disabled':'ready',reason:kind==='menu-disabled'?'user':undefined,enabled:kind!=='menu-disabled',capabilities:[]},{id:'local',kind:'local',name:'这台电脑',state:'ready',enabled:true,capabilities:[]}];
export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>bridge};
const crews=new Map();
export default function useCrew(client){if(!crews.has(client.deviceId)){const data=deviceSurfaceData('device-connected');data.workspaces=[{id:'desk',displayName:client.deviceId==='local'?'本机工位':'远端工位',windows:['primary']}];data.sideWindows=[];
for(let n=0;n<20;n++)data.agents['extra-'+n]={displayName:client.deviceId+' 样张小机 '+(n+1),state:'idle',activity:null,turn:null,process:null,processAlive:true};
crews.set(client.deviceId,data);}return crews.get(client.deviceId);}
export const createDeviceClient=(_source,id)=>{const device=devices.find(d=>d.id===id),client=deviceSurfaceClient('device-connected',id,device,bridge),api=client.api,health=client.health;
client.health=async()=>{await new Promise(r=>setTimeout(r,80));return health();};
client.api=async(route,options)=>{deviceMenuFixture.reads.push({id,route});if(route==='/api/login/providers')await new Promise(r=>setTimeout(r,160));const reply=await api(route,options);if(route.startsWith('/api/logs'))reply.entries=reply.entries.map(entry=>({...entry,text:id+' 的日志 · '+entry.text}));return reply;};return client;};`;
  const dir = path.join(scene, 'desktop'); mkdirSync(dir);
  await build({ entryPoints: [path.join(renderer, 'src/main.jsx')], bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'device-menu-boundaries', setup(builder) {
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
    builder.onResolve({ filter: /\/useCrew\.js$|^device-menu-fixture$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onResolve({ filter: /^\.\/terminalView\.js$/ }, () => ({ path: 'terminal', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew: fixture, devices: 'export{deviceSource,createDeviceClient}from"device-menu-fixture";', home: 'export default()=>({enabled:false});', terminal: `import{createTerminalView as create}from ${JSON.stringify(path.join(renderer, 'src/terminalView.js'))};export function createTerminalView(...args){const result=create(...args);deviceMenuFixture.terminal=result.terminal;return result;}` }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
  } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
  const home = path.join(scene, 'outer-home'), bin = path.join(scene, 'bin'); mkdirSync(home); mkdirSync(bin);
  writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho FAKE-CLAUDE-BLOCKED >&2\nexit 97\n'); chmodSync(path.join(bin, 'claude'), 0o755);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'device-menu-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
  const env = testElectronEnv({ home, claudeConfig: home, bin });
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
  console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
  if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  for (const storage of report.storage) {
    if (path.dirname(storage.path) !== path.join(scene, 'user-data/Partitions') || !path.basename(storage.path).startsWith('storage-')) throw Error('Unexpected storage removal path');
    rmSync(storage.path, { recursive: true, force: true }); storage.removed = !existsSync(storage.path);
  }
  writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
  if (result.status !== 0 || report.error) throw Error(report.error || `device menu runner exited ${result.status}`);
  return report;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderDeviceMenu(...process.argv.slice(2, 5));
  console.log(JSON.stringify({ samples: report.samples.length, paths: report.paths, errors: report.console.filter(n => n.level === 'error') }));
}
