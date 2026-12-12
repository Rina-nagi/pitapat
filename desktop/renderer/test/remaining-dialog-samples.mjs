import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { controlBridgeModule } from './control-sample-data.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderRemainingDialogs(repo, output, label, screenshots, checks) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repository/output and before|after');
  if (!['all', 'parents'].includes(checks)) throw Error('Expected all|parents checks');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou367-dialogs-'));
  mkdirSync(output, { recursive: true });
  const devices = controlBridgeModule.replace('api:async route=>{', "api:async route=>{if(route==='/api/agents/sample/sessions')return {sessions:[],currentLocalSessionId:null};");
  const crew = `import{controlSampleData}from ${JSON.stringify(path.join(here, 'control-sample-data.mjs'))};localStorage.clear();Date.now=()=>Date.parse('2026-10-26T16:00:11Z');const data=controlSampleData('meeting');for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','loadSessions','refreshCrew','saveSettings','answerApproval','answerMeeting'])data[name]=async()=>{};data.listCommands=async()=>[];export default()=>data;`;
  for (const platform of ['desktop', 'mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    await build({ entryPoints: { app: path.join(renderer, platform === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx'), probe: path.join(here, 'remaining-dialog-entry.jsx') }, bundle: true, splitting: true, format: 'esm', outdir: dir, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'remaining-dialog-components', setup(builder) {
      builder.onResolve({ filter: /^@source\// }, args => ({ path: path.join(renderer, 'src', args.path.slice(8)) }));
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      builder.onLoad({ filter: /[\\/]ResidentServices\.jsx$/ }, ({ path: file }) => ({ contents: readFileSync(file, 'utf8') + '\nexport { RestartServiceDialog };', loader: 'jsx', resolveDir: path.dirname(file) }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, home: 'export default()=>({enabled:false});', devices, web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;' }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script><script type="module" src="./probe.js"></script></html>');
  }
  const home = path.join(scene, 'outer-home'); mkdirSync(home);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'remaining-dialog-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots, checks })})`);
  const env = testElectronEnv({ home });
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
  console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
  console.log('Scene retained: ' + scene);
  if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-measured.json`), 'utf8'));
  if (result.status !== 0 || report.error) throw Error(report.error || `remaining-dialog runner exited ${result.status}`);
  return { ...report, scene };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [repo, output, label, checks] = process.argv.slice(2);
  const report = await renderRemainingDialogs(repo, output, label, true, checks);
  console.log(JSON.stringify({ scene: report.scene, label, scenes: report.scenes.length, parents: report.parents.length, retries: report.retries.length, safeArea: report.safeArea }));
}
