import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderLoginOpening } from './login-opening-samples.mjs';

test('opening true components and CSS: 1440/1100, long line, role fonts, states and fresh storage', async () => {
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  const output = mkdtempSync(path.join(tmpdir(), 'mou377-render-'));
  const report = await renderLoginOpening(repo, output, 'after', false);
  assert.equal(report.samples.length, 34);
  assert.equal(report.samples.filter(sample => sample.kind === 'kiro-effort' && sample.text.includes('--effort low')).length, 2);
  assert.equal(report.samples.filter(sample => sample.kind === 'readonly' && sample.newProjectAvailable === false && sample.nextDisabled === false).length, 2);
  assert.equal(report.samples.filter(sample => sample.switching?.newDraftRetained).length, 2);
  assert.equal(report.storage.every(row => row.removed), true);
});
