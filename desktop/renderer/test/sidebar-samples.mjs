import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { sidebarDevicesModule } from './sidebar-sample-data.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function buildSidebarScene(repo, scene) {
  const renderer = path.join(repo, 'desktop/renderer');
  const crew = `import{useSyncExternalStore}from'react';import{applyAgentEvent}from ${JSON.stringify(path.join(renderer, 'src/messages.js'))};import{sidebarSampleData}from ${JSON.stringify(path.join(here, 'sidebar-sample-data.mjs'))};window.sidebarInitialStorage={local:localStorage.length,session:sessionStorage.length};localStorage.clear();window.sidebarRefreshes=0;Date.now=()=>Date.parse('2026-10-26T16:00:11Z');const data={local:sidebarSampleData(),remote:sidebarSampleData(true),home:sidebarSampleData()};for(const item of Object.values(data)){for(const name of ['saveProfileAvatar','saveProfileName','saveSidebarAvatar','saveSidebarName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','loadSessions','refreshCrew','answerApproval','answerMeeting','resumeSideWindow'])item[name]=async()=>{};item.refreshOrders=async()=>{window.sidebarRefreshes++};item.listCommands=async()=>[];item.resumeSideWindow=async()=>{throw Object.assign(Error('这个工作区的副窗满了（3）'),{code:'side_limit'})};}let version=0;const listeners=new Set(),subscribe=fn=>{listeners.add(fn);return()=>listeners.delete(fn)},snapshot=()=>version;window.sidebarFixture={edit(change,device='local'){change(data[device]);version++;listeners.forEach(fn=>fn());},wash(phase,auto=false,device='local'){data[device].rooms.sample=applyAgentEvent(data[device].rooms.sample,{type:'wash',phase,auto,text:{start:auto?'自动洗脸中…':'正在整理这段记忆…',fallback:'整理未完成，保留原来的记录。',unknown:'整理状态暂时未知。'}[phase]});version++;listeners.forEach(fn=>fn());}};export default function useCrew(client,selected){useSyncExternalStore(subscribe,snapshot);return {...data[client.deviceId],approvalStream:selected}}`;
  const home = `export default client=>({enabled:client.deviceId==='local',connected:true,name:'样张家群',unread:3,members:[],messages:[],outbox:[],draft:'',setDraft(){},send(){},retry(){}});`;
  for (const platform of ['desktop', 'mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    const main = path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx');
    const entry = path.join(dir, 'probe-entry.jsx'); writeFileSync(entry, `import ${JSON.stringify(path.join(here, 'sidebar-sample-entry.jsx'))};import ${JSON.stringify(path.join(here, 'login-opening-entry.jsx'))};`);
    await build({ entryPoints: { app: main, probe: entry }, bundle: true, splitting: true, format: 'esm', outdir: dir, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'sidebar-samples', setup(builder) {
      builder.onResolve({ filter: /^@source\// }, args => ({ path: path.join(renderer, 'src', args.path.slice(8)) }));
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /^\.\.\/src\// }, args => args.importer === path.join(here, 'sidebar-sample-entry.jsx') ? { path: path.join(renderer, args.path.slice(3)) } : null);
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, home, devices: sidebarDevicesModule,
        web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;',
      }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data: blob:;connect-src 'none';font-src 'self'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script><script type="module" src="./probe.js"></script></html>`);
  }
}

export async function renderSidebarSamples(repo, output, label, screenshots = true) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repository/output and before|after');
  const scene = mkdtempSync(path.join(tmpdir(), 'mou364-samples-'));
  mkdirSync(output, { recursive: true });
  await buildSidebarScene(repo, scene);
  const outerHome = path.join(scene, 'outer-home'); mkdirSync(outerHome);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'sidebar-sample-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
  const env = testElectronEnv({ home: outerHome });
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 150000, maxBuffer: 4 * 1024 * 1024 });
  console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
  if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  if (result.status !== 0 || report.error) throw Error(report.error || `sidebar runner exited ${result.status}`);
  return { ...report, scene };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await renderSidebarSamples(...process.argv.slice(2))));
