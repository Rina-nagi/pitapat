import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { messageInteractionFixture } from './message-interaction-fixture.mjs';
for (const scene of ['conv', 'crew', 'home', 'board', 'terminal', 'home-desktop', 'motion', 'motion-running', 'desktop']) test(`message interaction: ${scene}`, { timeout: 120000 }, async t => {
  const dir = await messageInteractionFixture(scene);
  const run = spawnSync(testElectron(), [dir + '/message-interaction-driver.cjs', dir, scene], { encoding: 'utf8', timeout: 110000 });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(readFileSync(dir + '/result.json', 'utf8'));
  assert.equal(report.pass, true, JSON.stringify({ dir, ...report }));
  t.diagnostic(JSON.stringify({ scene, checks: report.checks.length, selection: report.checks.find(item => item.name.startsWith('Chromium真触摸'))?.info }));
  assert.equal(report.paths.home, dir + '/home'); assert.equal(report.paths.userData, dir + '/user-data');
  rmSync(dir, { recursive: true });
});
