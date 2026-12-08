import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderControlSamples } from './control-samples.mjs';
import { checkControlLayout } from './control-layout-contract.mjs';

test('real shared controls retain close recipes, mobile targets, text roles and narrow two-pane geometry', { timeout: 180000 }, async () => {
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  const output = mkdtempSync(path.join(tmpdir(), 'mou356-layout-'));
  const report = await renderControlSamples(repo, output, 'after', false);
  checkControlLayout(report);
});
