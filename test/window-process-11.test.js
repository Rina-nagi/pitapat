'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, until, table, legacyWindow, captureWindow } = require('./window-process-fixture.cjs');

const linux = { skip: process.platform !== 'linux', timeout: 80000 };

test('another boot with the same live pid and kernel ticks is forgotten without touching the occupant', linux, async t => {
  const f = fixture(t);
  const occupant = await legacyWindow(f, true, {});
  const control = await legacyWindow(f, true, {});
  const otherBoot = '00000000-0000-0000-0000-000000000000';
  assert.notEqual(occupant.linux.bootId, otherBoot);
  const file = path.join(f.root, 'data/window-processes-before-boot.json');
  fs.writeFileSync(file, JSON.stringify({ entries: [
    { windowId: 'worker', windowName: 'Other boot', sessionId: 'old-boot-session', pid: occupant.root.pid,
      spawnedAt: occupant.spawnedAt, linux: { ...occupant.linux, bootId: otherBoot } },
    { windowId: 'control', windowName: 'Same boot', sessionId: 'control-session', pid: control.root.pid,
      spawnedAt: control.spawnedAt, linux: control.linux },
  ] }));
  const backend = await f.launch();
  const result = await backend.call('send', 'worker', 'after a system reboot');
  assert.ok(result.text.length >= 200000);
  await until(() => !fs.existsSync(file), 'both predecessor entries are resolved');
  const after = await table();
  assert.ok(after.some(row => row.pid === occupant.root.pid && !row.zombie),
    'another boot must not authorize killing the same pid and ticks');
  assert.equal(after.some(row => row.pid === control.root.pid && !row.zombie), false, 'same-boot control was collected');
  assert.match(backend.output(), new RegExp(`pid=${control.root.pid} .*收掉`), 'recovery logging has a positive control');
  assert.doesNotMatch(backend.output(), new RegExp(`pid=${occupant.root.pid} `), 'another boot is silently forgotten');
  await captureWindow(f, backend, 'worker');
});

test('a Linux entry without kernel start ticks is retained as malformed and never authorizes a signal', linux, async t => {
  const f = fixture(t);
  const occupant = await legacyWindow(f, true, {});
  const identity = { ...occupant.linux };
  delete identity.startTicks;
  const file = path.join(f.root, 'data/window-processes-missing-kernel-ticks.json');
  const original = JSON.stringify({ entries: [{ windowId: 'worker', windowName: 'Missing ticks',
    sessionId: 'old-format-session', pid: occupant.root.pid, spawnedAt: occupant.spawnedAt, linux: identity }] });
  fs.writeFileSync(file, original);
  const backend = await f.launch();
  const result = await backend.call('send', 'worker', 'do not infer an old identity from wall-clock seconds');
  assert.ok(result.text.length >= 200000);
  const retained = fs.readdirSync(path.dirname(file)).find(name => name.startsWith(path.basename(file) + '.broken-'));
  assert.ok(retained, 'missing kernel identity takes the malformed-manifest branch');
  assert.equal(fs.readFileSync(path.join(path.dirname(file), retained), 'utf8'), original);
  assert.ok((await table()).some(row => row.pid === occupant.root.pid && !row.zombie), 'malformed identity leaves the occupant alive');
  assert.match(backend.output(), /格式坏，没收任何进程/);
  await captureWindow(f, backend, 'worker');
});
