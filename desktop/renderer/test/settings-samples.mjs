import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { testElectron } from './test-electron.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
const [repo, output, ...requested] = process.argv.slice(2);
const cases = requested.length ? requested : ['sidebar', 'workspace', 'empty', 'archive', 'global', 'global-archives', 'behavior', 'mixed', 'nonlocal', 'mobile-main', 'mobile-side', 'update-source', 'update-latest', 'update-ready'];
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '')) throw Error('Expected absolute repo and output');
const scene = mkdtempSync(path.join(tmpdir(), 'settings-samples-'));
mkdirSync(output, { recursive: true });
try {
  for (const platform of ['desktop', 'mobile']) {
    const renderer = path.join(repo, 'desktop/renderer'), dir = path.join(scene, platform); mkdirSync(dir);
    await build({ entryPoints: { app: path.join(renderer, platform === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx') }, bundle: true, format: 'esm', outdir: dir, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'settings-external-io', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/(?:deviceClient|deviceSource|webDeviceSource|sse|useHomeGroup)\.js$/ }, args => ({ path: args.path.endsWith('/useHomeGroup.js') ? 'home' : 'io', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: id === 'home' ? 'export {useHomeGroup as default} from "./settings-sample-data.mjs";' : 'export * from "./settings-sample-data.mjs";', loader: 'js', resolveDir: here }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'bootstrap.js'), 'window.settingsInitialStorage = localStorage.length; await import("./app.js");');
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./bootstrap.js"></script></html>');
  }
  for (const name of cases) {
    const run = mkdtempSync(path.join(scene, 'run-')), driver = path.join(run, 'driver.cjs');
    writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'settings-sample-driver.cjs'))})(${JSON.stringify({ scene, output, run, name })});`);
    const result = spawnSync('/usr/bin/env', ['-i', `HOME=${run}`, `TMPDIR=${tmpdir()}`, 'PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', 'LANG=en_US.UTF-8', `SAMPLE_ARCHIVES_ALL=${process.env.SAMPLE_ARCHIVES_ALL || ''}`, testElectron(), driver], { encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    console.log(result.stdout); if (result.stderr) console.error(result.stderr);
    const report = JSON.parse(readFileSync(path.join(output, `${name}.json`), 'utf8'));
    rmSync(run, { recursive: true });
    if (result.error || result.status !== 0 || report.error) throw Error(report.error || result.error?.message || `scene ${name} exited ${result.status}`);
  }
  console.log(`SETTINGS_SAMPLES_OK ${cases.length} fresh-storage scenes; real App/MobileApp/useCrew, synthetic external I/O`);
} finally { rmSync(scene, { recursive: true }); }
