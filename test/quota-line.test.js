'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { overLine, lastReset } = require('../src/lib/quota-line');

const NOW = Date.parse('2026-11-11T00:00:00Z');
const at = minutes => new Date(NOW + minutes * 60_000).toISOString();
const reading = (...windows) => ({ billing: 'subscription',
  windows: windows.map(([minutes, usedPercent, resetIn]) => ({ minutes, usedPercent, resetsAt: at(resetIn) })) });

test('each brain counts its own windows: all of them, only the weekly one, or the only one', () => {
  const short = reading([300, 96, 60], [10080, 30, 600]);
  assert.deepEqual(overLine(short, 95, 'all', NOW).map(row => row.minutes), [300]);
  assert.deepEqual(overLine(short, 95, 'weekly', NOW), [], 'a five-hour line never counts for a weekly brain');
  assert.deepEqual(overLine(reading([10080, 96, 600]), 95, 'weekly', NOW).map(row => row.minutes), [10080]);
  assert.deepEqual(overLine(reading([43200, 96, 600]), 95, 'monthly', NOW).map(row => row.minutes), [43200]);
  assert.deepEqual(overLine(reading([300, 96, 60], [43200, 96, 600]), 95, 'monthly', NOW), [],
    'a single-window brain reporting two windows has no answer');
  assert.deepEqual(overLine(reading([300, 96, 60], [10080, 97, 600]), 95, 'all', NOW).map(row => row.minutes), [300, 10080]);
});

test('a window is over the line only at or above the line, before its own reset, on a subscription', () => {
  assert.deepEqual(overLine(reading([300, 94.9, 60]), 95, 'all', NOW), []);
  assert.equal(overLine(reading([300, 95, 60]), 95, 'all', NOW).length, 1);
  assert.deepEqual(overLine(reading([300, 99, 0]), 95, 'all', NOW), [], 'a window whose reset has come is cleared');
  assert.deepEqual(overLine({ ...reading([300, 99, 60]), billing: 'metered' }, 95, 'all', NOW), []);
  assert.deepEqual(overLine(reading([300, 99, 60]), 95, undefined, NOW), []);
  assert.deepEqual(overLine({ billing: 'subscription' }, 95, 'all', NOW), []);
});

test('the return waits for the latest reset whatever order the windows come in', () => {
  const rows = reading([300, 96, 600], [10080, 97, 60], [300, 99, 300]).windows;
  assert.equal(lastReset(rows), at(600));
  assert.equal(lastReset([...rows].reverse()), at(600));
});

test('a Fable window never counts toward the line, however full it is', () => {
  const fable = { minutes: 10080, usedPercent: 100, resetsAt: at(600), model: 'fable' };
  const shared = reading([300, 10, 60], [10080, 10, 600]);
  const withFable = { ...shared, windows: [...shared.windows, fable] };
  assert.deepEqual(overLine(withFable, 95, 'all', NOW), [], 'a full Fable window does not swap a brain that counts every window');
  assert.deepEqual(overLine(withFable, 95, 'weekly', NOW), [], 'nor one that counts the weekly window');
  const single = reading([43200, 96, 600]);
  assert.deepEqual(overLine({ ...single, windows: [...single.windows, fable] }, 95, 'monthly', NOW).map(row => row.minutes), [43200],
    'nor does it turn a single-window brain into a two-window one');
  assert.deepEqual(overLine({ ...shared, windows: [{ ...shared.windows[0], usedPercent: 96 }, shared.windows[1], fable] }, 95, 'all', NOW)
    .map(row => row.minutes), [300], 'the shared windows still count beside it');
});
