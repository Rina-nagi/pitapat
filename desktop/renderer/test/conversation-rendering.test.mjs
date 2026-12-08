import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderConversationSamples } from './conversation-samples.mjs';

test('complete App and mobile conversation preserve layout, disclosures and compact accessible headers', async t => {
  const output = mkdtempSync(path.join(tmpdir(), 'conversation-layout-'));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const report = await renderConversationSamples(repo, output, 'after', false);
  assert.equal(report.samples.length, 8);
  const quota = report.samples.filter(sample => sample.name.startsWith('desktop-quota'));
  assert.deepEqual(quota.map(sample => sample.name), ['desktop-quota', 'desktop-quota-claude', 'desktop-quota-confirm', 'desktop-quota-result']);
  for (const key of ['home', 'userData', 'sessionData']) {
    assert.equal(new Set(quota.map(sample => sample.paths[key])).size, 4);
    for (const sample of quota) assert.ok(sample.paths[key].startsWith(path.join(tmpdir(), 'mou491-samples-')));
  }
  assert.deepEqual(report.errors, []);
});
