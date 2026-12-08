'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { until } = require('./main-thread-stall-fixture.cjs');

function blockUntil(time) {
  while (Date.now() < time) Math.sqrt(Math.random());
}

test('a condition met before the deadline still passes when the poll wakes after it', async () => {
  const start = Date.now();
  let met = false;
  setTimeout(() => { met = true; blockUntil(start + 200); }, 10);
  const value = await until(() => met && 'met', 'late wake', 100);
  assert.equal(value, 'met');
  assert.ok(Date.now() - start >= 200, 'the poll really woke after the deadline');
});

test('a condition that never holds fails at the deadline with the label and last value', async () => {
  const start = Date.now();
  await assert.rejects(until(() => null, 'never', 60), /timed out waiting for never; last=null/);
  assert.ok(Date.now() - start >= 60);
});
