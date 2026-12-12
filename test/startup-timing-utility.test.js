'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixture } = require('./main-thread-stall-fixture.cjs');
const launchUtility = require('./window-process-utility.cjs');

test('a backend in a real Electron utility process counts loading its code into boot', {
  timeout: 30000, skip: process.platform === 'linux',
}, async t => {
  const f = fixture(t, launchUtility);
  const launchedAt = Date.now();
  const backend = await f.launch();
  const waited = Date.now() - launchedAt;
  const paths = JSON.parse(backend.output().match(/\[utility-paths\] (.*)/)[1]);
  for (const value of Object.values(paths)) assert.ok(value.startsWith(f.root), `Electron paths stay in the test root: ${value}`);
  t.diagnostic(JSON.stringify(paths));
  const rows = fs.readFileSync(path.join(f.data, 'server-log.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(row => row.kind === 'server-start');
  assert.equal(rows.length, 1);
  const match = rows[0].text.match(
    / · pid (\d+) · .* · startup (\d+) ms \(boot (\d+) · config (\d+) · build (\d+) · listen (\d+)\)$/);
  assert.ok(match, rows[0].text);
  assert.equal(Number(match[1]), backend.ready().pid);
  const [total, boot, ...rest] = match.slice(2).map(Number);
  assert.equal(total, boot + rest.reduce((sum, ms) => sum + ms, 0));
  assert.ok(boot >= 50, `boot covers loading src/server before start(): ${rows[0].text}`);
  assert.ok(total <= waited, `the clock starts inside this launch (${waited} ms): ${rows[0].text}`);
  t.diagnostic(rows[0].text);
});
