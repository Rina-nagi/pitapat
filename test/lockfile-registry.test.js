const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OFFICIAL = 'https://registry.npmjs.org/';

// npm records whichever registry it fetched from, so one install behind a regional mirror
// rewrites these URLs; CI machines elsewhere then download through that mirror.
for (const lockfile of ['package-lock.json', 'desktop/package-lock.json']) {
  test(`${lockfile} resolves every package from the official registry`, () => {
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, lockfile), 'utf8'));
    const offenders = Object.entries(lock.packages || {})
      .filter(([, entry]) => typeof entry.resolved === 'string' && !entry.resolved.startsWith(OFFICIAL))
      .map(([name, entry]) => `${name || '(root)'} -> ${new URL(entry.resolved).host}`);
    assert.deepEqual(offenders, [], `${offenders.length} packages in ${lockfile} resolve elsewhere`);
  });
}
