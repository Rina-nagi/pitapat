import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { controlBridgeModule } from './control-sample-data.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild'), here = path.dirname(fileURLToPath(import.meta.url));
export async function renderLoginImport(repo, output, label, screenshots) {
  if (!path.isAbsolute(repo) || !path.isAbsolute(output) || !['before', 'after'].includes(label)) throw Error('Expected absolute repo/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou380-samples-'));
  mkdirSync(output, { recursive: true });
  const devices = controlBridgeModule.replace('startLogin(){},', 'startLogin(){},importConversation:async()=>({ok:true}),').replace('api:async route=>{', `api:async route=>{if(route==='/api/agents/sample/sessions')return {currentLocalSessionId:'sample-history',current:'sample-history',currentTitle:'合成的会话记录',total:1,nextCursor:null,sessions:[{localSessionId:'sample-history',sessionId:'sample-history',runner:new URLSearchParams(location.search).get('mou380Scene')==='history-enabled'?'pi':'claude',title:'合成的会话记录',orders:[],lastActiveAt:'2026-10-26T16:00:00Z'}]};`);
  const crew = `import{controlSampleData}from ${JSON.stringify(path.join(here, 'control-sample-data.mjs'))};window.loginImportInitialStorage=localStorage.length;const data=controlSampleData('plain');data.sessions.sample={currentLocalSessionId:'sample-history',sessions:[{localSessionId:'sample-history',sessionId:'sample-history',runner:new URLSearchParams(location.search).get('mou380Scene')==='history-enabled'?data.agents.sample.runner:'claude',title:'合成的会话记录',lastActiveAt:'2026-10-26T16:00:00Z'}]};for(const name of ['refreshOrders','send','abort','loadSessions','refreshCrew','saveSettings','answerApproval','answerMeeting'])data[name]=async()=>{};data.listCommands=async()=>[];export default()=>data;`;
  await build({ entryPoints: { app: path.join(renderer, 'src/main.jsx'), probe: path.join(here, 'login-import-entry.jsx') }, bundle: true, splitting: true, format: 'esm', outdir: scene, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'login-import-boundaries', setup(b) {
    b.onResolve({ filter: /^@source\// }, args => ({ path: path.join(renderer, 'src', args.path.slice(8)) }));
    b.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
    b.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    b.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    b.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
    b.onLoad({ filter: /[\\/]ResidentServices\.jsx$/ }, ({ path: file }) => ({ contents: readFileSync(file, 'utf8') + '\nexport { RestartServiceDialog };', loader: 'jsx', resolveDir: path.dirname(file) }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, home: 'export default()=>({enabled:false});', devices }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
  } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
  writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><link rel="stylesheet" href="./probe.css"><div id="root"></div><script type="module" src="./app.js"></script><script type="module" src="./probe.js"></script></html>');
  const home = path.join(scene, 'home'); mkdirSync(home);
  writeFileSync(path.join(scene, 'driver.cjs'), `require(${JSON.stringify(path.join(here, 'login-import-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
  const env = testElectronEnv({ home, claudeConfig: home, searchPath: process.env.PATH, extra: { TZ: 'Asia/Shanghai' } });
  console.log(testElectron() + ' ' + JSON.stringify(env));
  const result = spawnSync(testElectron(), [path.join(scene, 'driver.cjs')], { env, encoding: 'utf8', timeout: 600000, maxBuffer: 4 * 1024 * 1024 });
  console.log(result.stdout); if (result.stderr) console.error(result.stderr); if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  for (const row of report.storage) { if (path.dirname(row.path) !== path.join(scene, 'user-data/Partitions') || !path.basename(row.path).startsWith('storage-')) throw Error('Unexpected storage path'); rmSync(row.path, { recursive: true, force: true }); row.removed = !existsSync(row.path); }
  writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
  if (result.status !== 0 || report.error) throw Error(report.error || `sample runner exited ${result.status}`);
  return report;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await renderLoginImport(...process.argv.slice(2, 5), true);
