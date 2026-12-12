import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { localSourceModule } from './device-fixture.mjs';
import { approvalSampleData, approvalScenes } from './approval-sample-data.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');

export async function renderThemeSamples(repo, output, label) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Usage: approval-samples.mjs ABS_REPO ABS_OUTPUT before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou350-samples-'));
  mkdirSync(output, { recursive: true });
  const fixture = `import {useState} from 'react';localStorage.clear();Date.now=()=>Date.parse('2026-10-26T16:00:11Z');const data=(${approvalSampleData.toString()})(new URLSearchParams(location.search).get('scene'));const callbacks={};for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','saveSettings'])callbacks[name]=()=>{};callbacks.listCommands=async()=>[];callbacks.answerApproval=callbacks.answerMeeting=async()=>{throw Error('示例：连接中断，回答没有送达，请重试。')};export default()=>{const[ready,setReady]=useState(true);window.disconnectMeeting=()=>setReady(false);return{...data,...callbacks,meetingRequestsReady:ready}};`;
  for (const platform of ['desktop', 'mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    await build({ entryPoints: [path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx')], bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'approval-fixtures', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      if (platform === 'desktop') builder.onResolve({ filter: /^\.\/deviceSource\.js$/ }, () => ({ path: 'source', namespace: 'fixture' }));
      else {
        builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
      }
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
        crew: fixture, home: 'export default()=>({enabled:false});', source: localSourceModule,
        web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;',
        client: 'export const createDeviceClient=()=>({deviceId:"home",subscribe:()=>()=>{},api:async()=>({meetings:[]}),revision:()=>1,key:(...v)=>v.join(":"),dispose(){},device:()=>({id:"home",name:"样张设备",capabilities:[]})});',
      }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
  }
  const driver = path.join(scene, 'driver.cjs'), outerHome = path.join(scene, 'outer-home');
  mkdirSync(outerHome);
  writeFileSync(driver, `require(${JSON.stringify(fileURLToPath(new URL('./approval-sample-driver.cjs', import.meta.url)))})(${JSON.stringify({ scene, output, label, scenes: approvalScenes })})`);
  const env = testElectronEnv({ home: outerHome });
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  const command = testElectron() + ' ' + JSON.stringify(env);
  console.log(command); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
  if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  if (result.status !== 0 || report.error) throw Error(`sample runner failed: ${report.error || result.status}`);
  return { ...report, command, scene };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderThemeSamples(...process.argv.slice(2));
  console.log(JSON.stringify({ complete: true, scene: report.scene, paths: report.paths, samples: report.samples.length, errors: report.errors }));
}
