import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
const renderer = path.join(here, '..');

test('Windows device-page terminal uses the real main process and interface', { skip: process.platform !== 'win32', timeout: 160000 }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'terminal-ui-'));
  const home = path.join(root, 'home'), userData = path.join(root, 'userData'), bin = path.join(root, 'bin');
  for (const dir of [home, userData, bin]) mkdirSync(dir);
  writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nexit /b 97\r\n');
  const marker = 'W' + randomBytes(10).toString('hex');
  const pingDir = path.join(root, marker); mkdirSync(pingDir);
  const ping = path.join(pingDir, 'ping.exe');
  copyFileSync(path.join(process.env.SystemRoot, 'System32', 'ping.exe'), ping);
  const fixture = `import {deviceSurfaceData,deviceSurfaceClient} from ${JSON.stringify(path.join(here, 'device-surface-data.mjs'))};
window.terminalFixture={stores:[],shows:[]};
const invoke=method=>async(...args)=>{const reply=await window.mousecrew[method](...args);if(!reply.ok)throw Object.assign(Error(reply.error.message),reply.error);if(method==='openTerminal')terminalFixture.id=reply.value.id;if(method==='resizeTerminal')terminalFixture.resize=args;return reply.value;};
export const bridge={onOpenVoiceSettings:()=>()=>{},styleNonce:window.mousecrew.styleNonce,openTerminal:invoke('openTerminal'),writeTerminal:invoke('writeTerminal'),resizeTerminal:invoke('resizeTerminal'),closeTerminal:invoke('closeTerminal'),onTerminalEvent:listener=>window.mousecrew.onTerminalEvent(listener)};
export const devices=[{id:'local',kind:'local',name:'这台电脑',state:'ready',enabled:true,capabilities:[]},{id:'remote',kind:'ssh',name:'样张远端',sshTarget:'synthetic-host',state:'ready',enabled:true,capabilities:[]}];
export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>bridge};
const crews=new Map();export default function useCrew(client){if(!crews.has(client.deviceId)){const data=deviceSurfaceData('device-connected');data.workspaces=[{id:'desk',displayName:'工位',windows:['primary']}];data.sideWindows=[];crews.set(client.deviceId,data)}return crews.get(client.deviceId)}
export const createDeviceClient=(_source,id)=>deviceSurfaceClient('device-connected',id,devices.find(d=>d.id===id),bridge);`;
  const dir = path.join(root, 'desktop'); mkdirSync(dir);
  await build({ entryPoints: [path.join(renderer, 'src/main.jsx')], bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'terminal-ui-boundaries', setup(builder) {
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
    builder.onResolve({ filter: /\/useCrew\.js$|^terminal-ui-fixture$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onResolve({ filter: /^\.\/terminalView\.js$/ }, () => ({ path: 'terminal', namespace: 'fixture' }));
    builder.onResolve({ filter: /^\.\/terminalState\.js$/ }, () => ({ path: 'state', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew: fixture, devices: 'export{deviceSource,createDeviceClient}from"terminal-ui-fixture";', home: 'export default()=>({enabled:false});', terminal: `import{createTerminalView as create}from ${JSON.stringify(path.join(renderer, 'src/terminalView.js'))};export function createTerminalView(...args){const result=create(...args);terminalFixture.terminal=result.terminal;return result;}`, state: `export * from ${JSON.stringify(path.join(renderer, 'src/terminalState.js'))};import{createTerminalStore as create}from ${JSON.stringify(path.join(renderer, 'src/terminalState.js'))};export function createTerminalStore(...args){const result=create(...args);terminalFixture.stores.push(result);const show=result.show;result.show=(...args)=>{terminalFixture.shows.push({store:terminalFixture.stores.indexOf(result),name:args[2]});return show(...args)};return result;}` }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
  } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
  const page = path.join(dir, 'index.html');
  writeFileSync(page, '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
  const env = testElectronEnv({ home, claudeConfig: path.join(root, 'claude'), bin, tmp: root });
  const driver = path.join(here, 'windows-terminal-ui-driver.cjs');
  let finished = false;
  t.after(() => { if (finished) rmSync(root, { recursive: true, force: true }); });
  const child = spawn(testElectron(), [driver, JSON.stringify({ home, userData, page, marker, ping })], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  let timer;
  const code = await Promise.race([new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }),
    new Promise(resolve => { timer = setTimeout(() => resolve(null), 140000); })]);
  clearTimeout(timer);
  console.log('UI_STDOUT ' + stdout); console.log('UI_STDERR ' + stderr);
  if (code === null) { child.kill(); assert.fail('UI driver timed out'); }
  assert.equal(code, 0, stderr);
  const line = stdout.split(/\r?\n/).find(text => text.startsWith('REPORT '));
  assert.ok(line, 'UI driver did not report');
  const report = JSON.parse(line.slice(7));
  assert.deepEqual(report.errors, []);
  assert.equal(report.home, home); assert.equal(report.userData, userData);
  assert.equal(report.profileLoaded, true);
  assert.equal(report.typed, true); assert.equal(report.chinese, true); assert.equal(report.resized, true);
  assert.deepEqual(report.remaining, []); assert.equal(report.quitting, true);
  const script = `$ErrorActionPreference='Stop'; $ids=@((Get-CimInstance Win32_Process) | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${marker}') } | ForEach-Object { [int]$_.ProcessId }); ConvertTo-Json -InputObject $ids -Compress`;
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout: listing } = await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 12000 });
  const remaining = JSON.parse(listing.trim() || '[]');
  assert.deepEqual(remaining, [], 'marked process survived App exit');
  finished = true;
});
