'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, until, table, tree, killBackend, cleanupIdentities } = require('./window-process-fixture.cjs');

async function crashed(t) {
  const f = fixture(t);
  const backend = await f.launch();
  await backend.call('send', 'worker', 'create stale record');
  const file = await backend.call('manifest');
  const entry = JSON.parse(fs.readFileSync(file, 'utf8')).entries[0];
  const list = await table();
  const root = list.find(row => row.pid === entry.pid);
  const branch = tree(root, list);
  f.identities.push(...branch);
  await killBackend(backend);
  return { f, file, entry, root, branch };
}

test('an absent pid is forgotten without a recovery warning', { timeout: 80000 }, async t => {
  const { f, file, entry, branch } = await crashed(t);
  await cleanupIdentities(branch);
  await until(async () => !(await table()).some(row => row.pid === entry.pid && !row.zombie), 'root gone');
  if (process.platform === 'win32') {
    entry.pid += 2;
    fs.writeFileSync(file, JSON.stringify({ entries: [entry] }));
  }
  const backend = await f.launch();
  const result = await backend.call('send', 'worker', 'after exit');
  assert.ok(result.text.length >= 200000);
  assert.equal(fs.existsSync(file), false, 'resolved old manifest is deleted');
  assert.doesNotMatch(backend.output(), new RegExp(`pid=${entry.pid} `), 'an already absent pid has no recovery warning');
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.startsWith(path.basename(file) + '.broken-')), false,
    'an absent pid does not retain a broken manifest');
  if (process.platform === 'win32') {
    assert.ok(!(await table()).some(row => row.pid === entry.pid), 'the absent manifest pid is not in the process table');
  }
  const list = await table();
  const status = await backend.call('status');
  f.identities.push(...tree(list.find(row => row.pid === status.pid), list));
});

test('an occupied pid with another birth is not touched and does not block the window', { timeout: 80000 }, async t => {
  const { f, file, entry, root } = await crashed(t);
  const occupant = process.platform === 'win32' ? f.identities.find(row => row.pid !== entry.pid) : root;
  assert.ok(occupant, 'there is an unrelated live process identity');
  entry.pid = occupant.pid;
  entry.spawnedAt = [occupant.birthMs - 30000, occupant.birthMs - 29000];
  if (process.platform === 'linux') entry.linux.startTicks = String(BigInt(entry.linux.startTicks) + 1n);
  entry.sessionId = 'different-session';
  fs.writeFileSync(file, JSON.stringify({ entries: [entry] }));
  const backend = await f.launch();
  const result = await backend.call('send', 'worker', 'do not touch another process');
  assert.ok(result.text.length >= 200000);
  assert.ok((await table()).some(row => row.pid === entry.pid && row.birthMs === occupant.birthMs && !row.zombie),
    'occupied pid remains alive despite the manifest naming it');
  assert.match(backend.output(), /号已被占，没碰/);
  assert.equal(fs.existsSync(file), false);
  const list = await table();
  const pid = (await backend.call('status')).pid;
  f.identities.push(...tree(list.find(row => row.pid === pid), list));
});

test('corrupt previous manifest is retained under a new name and windows still work', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const file = path.join(f.root, 'data/window-processes-previous-broken.json');
  fs.writeFileSync(file, '{broken');
  const backend = await f.launch();
  const result = await backend.call('send', 'worker', 'broken manifest');
  assert.ok(result.text.length >= 200000);
  const retained = fs.readdirSync(path.dirname(file)).find(name => name.startsWith(path.basename(file) + '.broken-'));
  assert.ok(retained);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), retained), 'utf8'), '{broken');
  assert.ok(backend.output().includes(path.join(path.dirname(file), retained)), 'log identifies the retained original');
  assert.match(backend.output(), /没收任何进程/);
  const list = await table();
  const status = await backend.call('status');
  f.identities.push(...tree(list.find(row => row.pid === status.pid), list));
});
