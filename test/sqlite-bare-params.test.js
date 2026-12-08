const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.resolve(__dirname, '..', 'src');
// A numbered parameter where SQL puts one: after a space, comma, bracket or comparison.
const NUMBERED = /(^|[\s,(=<>])\?\d+\b/;

function sources(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(c|m)?js$/.test(entry.name) ? [full] : [];
  });
}

test('SQL in src/ binds only bare ? parameters', () => {
  const offenders = sources(SRC).flatMap((file) => fs.readFileSync(file, 'utf8').split('\n')
    .map((line, index) => (NUMBERED.test(line) ? `${path.relative(SRC, file)}:${index + 1}` : null))
    .filter(Boolean));
  assert.deepEqual(offenders, [],
    'node:sqlite in Node 22.13–22.19 (inside engines) skips ?NNN parameters when binding positionally, '
    + 'so these statements fail with "column index out of range"; use bare ? and pass the value again');
});
