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

export async function renderSideIdentitySamples(repo, output, label, screenshots) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repository/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'side-identity-samples-'));
  mkdirSync(output, { recursive: true });
  const state = `import{useSyncExternalStore}from'react';import{sideIdentitySampleData,sideIdentityHomeData,identityNames}from ${JSON.stringify(path.join(here, 'side-identity-sample-data.mjs'))};
localStorage.clear();Date.now=()=>Date.parse('2026-10-26T16:00:11Z');
const data={local:sideIdentitySampleData(false),remote:sideIdentitySampleData(true),home:sideIdentitySampleData(false)},home=sideIdentityHomeData(),calls=[];
for(const item of Object.values(data)){for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','refreshOrders','setNotice','send','abort','loadSessions','refreshCrew','answerApproval','answerMeeting','resumeSideWindow'])item[name]=async()=>{};item.listCommands=async()=>[];item.saveName=async(id,name)=>{calls.push({id,name})};}
let version=0;const listeners=new Set(),subscribe=fn=>{listeners.add(fn);return()=>listeners.delete(fn)},snapshot=()=>version;
window.sideIdentityFixture={names:identityNames,calls,long(){for(const item of Object.values(data))for(const side of item.sideWindows)side.mouseName=identityNames.longMouse;version++;listeners.forEach(fn=>fn());}};
export default function useCrew(client,selected){useSyncExternalStore(subscribe,snapshot);return {...data[client.deviceId],approvalStream:selected}}
export function useHomeGroup(){useSyncExternalStore(subscribe,snapshot);return home}`;
  for (const platform of ['desktop', 'mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    const main = path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx');
    await build({ entryPoints: { app: main }, bundle: true, format: 'esm', outdir: dir, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'side-identity-samples', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/useCrew\.js$|^side-identity-fixture$/ }, () => ({ path: 'state', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
        state, home: 'export {useHomeGroup as default} from "side-identity-fixture";', devices: sidebarDevicesModule,
        web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;',
      }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data: blob:;connect-src 'none';font-src 'self'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>`);
  }
  const outerHome = path.join(scene, 'outer-home'); mkdirSync(outerHome);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'side-identity-sample-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
  const env = testElectronEnv({ home: outerHome });
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 150000, maxBuffer: 4 * 1024 * 1024 });
  console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
  if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  if (result.status !== 0 || report.error) throw Error(report.error || `side identity runner exited ${result.status}`);
  return { ...report, scene };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await renderSideIdentitySamples(...process.argv.slice(2, 5), true)));
