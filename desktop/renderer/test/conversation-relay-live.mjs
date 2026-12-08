import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const [backend, output] = process.argv.slice(2), here = path.dirname(fileURLToPath(import.meta.url));
const renderer = path.join(here, '..', 'dist');
if (!path.isAbsolute(backend || '') || !existsSync(path.join(backend, 'src/server.js'))) throw Error('Pass the absolute backend candidate tree');
if (!path.isAbsolute(output || '') || existsSync(output) && readdirSync(output).length) throw Error('Pass a new absolute output directory');
if (!existsSync(path.join(renderer, 'index.html'))) throw Error('Build the candidate renderer first');
mkdirSync(output, { recursive: true });
const versions = { frontend: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), backend: execFileSync('git', ['-C', backend, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() };
for (const scene of ['full', 'on', 'off', 'failure', 'sidebar', 'sleep', 'on-narrow', 'sleep-narrow', 'sleep-long-narrow']) {
  const runtime = mkdtempSync(path.join(tmpdir(), 'relay-live-')), home = path.join(runtime, 'home'), target = path.join(output, scene);
  mkdirSync(home); mkdirSync(target);
  writeFileSync(path.join(runtime, 'driver.cjs'), `require(${JSON.stringify(path.join(here, 'conversation-relay-live-driver.cjs'))})(${JSON.stringify({ backend, renderer, output: target, runtime, versions, scene })})`);
  const result = spawnSync(testElectron(), [path.join(runtime, 'driver.cjs')], { env: testElectronEnv({ home, claudeConfig: home, tmp: runtime, searchPath: process.env.PATH }), encoding: 'utf8', timeout: 100000 });
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
  if (result.error || result.status !== 0) throw result.error || Error('Relay live scene failed; status=' + result.status + ' signal=' + result.signal + ' runtime retained: ' + runtime);
  const report = JSON.parse(readFileSync(path.join(target, 'report.json'), 'utf8'));
  if (report.error) throw Error('Relay live scene failed; runtime retained: ' + runtime + '\n' + report.error);
  rmSync(runtime, { recursive: true }); report.storageRemoved = !existsSync(runtime);
  writeFileSync(path.join(target, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`RELAY_LIVE scene=${scene} passed=true emptyStorage=${report.emptyStorage} removed=${report.storageRemoved}`);
}
