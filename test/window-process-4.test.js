'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, until, table, parsePosixTable, tree } = require('./window-process-fixture.cjs');

test('a failed manifest write stops the newly spawned process and reports startup failure', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const snapshotFile = path.join(f.root, 'failed-spawn-tree.txt');
  if (process.platform !== 'win32') {
    f.environment.WINDOW_PROCESS_HOLD_PIPE = '1';
    f.environment.WINDOW_PROCESS_SPAWN_SNAPSHOT = snapshotFile;
  }
  const backend = await f.launch();
  const file = await backend.call('manifest');
  fs.mkdirSync(file);
  let failure;
  try { await backend.call('send', 'worker', 'must not survive an unwritable manifest'); }
  catch (error) { failure = error; }
  assert.match(failure?.message || '', /窗口进程名单写不进去.*pid=(\d+)/);
  const pid = Number(failure.message.match(/pid=(\d+)/)[1]);
  let spawnedPids = [pid];
  if (process.platform !== 'win32') {
    const before = parsePosixTable(fs.readFileSync(snapshotFile, 'utf8'));
    f.identities.push(...before);
    assert.equal(before.length, 2, 'positive control observes the real root and child before the write fails');
    assert.ok(before.some(row => row.pid === pid && row.pgid === pid && !row.zombie));
    assert.ok(before.some(row => row.pid !== pid && row.ppid === pid && row.pgid === pid && !row.zombie),
      'the real child belongs to the newly spawned root and its own group');
    spawnedPids = before.map(row => row.pid);
  }
  await until(async () => !(await table()).some(row => spawnedPids.includes(row.pid) && !row.zombie),
    'unregistered root and its group child are gone');
  assert.equal((await backend.call('status')).pid, null);
  assert.equal((await backend.call('status')).state, 'error');
  assert.ok(fs.statSync(file).isDirectory(), 'the write obstacle was not overwritten');
  fs.rmdirSync(file);
  const result = await backend.call('send', 'worker', 'the write boundary is repaired');
  assert.ok(result.text.length >= 200000);
  const list = await table();
  const status = await backend.call('status');
  f.identities.push(...tree(list.find(row => row.pid === status.pid), list));
  const entries = JSON.parse(fs.readFileSync(file, 'utf8')).entries;
  assert.ok(entries.some(entry => entry.pid === status.pid), 'positive control reads the repaired authoritative manifest');
  assert.equal(entries.some(entry => spawnedPids.includes(entry.pid)), false, 'failed root and child have no manifest entry');
});

test('current backend manifest does not trigger takeover of its own running process', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const backend = await f.launch();
  await backend.call('send', 'worker', 'first');
  const first = await backend.call('status');
  const file = await backend.call('manifest');
  const original = fs.readFileSync(file, 'utf8');
  const result = await backend.call('send', 'worker', 'second');
  assert.ok(result.text.length >= 200000);
  assert.equal((await backend.call('status')).pid, first.pid);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const list = await table();
  f.identities.push(...tree(list.find(row => row.pid === first.pid), list));
});
