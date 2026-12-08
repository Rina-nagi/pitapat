const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  SHELL_SKIP, fixture, records, run, pagingEdgeProof, cleanupAfter,
} = require('./recall-helpers');

cleanupAfter(test);

test('open pages count characters, not UTF-16 units, and a no-room request shows page 0', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const selected = path.join(root, 'emoji record.txt');
  let state = 41;
  const letters = length => Array.from({ length }, () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return 'abcdefghijklmnopqrstuvwxyz'[Math.floor(state / 2147483648 * 26)];
  }).join('');
  const emoji = Array.from({ length: 4000 }, (_, index) => ['😀', '🐭', '🍄', '🌧'][index % 4] + (index % 7 === 0 ? 'x' : '')).join('');
  const termText = letters(3200);
  const head = letters(3000);
  const open = (length, page) => {
    const term = `Q${termText.slice(0, length - 1)}`;
    fs.writeFileSync(selected, `${head}${term}${emoji}\n`);
    const result = run(['--open', '1', '--page', String(page), term, selected], records(pi));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Array.from(result.stdout).length <= 6000);
    const blocks = result.stdout.split('\n\n');
    return {
      header: blocks[0], text: (blocks[1] || '').replace(/^…/, '').replace(/…$/, ''), output: result.stdout,
      paging: /继续往(前|后)看：`/.test(result.stdout),
    };
  };
  let low = 1;
  let high = 3200;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (open(middle, 0).paging) low = middle; else high = middle;
  }
  // Walk forward through the emoji tail at the paging edge: every page that offers more must show 500 characters.
  for (let page = 1; page < 40; page += 1) {
    const current = open(low, page);
    if (!current.output.includes('继续往后看')) break;
    assert.ok(Array.from(current.text).length >= 500, `page ${page} showed ${Array.from(current.text).length} characters`);
    assert.ok(!/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(current.text), 'a page edge split a surrogate pair');
  }
  // One character past the edge there is no room for commands: any requested page shows page 0.
  const zero = open(high, 0);
  for (const page of [1, -1, 3]) {
    const shown = open(high, page);
    assert.equal(shown.paging, false);
    assert.equal(shown.header, zero.header);
    assert.equal(shown.text, zero.text);
    assert.doesNotMatch(shown.header, /第 -?\d+ 段/);
  }
});

test('open offers paging only when each page can show at least 500 characters：软链路径', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  // Command length is what decides whether paging fits, so a path spelled through a
  // symlinked directory must not depend on how the caller's TMPDIR happens to be spelled.
  const deepDirectory = path.join(
    root, 'deep', 'd'.repeat(Math.max(1, 95 - root.length - '/deep/record.txt'.length)),
  );
  fs.mkdirSync(deepDirectory, { recursive: true });
  const linkedDirectory = path.join(root, 'linked');
  fs.symlinkSync(deepDirectory, linkedDirectory, 'dir');
  pagingEdgeProof(path.join(linkedDirectory, 'record.txt'), pi);
});
