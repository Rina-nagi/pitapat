'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, until, table, tree, rows, linuxIdentity, collectWindowDescendants } = require('./window-process-fixture.cjs');
const fs = require('node:fs');
const path = require('node:path');

async function liveWindow(f, backend) {
  await backend.call('send', 'worker', 'hello');
  const status = await backend.call('status');
  const list = await table();
  const root = list.find(row => row.pid === status.pid);
  assert.ok(root);
  f.identities.push(...tree(root, list));
  return root;
}

test('normal shutdown without connections waits until the window has exited', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const backend = await f.launch();
  const root = await liveWindow(f, backend);
  backend.call('shutdown').catch(() => {});
  const exited = await backend.exited;
  assert.equal(exited.code, 0, backend.output());
  const after = await table();
  assert.equal(after.some(row => row.pid === root.pid && row.birthMs === root.birthMs && !row.zombie), false,
    'no-connection shutdown must not exit before the window');
});

test('window start is persisted and close removes its own record', { timeout: 60000 }, async t => {
  const f = fixture(t);
  f.environment.WINDOW_PROCESS_TERM_AFTER_EOF = '1';
  const backend = await f.launch();
  const root = await liveWindow(f, backend);
  const data = path.join(f.root, 'data');
  const manifests = () => fs.readdirSync(data).filter(name => /^window-processes-.*\.json$/.test(name));
  assert.equal(manifests().length, 1, 'one manifest belongs to this backend');
  const file = path.join(data, manifests()[0]);
  const recorded = JSON.parse(fs.readFileSync(file, 'utf8')).entries;
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].pid, root.pid);
  assert.equal(recorded[0].windowId, 'worker');
  assert.ok(recorded[0].sessionId);
  const observed = { spawnedAt: recorded[0].spawnedAt, birthMs: root.birthMs, pid: root.pid, now: Date.now() };
  t.diagnostic(JSON.stringify(observed));
  if (process.platform === 'linux') {
    assert.deepEqual(recorded[0].linux, await linuxIdentity(root.pid), 'manifest keeps the real kernel identity');
    assert.equal(recorded[0].linux.pgid, root.pid);
  } else {
    assert.ok(recorded[0].spawnedAt[0] <= root.birthMs + 1000 && root.birthMs <= recorded[0].spawnedAt[1],
      JSON.stringify(observed));
  }
  await backend.call('stop');
  if (process.platform === 'win32') await collectWindowDescendants(t, backend, f.identities, file, recorded);
  else await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).entries.length === 0, 'close clears the record');
  assert.ok(rows(path.join(f.root, 'fake/claude.eof.jsonl')).length, 'fake keeps running after stdin EOF');
});
