import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderGroupSamples } from './group-samples.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

test('actual desktop and mobile groups share roster rules and persist real rename requests across fresh Electron sessions', { timeout: 180000 }, async () => {
  const output = mkdtempSync(path.join(tmpdir(), 'group-app-test-'));
  try {
    const report = await renderGroupSamples(repo, output, 'after', false);
    assert.deepEqual(report.errors, []);
    assert.ok(report.scenes.every(scene => scene.storageRemoved));
    for (const group of ['app', 'home', 'meeting']) {
      for (const phase of ['first', 'reopen']) assert.ok(report.scenes.some(scene => scene.kind === `rename-${group}` && scene.phase === phase));
    }
    assert.ok(report.scenes.some(scene => scene.kind === 'long-name'));
    assert.ok(report.scenes.some(scene => scene.platform === 'mobile' && scene.kind === 'names'));
  } finally { rmSync(output, { recursive: true, force: true }); }
});
