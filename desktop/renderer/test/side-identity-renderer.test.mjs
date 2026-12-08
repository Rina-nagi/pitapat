import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSideIdentitySamples } from './side-identity-samples.mjs';
import { checkSideIdentitySamples } from './side-identity-checks.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
test('five side identity surfaces keep full addresses, avatars and rename behavior with narrow layout and auxiliary text', { timeout: 180000 }, async t => {
  const output = mkdtempSync(path.join(tmpdir(), 'side-identity-checks-'));
  const report = await renderSideIdentitySamples(repo, output, 'after', false);
  t.after(() => { rmSync(report.scene, { recursive: true, force: true }); rmSync(output, { recursive: true, force: true }); });
  checkSideIdentitySamples(report);
});
