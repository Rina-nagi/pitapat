const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EXIT_CODES, result, linkFailure } = require('../bin/server-link-result');
const { STATUS } = require('../src/routes/device-link');

test('CLI exit table agrees with README and different failure explanations never share a process code', () => {
  const readme = fs.readFileSync(path.join(__dirname, '../docs/ENGINEERING.md'), 'utf8');
  const rows = [...readme.matchAll(/^\| `([a-z_]+)` \| (\d+) \|/gm)];
  assert.equal(rows.length, Object.keys(EXIT_CODES).length, 'document every CLI result exactly once');
  const documented = Object.fromEntries(rows.map(([, name, code]) => [name, Number(code)]));
  const failures = Object.entries(EXIT_CODES).filter(([, code]) => code !== 0);
  for (const [name, code] of failures) {
    assert.ok(Number.isInteger(code) && code >= 1 && code <= 127, `${name} is a portable failure exit`);
    assert.equal(result(name, 'failure', 503).exitCode, code, 'the production result uses the published process table');
  }
  assert.equal(new Set(failures.map(([, code]) => code)).size, failures.length,
    'different failure explanations must not share an exit code');
  assert.deepEqual(documented, EXIT_CODES);
  for (const code of Object.keys(STATUS)) {
    assert.ok(Object.hasOwn(EXIT_CODES, code), 'every owner refusal needs a CLI process exit');
    const failure = linkFailure({ code });
    assert.equal(failure.code, code);
    assert.equal(failure.status, STATUS[code]);
    assert.equal(failure.exitCode, EXIT_CODES[code]);
  }
});
