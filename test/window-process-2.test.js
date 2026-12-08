'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, until, table, tree, cleanupIdentities, killBackend, captureWindow } = require('./window-process-fixture.cjs');

test('after SIGKILL backend takeover removes the old window before starting its replacement', { timeout: 80000 }, async t => {
  const f = fixture(t);
  const first = await f.launch();
  await first.call('send', 'worker', 'before crash');
  const old = await captureWindow(f, first, 'worker');
  const entry = JSON.parse(fs.readFileSync(await first.call('manifest'), 'utf8')).entries.find(entry => entry.pid === old.pid);
  await killBackend(first);
  const second = await f.launch();
  const result = await second.call('send', 'worker', 'after crash');
  assert.ok(result.text.length >= 200000);
  const next = await captureWindow(f, second, 'worker');
  assert.notEqual(next.pid, old.pid);
  const after = await table();
  assert.equal(after.some(row => row.pid === old.pid && row.birthMs === old.birthMs && !row.zombie), false,
    `SIGKILL takeover must collect the old process before a replacement can reply; ${JSON.stringify({
      spawnedAt: entry.spawnedAt, birthBefore: old.birthMs, after: after.find(row => row.pid === old.pid),
    })}; ${second.output()}`);
  const log = fs.readFileSync(path.join(f.root, 'data/server-log.jsonl'), 'utf8');
  assert.match(log, /worker.*pid=.*会话=.*收掉/);
  const data = path.join(f.root, 'data');
  const entries = fs.readdirSync(data).filter(name => /^window-processes-.*\.json$/.test(name))
    .flatMap(name => JSON.parse(fs.readFileSync(path.join(data, name), 'utf8')).entries);
  assert.equal(entries.filter(entry => entry.windowId === 'worker').length, 1,
    'the same window has exactly one registered writer');
});

test('a stale window ignoring TERM does not block another window completing a large turn', {
  skip: process.platform === 'win32', timeout: 80000,
}, async t => {
  const f = fixture(t);
  f.environment.WINDOW_PROCESS_IGNORE_TERM = '1';
  f.raw.push({ ...f.raw[0], id: 'other', displayName: 'Other' });
  const first = await f.launch();
  await first.call('send', 'worker', 'before crash');
  const old = await captureWindow(f, first, 'worker');
  await first.call('send', 'other', 'other before crash');
  const oldOther = await captureWindow(f, first, 'other');
  const originalFile = await first.call('manifest');
  const originalManifest = fs.readFileSync(originalFile, 'utf8');
  await killBackend(first);
  await cleanupIdentities([oldOther]);
  await until(async () => !(await table()).some(row => row.pid === oldOther.pid && !row.zombie), 'other old root exited');
  const second = await f.launch();
  const blocked = second.call('send', 'worker', 'wait for old').catch(error => ({ error: error.message }));
  const other = await second.call('send', 'other', 'complete during takeover');
  const response = await fetch(`http://127.0.0.1:${second.port}/healthz`);
  assert.equal(response.status, 200, 'HTTP responds during another window takeover');
  await response.json();
  const list = await table();
  assert.ok(other.text.length >= 200000, 'other window completed more than the pipe buffer');
  assert.ok(list.some(row => row.pid === old.pid && row.birthMs === old.birthMs && !row.zombie),
    'other window finished while the old TERM-ignoring window still ran');
  assert.equal(fs.readFileSync(originalFile, 'utf8'), originalManifest, 'another backend never rewrites a partly unresolved manifest');
  const otherStatus = await second.call('status', 'other');
  f.identities.push(...tree(list.find(row => row.pid === otherStatus.pid), list));
  const result = await blocked;
  assert.ok(result.text?.length >= 200000, result.error);
  await captureWindow(f, second, 'worker');
  await until(async () => !(await table()).some(row => row.pid === old.pid && !row.zombie), 'old process killed');
});
