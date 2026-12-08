import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const output = process.argv[2], here = path.dirname(fileURLToPath(import.meta.url)), renderer = path.dirname(here);
if (!path.isAbsolute(output || '') || existsSync(output) && readdirSync(output).length) throw Error('Pass a new absolute output directory');
mkdirSync(output, { recursive: true });
const bundle = mkdtempSync(path.join(tmpdir(), 'favorite-bundle-')), reports = [];
try {
  await build({ entryPoints: [path.join(here, 'brain-favorites-entry.jsx')], bundle: true, format: 'esm', outfile: path.join(bundle, 'app.js'), logLevel: 'silent', plugins: [{ name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(bundle, 'assets'), { recursive: true });
  writeFileSync(path.join(bundle, 'boot.js'), 'window.storageBefore=localStorage.length;import("./app.js");');
  writeFileSync(path.join(bundle, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data:;connect-src 'none';font-src 'self'"><link rel="stylesheet" href="./app.css"><style>body{margin:0}.favorite-sample{height:100vh;display:flex;flex-direction:column;padding:var(--space-6);box-sizing:border-box}.favorite-sample-composer{margin-top:auto;display:grid;justify-items:end;gap:var(--space-3)}textarea{box-sizing:border-box;resize:none;width:100%;font:var(--font-input)/var(--line-input) var(--ui)}</style><div id="root"></div><script type="module" src="./boot.js"></script></html>`);
  for (const scene of ['empty', 'filled', 'candidates', 'claude', 'carry', 'busy', 'full', 'long', 'loading', 'magpie']) for (const width of [1100, 620]) {
    const runtime = mkdtempSync(path.join(tmpdir(), 'favorite-runtime-')), home = path.join(runtime, 'home'); mkdirSync(home);
    writeFileSync(path.join(runtime, 'driver.cjs'), `require(${JSON.stringify(path.join(here, 'brain-favorites-driver.cjs'))})(${JSON.stringify({ runtime, buildDir: bundle, output, scene, width })})`);
    const result = spawnSync(testElectron(), [path.join(runtime, 'driver.cjs')], { env: testElectronEnv({ home, claudeConfig: home, tmp: runtime, searchPath: process.env.PATH }), encoding: 'utf8', timeout: 35000 });
    process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
    const report = JSON.parse(readFileSync(path.join(output, `${scene}-${width}.json`), 'utf8'));
    if (result.error || result.status !== 0 || report.error) throw result.error || Error(report.error || 'Sample failed; runtime retained: ' + runtime);
    rmSync(runtime, { recursive: true }); report.storageRemoved = !existsSync(runtime); reports.push(report);
    writeFileSync(path.join(output, `${scene}-${width}.json`), JSON.stringify(report, null, 2));
    console.log(`FAVORITE_SAMPLE scene=${scene} content=${width}x800 emptyStorage=${report.storageBefore === 0} removed=${report.storageRemoved}`);
  }
  writeFileSync(path.join(output, 'summary.json'), JSON.stringify(reports, null, 2));
  console.log(`FAVORITE_SAMPLES count=${reports.length} emptyStorage=${reports.every(row => row.storageBefore === 0)} removed=${reports.every(row => row.storageRemoved)}`);
} finally { rmSync(bundle, { recursive: true }); }
