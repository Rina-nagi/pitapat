import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderHubSamples } from './hub-samples.mjs';

test('Hub完整App：真contextBridge假hub口、远端设置、kind侧栏切页和窄窗', async t => {
  const output = mkdtempSync(path.join(tmpdir(), 'hub-rendering-'));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const report = await renderHubSamples(repo, output);
  assert.equal(report.screenshots.length, 12);
  assert.equal(report.checks.length, 3);
  assert.ok(report.paths.home.includes('hub-live-'));
  assert.ok(report.paths.userData.includes('hub-live-'));
  assert.deepEqual(report.calls.filter(call => call[0] !== 'getHub'), [['setHub', 'A'], ['retryHub']]);
  assert.equal(report.geometry.overflow, false);
});
