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

export async function renderControlSamples(repo, output, label, screenshots = true) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repository/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou356-samples-'));
  mkdirSync(output, { recursive: true });
  const crew = `import{controlSampleData}from ${JSON.stringify(path.join(here, 'control-sample-data.mjs'))};localStorage.clear();Date.now=()=>Date.parse('2026-10-26T16:00:11Z');const data=controlSampleData(new URLSearchParams(location.search).get('scene')||'');for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','loadSessions','refreshCrew'])data[name]=()=>{};data.listCommands=async()=>[];data.saveSettings=async()=>{throw Error('样张：保存失败，草稿仍保留，请重试。')};data.answerApproval=data.answerMeeting=async()=>{throw Error('样张：回答未送达，请重试。')};export default()=>data;`;
  for (const platform of ['desktop', 'mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    const main = path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx');
    const probe = path.join(dir, 'probe-entry.jsx');
    writeFileSync(probe, `import ${JSON.stringify(path.join(here, 'control-sample-entry.jsx'))};`);
    const entries = { app: main, probe };
    if (label === 'after') entries.gallery = path.join(renderer, 'src/component-library-entry.jsx');
    await build({ entryPoints: entries, bundle: true, splitting: true, format: 'esm', outdir: dir, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'control-samples', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /^\.\.\/src\// }, args => args.importer === path.join(here, 'control-sample-entry.jsx') ? { path: path.join(renderer, args.path.slice(3)) } : null);
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/deviceSource\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: { crew, home: 'export default()=>({enabled:false});', devices: controlBridgeModule,
        web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;',
      }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    for (const name of Object.keys(entries)) {
      writeFileSync(path.join(dir, `${name}.html`), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data: blob:;connect-src 'none';font-src 'self'"><link rel="stylesheet" href="./${name === 'gallery' ? 'gallery' : 'app'}.css"><div id="root"${platform === 'mobile' && name !== 'app' ? ' class="mobile-shell"' : ''}></div><script type="module" src="./${name}.js"></script></html>`);
    }
  }
  const home = path.join(scene, 'outer-home'); mkdirSync(home);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'control-sample-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
  const env = testElectronEnv({ home });
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 150000, maxBuffer: 4 * 1024 * 1024 });
  console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
  if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  if (result.status !== 0 || report.error) throw Error(report.error || `sample runner exited ${result.status}`);
  return { ...report, scene };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await renderControlSamples(...process.argv.slice(2))));
