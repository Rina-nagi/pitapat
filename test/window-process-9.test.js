'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { fixture, until, table, tree, legacyWindow, collectWindowDescendants } = require('./window-process-fixture.cjs');

test('a post-spawn error retains the live process record until real close', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const backend = await f.launch();
  await backend.call('send', 'worker', 'before system error');
  const file = await backend.call('manifest');
  const before = JSON.parse(fs.readFileSync(file, 'utf8')).entries;
  assert.equal(before.length, 1);
  const snapshot = await table();
  const identities = process.platform === 'win32' ? tree(snapshot.find(row => row.pid === before[0].pid), snapshot)
    : snapshot.filter(row => row.pid === before[0].pid || row.ppid === before[0].pid);
  f.identities.push(...identities);
  const pid = await backend.call('windowError');
  assert.ok((await table()).some(row => row.pid === pid && !row.zombie), 'error is not process death');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, before,
    'error must not erase a process that still runs');
  await backend.call('closeErroredWindow');
  if (process.platform === 'win32') await collectWindowDescendants(t, backend, identities, file, before);
  else await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).entries.length === 0, 'real close removes the record');
  assert.equal((await table()).some(row => row.pid === pid && !row.zombie), false);
});

test('injected fake process without pid is not persisted', async t => {
  const f = fixture(t);
  const proc = createFakeProcess();
  const cfg = normalizeAgent({ ...f.raw[0], workspace: undefined });
  const manager = new AgentManager([cfg], { dataDir: path.join(f.root, 'data'), spawn: () => proc });
  try {
    manager.runtime('worker').wake();
    assert.equal(proc.pid, undefined);
    assert.equal(manager.deps.windowProcesses.current.size, 0);
    assert.equal(fs.existsSync(manager.deps.windowProcesses.file), false);
  } finally {
    await manager.destroyAll();
    proc.closeNow();
  }
});

test('without dataDir a real runtime starts without any process manifest or home fallback', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const cwd = process.cwd();
  let manager;
  process.chdir(f.root);
  try {
    const legacy = await legacyWindow(f, process.platform !== 'win32', {});
    const unused = path.join(f.root, 'data/window-processes-unused.json');
    const original = JSON.stringify({ entries: [{ windowId: 'worker', windowName: 'Unused', sessionId: 'unmanaged-session',
      pid: legacy.root.pid, spawnedAt: legacy.spawnedAt, linux: legacy.linux }] });
    fs.writeFileSync(unused, original);
    const cfg = normalizeAgent({ ...f.raw[0], workspace: undefined });
    manager = new AgentManager([cfg]);
    const runtime = manager.runtime('worker');
    const result = await runtime.send('no registry directory', { source: 'dm', caller: 'dm' });
    assert.ok(result.text.length >= 200000);
    assert.ok(runtime.proc.pid, 'a real pid reached the production record call');
    assert.equal(manager.deps.windowProcesses.current.size, 1);
    assert.equal(manager.deps.windowProcesses.file, null);
    assert.equal(manager.deps.windowProcesses.previous.size, 0);
    assert.deepEqual(fs.readdirSync(path.join(f.root, 'data')).filter(name => /^window-processes-/.test(name)), ['window-processes-unused.json']);
    assert.equal(fs.readFileSync(unused, 'utf8'), original);
    assert.ok((await table()).some(row => row.pid === legacy.root.pid && !row.zombie), 'no-data manager did not take over an unrelated default-directory entry');
  } finally {
    try {
      if (manager) {
        const list = await table();
        for (const { entry } of manager.deps.windowProcesses.current.values()) {
          const root = list.find(row => row.pid === entry.pid);
          if (root) f.identities.push(...tree(root, list));
        }
        await manager.destroyAll();
      }
    } finally { process.chdir(cwd); }
  }
});
