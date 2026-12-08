'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, lines, captured, until } = require('./main-thread-stall-fixture.cjs');
const { HEARTBEAT_MS, StallPolicy, stalledFor } = require('../src/lib/main-thread-stall-policy');

const threshold = 3000;
const upperBound = threshold + 2 * HEARTBEAT_MS;

test('eligibility discounts heartbeat phase and cooldown starts after delayed capture completes', () => {
  const policy = new StallPolicy();
  const eligibleAt = threshold + HEARTBEAT_MS;
  assert.equal(stalledFor(eligibleAt - 1, 0), threshold - 1);
  assert.equal(policy.begin(eligibleAt - 1, 0), false);
  assert.equal(policy.begin(eligibleAt, 0), true);
  policy.complete(55000);
  assert.equal(policy.begin(63250, 60000), false);
  assert.equal(policy.begin(114999, 111749), false);
  assert.equal(policy.begin(115000, 111750), true);
  policy.complete(115000);
  assert.equal(policy.begin(200000, 111750), false);
});

test('one stall is captured once, short stalls stay quiet and nearby stalls are throttled', { timeout: 40000 }, async t => {
  const f = fixture(t);
  const backend = await f.launch();
  await backend.stall('stream', 1000);
  assert.equal((await lines(backend)).length, 0);
  assert.equal(f.trace().length, 0);
  const short = await backend.stall('phased', 2900);
  assert.ok(short.blockedMs >= 2900 && short.blockedMs < threshold, JSON.stringify(short));
  assert.equal((await lines(backend)).length, 0);
  assert.equal(f.trace().length, 0, JSON.stringify(f.trace()));
  t.diagnostic(JSON.stringify(short));
  const longMs = 4000;
  assert.ok(longMs >= upperBound);
  await backend.stall('stream', longMs);
  const rows = await captured(f, backend);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].level, 'warn');
  assert.match(rows[0].text, /busyHandlerForStreamRead.*test\/fixtures\/main-thread-stall-backend.cjs:\d+/);
  await backend.health();
  await until(() => f.record() === null, 'first capture acknowledged');
  await backend.stall('stream', longMs);
  assert.equal((await lines(backend)).length, 1);
  assert.equal(f.trace().filter(row => row.method === 'Debugger.pause').length, 1);
});

test('debugging disables the watchdog and normal shutdown does not wait for its timer', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const backend = await f.launch({ debugging: true });
  await backend.stall('stream', 3500);
  assert.equal(await backend.call('workers'), 0);
  assert.equal((await lines(backend)).length, 0);
  assert.equal(f.trace().length, 0);
  await backend.health();
  await backend.stop();
});
