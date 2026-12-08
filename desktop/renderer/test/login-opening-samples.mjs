import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { controlBridgeModule } from './control-sample-data.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
export async function renderLoginOpening(repo, output, label, screenshots) {
  if (!path.isAbsolute(repo) || !path.isAbsolute(output) || !['before', 'after'].includes(label)) throw Error('Expected absolute repo/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou377-samples-'));
  mkdirSync(output, { recursive: true });
  const crew = `import{controlSampleData}from ${JSON.stringify(path.join(here, 'control-sample-data.mjs'))};window.openingInitialStorage=localStorage.length;const data=controlSampleData('plain');for(const name of ['refreshOrders','send','abort','loadSessions','refreshCrew','saveSettings','answerApproval','answerMeeting'])data[name]=async()=>{};data.listCommands=async()=>[];export default()=>data;`;
  await build({ entryPoints: { app: path.join(renderer, 'src/main.jsx'), probe: path.join(here, 'login-opening-entry.jsx') }, bundle: true, splitting: true, format: 'esm', alias: { react: path.dirname(require.resolve('react/package.json', { paths: [renderer] })), 'react-dom': path.dirname(require.resolve('react-dom/package.json', { paths: [renderer] })) }, outdir: scene, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'login-opening-boundaries', setup(builder) {
    builder.onResolve({ filter: /^@source\// }, args => ({ path: path.join(renderer, 'src', args.path.slice(8)) }));
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
    builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, home: 'export default()=>({enabled:false});', devices: controlBridgeModule }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
  } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
  writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css">' + (existsSync(path.join(scene, 'probe.css')) ? '<link rel="stylesheet" href="./probe.css">' : '') + '<div id="root"></div><script type="module" src="./app.js"></script><script type="module" src="./probe.js"></script></html>');
  const home = path.join(scene, 'home'); mkdirSync(home);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'login-opening-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
  const env = testElectronEnv({ home, claudeConfig: home, searchPath: process.env.PATH });
  console.log(testElectron() + ' ' + JSON.stringify(env));
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
  console.log(result.stdout); if (result.stderr) console.error(result.stderr); if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  for (const storage of report.storage) {
    if (path.dirname(storage.path) !== path.join(scene, 'user-data/Partitions') || !path.basename(storage.path).startsWith('storage-')) throw Error('Unexpected storage path');
    rmSync(storage.path, { recursive: true, force: true }); storage.removed = !existsSync(storage.path);
  }
  writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
  if (result.status !== 0 || report.error) throw Error(report.error || `sample runner exited ${result.status}`);
  return report;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await renderLoginOpening(...process.argv.slice(2, 5), true);
