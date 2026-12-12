import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { buildCallPages } from './call-window-pages.mjs';
import { buildCallAppPage } from './call-sample-app-page.mjs';

const DRIVER = fileURLToPath(new URL('./call-samples-driver.cjs', import.meta.url));
const [output, avatar] = process.argv.slice(2);
if (!path.isAbsolute(output || '') || (avatar && !path.isAbsolute(avatar))) throw Error('Expected an absolute output directory and an optional absolute avatar PNG');

const dir = mkdtempSync(path.join(tmpdir(), 'call-samples-'));
let report;
try {
  await buildCallPages(dir);
  await buildCallAppPage(dir, avatar);
  mkdirSync(output, { recursive: true });
  const bin = path.join(dir, 'bin'), claude = path.join(dir, 'claude');
  mkdirSync(bin); mkdirSync(claude);
  writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  const config = { dir, home: path.join(dir, 'home'), userData: path.join(dir, 'user-data'), output, avatar };
  const env = testElectronEnv({ home: config.home, claudeConfig: claude, bin });
  console.log('electron env ' + JSON.stringify(env));
  const run = spawnSync(testElectron(), [DRIVER, JSON.stringify(config)], { env, stdio: 'inherit', timeout: 300000 });
  if (run.error) throw run.error;
  report = JSON.parse(readFileSync(path.join(output, 'readback.json'), 'utf8'));
  if (run.status !== 0 || !report.passed) throw Error(report.error || `call samples exited ${run.status}`);
} finally { rmSync(dir, { recursive: true, force: true }); }
report.storageRemoved = !existsSync(dir);
writeFileSync(path.join(output, 'readback.json'), JSON.stringify(report, null, 2));
const flagged = report.samples.filter(({ checks }) => checks.textBelow.length || checks.iconBelow.length || checks.smallTargets.length || checks.outside.length || checks.sidewaysScroll);
console.log(`call samples: ${report.samples.length}, console errors ${report.errors.length}, flagged ${flagged.map(sample => sample.file).join(', ') || 'none'}, storage removed ${report.storageRemoved}`);
