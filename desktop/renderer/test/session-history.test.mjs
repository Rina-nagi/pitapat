import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSessionHistory } from './session-history-samples.mjs';

test('session history reads summaries and server search without changing session switch guards', { timeout: 150000 }, async () => {
  const output = mkdtempSync(path.join(tmpdir(), 'session-history-test-'));
  try {
    const report = await renderSessionHistory(fileURLToPath(new URL('../../..', import.meta.url)), output);
    assert.equal(report.scenes.length, 2);
    assert.equal(report.checks.length, 2);
    assert.ok(report.scenes.every(scene => scene.storageRemoved));
  } finally { rmSync(output, { recursive: true, force: true }); }
});
