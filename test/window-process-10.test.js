'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, until, table, legacyWindow, captureWindow, cleanupIdentities } = require('./window-process-fixture.cjs');

function manifest(f, legacy) {
  const file = path.join(f.root, 'data/window-processes-legacy.json');
  fs.writeFileSync(file, JSON.stringify({ entries: [{ windowId: 'worker', windowName: 'Legacy',
    sessionId: 'legacy-session', pid: legacy.root.pid, spawnedAt: legacy.spawnedAt, linux: legacy.linux }] }));
  return file;
}

test('Windows live root and real descendants are collected by their creation identities', {
  skip: process.platform !== 'win32', timeout: 80000,
}, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, false, {});
  assert.ok(legacy.branch.length >= 2, 'real launcher and CLI child are present');
  const file = manifest(f, legacy);
  const backend = await f.launch();
  t.after(() => t.diagnostic(backend.output()));
  const result = await backend.call('send', 'worker', 'after live Windows tree');
  assert.ok(result.text.length >= 200000);
  const after = await table();
  assert.equal(legacy.branch.some(saved => after.some(row => row.pid === saved.pid && row.birthTicks === saved.birthTicks)), false,
    'both the live root and its actual descendants are gone');
  assert.equal(fs.existsSync(file), false);
  assert.match(backend.output(), /Legacy.*收掉/);
  await captureWindow(f, backend, 'worker');
});

test('a signalled predecessor still alive at the deadline remains recorded and blocks only its own window', {
  timeout: 80000,
}, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, process.platform !== 'win32', {});
  const file = manifest(f, legacy);
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(f.swallowFile, JSON.stringify(legacy.branch.map(row => row.pid)));
  f.raw.push({ ...f.raw[0], id: 'other', displayName: 'Other' });
  const backend = await f.launch();
  t.after(() => t.diagnostic(backend.output()));
  const limitMs = process.platform === 'win32' ? 10000 : 3000;
  const allowanceMs = 2000;
  const blocked = backend.call('send', 'worker', 'must remain blocked')
    .then(value => ({ value, at: Date.now() }), error => ({ error, at: Date.now() }));
  const other = await backend.call('send', 'other', 'unrelated window still completes');
  assert.ok(other.text.length >= 200000);
  await captureWindow(f, backend, 'other');
  const outcome = await blocked;
  assert.match(outcome.error?.message || '', /上一任窗口进程.*认不准/);
  const collection = await until(() => backend.output().split('\n').slice(0, -1)
    .filter(line => line.startsWith('[window-process-trace] '))
    .map(line => JSON.parse(line.slice('[window-process-trace] '.length)))
    .findLast(row => row.event === 'step-start' && row.method === 'collect'
      && row.pids.includes(legacy.root.pid) && row.at <= outcome.at), 'the matching real takeover start');
  const collectionElapsedMs = outcome.at - collection.at;
  assert.ok(collectionElapsedMs <= limitMs + allowanceMs,
    `takeover replied after ${collectionElapsedMs}ms, beyond ${limitMs}ms + ${allowanceMs}ms allowance`);
  assert.equal((await backend.call('status')).pid, null);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const after = await table();
  assert.ok(legacy.branch.every(saved => after.some(row => row.pid === saved.pid && row.birthMs === saved.birthMs && !row.zombie)),
    'only the specified predecessor signals were swallowed, leaving a real live process');
  assert.match(backend.output(), /认不出，没收/);
  t.diagnostic(JSON.stringify({ collectionElapsedMs, limitMs, allowanceMs, swallowedPids: legacy.branch.map(row => row.pid) }));
  fs.unlinkSync(f.swallowFile);
  await cleanupIdentities(legacy.branch);
  await until(async () => {
    const current = await table();
    return !legacy.branch.some(saved => current.some(row => row.pid === saved.pid && !row.zombie));
  }, 'fixture really collects its predecessor');
  const result = await backend.call('send', 'worker', 'retry after real fixture cleanup');
  assert.ok(result.text.length >= 200000);
  await captureWindow(f, backend, 'worker');
  assert.equal(fs.existsSync(file), false);
});
