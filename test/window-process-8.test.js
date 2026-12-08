'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { fixture, until, table, tree, rows, captureWindow, legacyWindow } = require('./window-process-fixture.cjs');

function previous(f, legacy) {
  const file = path.join(f.root, 'data/window-processes-legacy.json');
  fs.writeFileSync(file, JSON.stringify({ entries: [{ windowId: 'worker', windowName: 'Legacy',
    sessionId: 'legacy-session', pid: legacy.root.pid, spawnedAt: legacy.spawnedAt, linux: legacy.linux }] }));
  return file;
}
const posix = { skip: process.platform === 'win32', timeout: 60000 };

test('a legacy window outside its own group is stopped by pid without touching its sibling', posix, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, false, {});
  const sibling = await legacyWindow(f, false, {});
  assert.notEqual(legacy.root.pgid, legacy.root.pid);
  assert.equal(legacy.root.pgid, sibling.root.pgid);
  const file = previous(f, legacy);
  const backend = await f.launch();
  const result = await backend.call('send', 'worker', 'after non-group leader');
  assert.ok(result.text.length >= 200000);
  const after = await table();
  assert.equal(after.some(row => row.pid === legacy.root.pid && !row.zombie), false);
  assert.ok(after.some(row => row.pid === sibling.root.pid && !row.zombie), 'same-group unrelated sibling is not signalled');
  assert.equal(fs.existsSync(file), false);
  const current = await captureWindow(f, backend, 'worker');
  assert.equal(current.pgid, current.pid, 'new window owns its process group');
});

test('a TERM-ignoring window group is collected as a whole with KILL', posix, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, true, { WINDOW_PROCESS_IGNORE_TERM: '1', WINDOW_PROCESS_HOLD_PIPE: '1' });
  await until(() => rows(path.join(f.root, 'fake/claude.holding-child.jsonl')).length, 'holding child exists');
  const branch = tree(legacy.root, await table());
  f.identities.push(...branch);
  assert.ok(branch.length >= 2);
  assert.equal(legacy.root.pgid, legacy.root.pid);
  const file = previous(f, legacy);
  const backend = await f.launch();
  const result = await backend.call('send', 'worker', 'after group collection');
  assert.ok(result.text.length >= 200000);
  const after = await table();
  assert.equal(branch.some(saved => after.some(row => row.pid === saved.pid && row.birthMs === saved.birthMs && !row.zombie)), false,
    'KILL removes both the root and its real group descendant');
  assert.ok(rows(path.join(f.root, 'fake/claude.term.jsonl')).length, 'TERM was sent before escalation');
  assert.match(backend.output(), /Legacy.*收掉/);
  assert.equal(fs.existsSync(file), false);
  await captureWindow(f, backend, 'worker');
});

test('an absent group leader does not cause surviving group members to be chased', posix, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, true, { WINDOW_PROCESS_HOLD_PIPE: '1' });
  await until(() => rows(path.join(f.root, 'fake/claude.holding-child.jsonl')).length, 'holding child exists');
  const branch = tree(legacy.root, await table());
  f.identities.push(...branch);
  const held = branch.find(row => row.pid !== legacy.root.pid);
  assert.ok(held);
  const file = previous(f, legacy);
  const exited = once(legacy.proc, 'exit');
  legacy.proc.kill('SIGKILL');
  await exited;
  const backend = await f.launch();
  const result = await backend.call('send', 'worker', 'after leader exit');
  assert.ok(result.text.length >= 200000);
  assert.ok((await table()).some(row => row.pid === held.pid && !row.zombie), 'orphaned group member remains untouched');
  assert.match(backend.output(), /组长已退，组里还剩 1 个，没追/);
  assert.equal(fs.existsSync(file), false);
  await captureWindow(f, backend, 'worker');
});
