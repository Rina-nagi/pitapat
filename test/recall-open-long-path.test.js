const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  SHELL_SKIP, fixture, pagingEdgeProof, cleanupAfter,
} = require('./recall-helpers');

cleanupAfter(test);

test('open offers paging only when each page can show at least 500 characters：长路径', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  // A ≥90-char path (padded, so it stays long no matter where tmpdir points).
  const deepDirectory = path.join(
    root, 'deep', 'd'.repeat(Math.max(1, 95 - root.length - '/deep/record.txt'.length)),
  );
  fs.mkdirSync(deepDirectory, { recursive: true });
  const target = path.join(deepDirectory, 'record.txt');
  assert.ok(target.length >= 90, `deep path must stay ≥90 chars: ${target}`);
  pagingEdgeProof(target, pi);
});
