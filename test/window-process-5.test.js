'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixture, until, table, killBackend, captureWindow } = require('./window-process-fixture.cjs');

for (const action of ['stop', 'destroy']) {
  test(`${action} cancels the start owed by an unfinished takeover`, {
    skip: process.platform === 'win32', timeout: 60000,
  }, async t => {
    const f = fixture(t);
    f.environment.WINDOW_PROCESS_IGNORE_TERM = '1';
    const first = await f.launch();
    await first.call('send', 'worker', 'before crash');
    const old = await captureWindow(f, first, 'worker');
    const oldFile = await first.call('manifest');
    assert.ok(f.pids().some(row => row.pid === old.pid), 'positive control observes the first real CLI');
    await killBackend(first);
    const second = await f.launch();
    await second.call('wake');
    assert.equal((await second.call('status')).pid, null, 'start is owed, not spawned');
    await second.call(action);
    await until(async () => !(await table()).some(row => row.pid === old.pid && !row.zombie), 'old process is really gone');
    await until(() => !fs.existsSync(oldFile) && new RegExp(`pid=${old.pid} .*收掉`).test(second.output()),
      'takeover removes the old manifest and logs its completed collection');
    assert.equal((await second.call('status')).pid, null, `${action} must invalidate the owed start`);
    assert.equal(f.pids().length, 1, 'no second CLI was ever started');
  });
}

test('stopping a new backend during takeover retains the unfinished old manifest', {
  skip: process.platform === 'win32', timeout: 80000,
}, async t => {
  const f = fixture(t);
  f.environment.WINDOW_PROCESS_IGNORE_TERM = '1';
  const first = await f.launch();
  await first.call('send', 'worker', 'before crash');
  const old = await captureWindow(f, first, 'worker');
  const oldFile = await first.call('manifest');
  const original = fs.readFileSync(oldFile, 'utf8');
  await killBackend(first);
  const second = await f.launch();
  await second.call('wake');
  second.call('shutdown').catch(() => {});
  await second.exited;
  assert.ok((await table()).some(row => row.pid === old.pid && !row.zombie), 'old process is still unfinished');
  assert.equal(fs.readFileSync(oldFile, 'utf8'), original, 'unfinished predecessor manifest is not removed or rewritten');
  f.environment.WINDOW_PROCESS_IGNORE_TERM = '0';
  const third = await f.launch();
  const result = await third.call('send', 'worker', 'third backend resumes cleanup');
  assert.ok(result.text.length >= 200000);
  await captureWindow(f, third, 'worker');
  assert.equal((await table()).some(row => row.pid === old.pid && !row.zombie), false);
  assert.equal(fs.existsSync(oldFile), false);
});
