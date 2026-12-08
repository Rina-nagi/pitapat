import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderProjectSidebar } from './project-sidebar-samples.mjs';

test('real App project sidebar navigates windows, keeps project selected, creates projects and hides plus for readonly homes', { timeout: 240000 }, async () => {
  const output = mkdtempSync(path.join(tmpdir(), 'project-sidebar-result-'));
  try {
    const repo = fileURLToPath(new URL('../../..', import.meta.url));
    const report = await renderProjectSidebar(repo, output, false);
    assert.equal(report.samples.length, 16);
    assert.ok(report.samples.every(sample => sample.storageRemoved && !sample.error));
    for (const sample of report.samples) assert.deepEqual(sample.initialStorage, { local: 0, session: 0 });
  } finally { rmSync(output, { recursive: true, force: true }); }
});
