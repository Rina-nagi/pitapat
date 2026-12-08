import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), renderer = path.dirname(here), output = process.argv[2];
if (!path.isAbsolute(output || '')) throw Error('Pass an absolute output directory');
mkdirSync(output, { recursive: true });
const buildDir = mkdtempSync(path.join(tmpdir(), 'mou867-bundle-'));
const assets = { name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } };
await build({ entryPoints: [path.join(here, 'handoff-mode-entry.jsx')], bundle: true, format: 'esm', outfile: path.join(buildDir, 'app.js'), logLevel: 'silent', plugins: [assets] });
await build({ entryPoints: [path.join(renderer, 'src/style.css')], bundle: true, outfile: path.join(buildDir, 'desktop.css'), logLevel: 'silent', plugins: [assets] });
await build({ stdin: { contents: '@import "./src/theme.css";@import "./src/typography.css";@import "./mobile/mobile.css";@import "./mobile/mobile-controls.css";', loader: 'css', resolveDir: renderer }, bundle: true, outfile: path.join(buildDir, 'mobile.css'), logLevel: 'silent', plugins: [assets] });
cpSync(path.join(renderer, 'public/assets'), path.join(buildDir, 'assets'), { recursive: true });
writeFileSync(path.join(buildDir, 'boot.js'), 'window.storageBefore=localStorage.length;import("./app.js");');
const reports = [];
for (const scene of ['desktop-settings', 'new-window', 'onboarding', 'mobile-settings']) {
  const runtime = mkdtempSync(path.join(tmpdir(), `mou867-${scene}-`)), home = path.join(runtime, 'home');
  mkdirSync(home);
  writeFileSync(path.join(buildDir, 'app.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="./app.css">' + (scene === 'mobile-settings' ? '<link rel="stylesheet" href="./mobile.css">' : '<link rel="stylesheet" href="./desktop.css">') + '<div id="root"></div><script type="module" src="./boot.js"></script></html>');
  const driver = path.join(runtime, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'handoff-mode-driver.cjs'))})(${JSON.stringify({ runtime, buildDir, output, scene })})`);
  const result = spawnSync(testElectron(), [driver], { env: testElectronEnv({ home, tmp: runtime }), encoding: 'utf8', timeout: 45000, maxBuffer: 1024 * 1024 });
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
  if (result.error || result.status !== 0) throw result.error || Error(`${scene} exited ${result.status}; runtime retained: ${runtime}`);
  const report = JSON.parse(readFileSync(path.join(output, `${scene}.json`), 'utf8'));
  if (report.error) throw Error(report.error);
  rmSync(runtime, { recursive: true }); report.storageRemoved = !existsSync(runtime); reports.push(report);
}
writeFileSync(path.join(output, 'summary.json'), JSON.stringify(reports, null, 2));
console.log(`HANDOFF_SAMPLES scenes=${reports.length} errors=${reports.reduce((sum, report) => sum + report.console.length, 0)} emptyStorage=${reports.every(report => report.storageBefore === 0)} removed=${reports.every(report => report.storageRemoved)}`);
