const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  SHELL_SKIP, fixture, records, run, runCommand, pagingEdgeProof, cleanupAfter,
} = require('./recall-helpers');

cleanupAfter(test);

test('open output keeps paging commands complete when context reaches the budget', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const nested = path.join(root, 'long-scope-name'.repeat(12));
  fs.mkdirSync(nested);
  const selected = path.join(nested, 'selected record.txt');
  fs.writeFileSync(selected, `${'a'.repeat(7000)} PAGE-BOUND-PROOF ${'b'.repeat(7000)}\n`);

  const opened = run(['--open', '1', 'PAGE-BOUND-PROOF', selected], records(pi));
  assert.equal(opened.status, 0, opened.stderr);
  assert.ok(Array.from(opened.stdout + opened.stderr).length <= 6000);
  assert.equal((opened.stdout.match(/`/g) || []).length, 4);
  assert.match(opened.stdout, /继续往前看：`mousecrew-recall --open 1 --page -1[^`]+`/);
  assert.match(opened.stdout, /继续往后看：`mousecrew-recall --open 1 --page 1[^`]+`/);
});

test('open paging reaches text trimmed to preserve long-path commands', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const nested = path.join(
    root,
    ...Array.from({ length: 5 }, (_, index) => `${index}${'x'.repeat(169)}`),
  );
  fs.mkdirSync(nested, { recursive: true });
  const selected = path.join(nested, 'record.txt');
  const marker = 'HIDDEN-PROOF';
  fs.writeFileSync(
    selected,
    `${'a'.repeat(7000)}GAP-ANCHOR${'b'.repeat(1950)}${marker}${'c'.repeat(6000)}\n`,
  );

  const first = run(['--open', '1', 'GAP-ANCHOR', selected], records(pi));
  assert.equal(first.status, 0, first.stderr);
  const pending = [first.stdout];
  const visited = new Set();
  let found = false;
  while (pending.length > 0) {
    const output = pending.shift();
    assert.ok(Array.from(output).length <= 6000);
    assert.equal((output.match(/`/g) || []).length % 2, 0);
    found ||= output.includes(marker);
    for (const match of output.matchAll(/`(mousecrew-recall[^`]+)`/g)) {
      if (visited.has(match[1])) continue;
      visited.add(match[1]);
      assert.ok(visited.size <= 20, 'paging commands must terminate at both ends of the line');
      const page = runCommand(match[1], records(pi));
      assert.equal(page.status, 0, page.stderr);
      pending.push(page.stdout);
    }
  }
  assert.equal(found, true, 'printed paging commands must not skip trimmed source text');
});

test('open offers paging only when each page can show at least 500 characters：短路径', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  pagingEdgeProof(path.join(root, 'record.txt'), pi);
});
