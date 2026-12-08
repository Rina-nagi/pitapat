import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const output = process.argv[2], here = path.dirname(fileURLToPath(import.meta.url)), renderer = path.dirname(here);
if (!path.isAbsolute(output || '') || existsSync(output)) throw Error('Pass a new absolute output directory');
mkdirSync(output, { recursive: true });
const scenes = [
  { name: 'image', model: 'image', width: 1280, height: 800 },
  { name: 'text', model: 'text', width: 1280, height: 800 },
  { name: 'narrow-long', model: 'image', width: 960, height: 600 },
];
const buildDir = mkdtempSync(path.join(tmpdir(), 'custom-provider-bundle-'));
const assets = { name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } };
const reports = [];
try {
  await build({ entryPoints: [path.join(here, 'custom-provider-sample-entry.jsx')], bundle: true, format: 'esm', outfile: path.join(buildDir, 'app.js'), logLevel: 'silent', plugins: [assets] });
  await build({ entryPoints: [path.join(renderer, 'src/style.css')], bundle: true, outfile: path.join(buildDir, 'desktop.css'), logLevel: 'silent', plugins: [assets] });
  cpSync(path.join(renderer, 'public/assets'), path.join(buildDir, 'assets'), { recursive: true });
  writeFileSync(path.join(buildDir, 'boot.js'), 'window.storageBefore={local:localStorage.length,session:sessionStorage.length};await import("./app.js");');
  writeFileSync(path.join(buildDir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><link rel="stylesheet" href="./desktop.css"><div id="root"></div><script type="module" src="./boot.js"></script></html>');
  for (const scene of scenes) {
    const runtime = mkdtempSync(path.join(tmpdir(), 'custom-provider-runtime-')), home = path.join(runtime, 'home');
    mkdirSync(home);
    writeFileSync(path.join(runtime, 'driver.cjs'), `require(${JSON.stringify(path.join(here, 'custom-provider-sample-driver.cjs'))})(${JSON.stringify({ runtime, buildDir, output, scene })})`);
    const result = spawnSync(testElectron(), [path.join(runtime, 'driver.cjs')], { env: testElectronEnv({ home, claudeConfig: home, tmp: runtime, searchPath: process.env.PATH }), encoding: 'utf8', timeout: 90000, maxBuffer: 1024 * 1024 });
    process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
    const reportFile = path.join(output, `${scene.name}.json`);
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : { error: 'No sample report', runtime };
    if (result.error || result.status !== 0 || report.error) throw result.error || Error(report.error || `${scene.name} exited ${result.status}; runtime retained: ${runtime}`);
    rmSync(runtime, { recursive: true }); report.storageRemoved = !existsSync(runtime); reports.push(report);
    writeFileSync(reportFile, JSON.stringify(report, null, 2));
    console.log(`CUSTOM_PROVIDER_SAMPLE scene=${scene.name} content=${scene.width}x${scene.height} emptyStorage=true models=${report.models.length} removed=${report.storageRemoved}`);
  }
  writeFileSync(path.join(output, 'summary.json'), JSON.stringify(reports, null, 2));
  console.log(`CUSTOM_PROVIDER_SAMPLES scenes=${reports.length} removed=${reports.every(report => report.storageRemoved)}`);
} finally {
  rmSync(buildDir, { recursive: true });
}
