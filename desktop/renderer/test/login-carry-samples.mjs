import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const output = process.argv[2], here = path.dirname(fileURLToPath(import.meta.url)), renderer = path.dirname(here);
if (!path.isAbsolute(output || '') || existsSync(output) && readdirSync(output).length) throw Error('Pass a new, absolute output directory');
mkdirSync(output, { recursive: true });
const base = { source: 'claude', target: 'openai', account: '', mode: 'handoff', phase: '', choice: true };
const scenes = [
  { ...base, name: 'family' },
  { ...base, name: 'account', target: 'claude', account: 'secondary' },
  { ...base, name: 'selected', mode: 'transcribe' },
  { ...base, name: 'same', target: 'claude', account: 'primary', choice: false },
  { ...base, name: 'otherIn', target: 'kiro', choice: false },
  { ...base, name: 'otherOut', source: 'acp', target: 'claude', account: 'secondary', choice: false },
  { ...base, name: 'waitNew', phase: 'wait' },
  { ...base, name: 'waitText', mode: 'transcribe', phase: 'wait' },
  { ...base, name: 'authorizedWaitNew', target: 'claude', account: 'new', phase: 'wait', afterAuthorization: true },
  { ...base, name: 'authorizedWaitText', target: 'claude', account: 'new', mode: 'transcribe', phase: 'wait', afterAuthorization: true },
  { ...base, name: 'awaitingAuthorization', target: 'claude', account: 'new', phase: 'authorization' },
  { ...base, name: 'manualAuthorizedWaitText', target: 'claude', account: 'new', mode: 'transcribe', phase: 'wait', afterAuthorization: true, linkFailure: true },
  { ...base, name: 'changedAccount', source: 'pi', target: 'claude', account: 'secondary', mode: 'transcribe', changeAccount: 'primary' },
  { ...base, name: 'unreadable', mode: 'transcribe', phase: 'transcribe_unreadable' },
  { ...base, name: 'unknownSize', mode: 'transcribe', phase: 'transcribe_size_unknown' },
  { ...base, name: 'unsupported', mode: 'transcribe', phase: 'transcribe_unsupported' },
  { ...base, name: 'long', target: 'claude', account: 'secondary', mode: 'transcribe', long: true },
];
const selected = process.argv.slice(3);
if (selected.some(name => !scenes.some(scene => scene.name === name))) throw Error('Unknown sample scene');
const buildDir = mkdtempSync(path.join(tmpdir(), 'login-carry-bundle-'));
const assets = { name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } };
const reports = [];
try {
  await build({ entryPoints: [path.join(here, 'login-carry-entry.jsx')], bundle: true, format: 'esm', outfile: path.join(buildDir, 'app.js'), logLevel: 'silent', plugins: [assets] });
  await build({ entryPoints: [path.join(renderer, 'src/style.css')], bundle: true, outfile: path.join(buildDir, 'desktop.css'), logLevel: 'silent', plugins: [assets] });
  cpSync(path.join(renderer, 'public/assets'), path.join(buildDir, 'assets'), { recursive: true });
  writeFileSync(path.join(buildDir, 'boot.js'), 'window.storageBefore=localStorage.length;import("./app.js");');
  writeFileSync(path.join(buildDir, 'app.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><link rel="stylesheet" href="./desktop.css"><div id="root"></div><script type="module" src="./boot.js"></script></html>');
  for (const scene of scenes.filter(scene => !selected.length || selected.includes(scene.name))) for (const width of [1100, 620]) {
    const runtime = mkdtempSync(path.join(tmpdir(), 'login-carry-runtime-')), home = path.join(runtime, 'home');
    mkdirSync(home);
    writeFileSync(path.join(runtime, 'driver.cjs'), `require(${JSON.stringify(path.join(here, 'login-carry-driver.cjs'))})(${JSON.stringify({ runtime, buildDir, output, scene, width })})`);
    const result = spawnSync(testElectron(), [path.join(runtime, 'driver.cjs')], { env: testElectronEnv({ home, claudeConfig: home, tmp: runtime, searchPath: process.env.PATH }), encoding: 'utf8', timeout: 45000, maxBuffer: 1024 * 1024 });
    process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
    const reportFile = path.join(output, `${scene.name}-${width}.json`);
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : { error: 'No sample report', runtime };
    if (result.error || result.status !== 0 || report.error) throw result.error || Error(report.error || `${scene.name} exited ${result.status}; runtime retained: ${runtime}`);
    rmSync(runtime, { recursive: true }); report.storageRemoved = !existsSync(runtime); reports.push(report);
    writeFileSync(reportFile, JSON.stringify(report, null, 2));
    console.log(`LOGIN_CARRY_SAMPLE scene=${scene.name} content=${width}x${report.geometry.height} emptyStorage=${report.storageBefore === 0} removed=${report.storageRemoved}`);
  }
  writeFileSync(path.join(output, 'summary.json'), JSON.stringify(reports, null, 2));
  console.log(`LOGIN_CARRY_SAMPLES scenes=${reports.length} emptyStorage=${reports.every(report => report.storageBefore === 0)} removed=${reports.every(report => report.storageRemoved)}`);
} finally {
  rmSync(buildDir, { recursive: true });
}
