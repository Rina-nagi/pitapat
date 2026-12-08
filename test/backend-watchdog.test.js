'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const BackendWatchdog = require('../desktop/main/BackendWatchdog');

function fixture({ answers = [], probeDelayMs = 5000 } = {}) {
  let monotonic = 0;
  let wall = Date.parse('2026-10-28T00:00:00.000Z');
  let nextTimer = 1;
  const timers = new Map();
  const incidents = [];
  let aborts = 0;
  const setTimer = (callback, delay) => {
    const id = nextTimer++;
    const handle = { id, at: monotonic + delay, callback, unref() {} };
    timers.set(id, handle);
    return handle;
  };
  const clearTimer = (handle) => timers.delete(handle?.id);
  const probe = (signal) => {
    const answer = answers.length ? answers.shift() : 'error';
    if (answer === 'http') return Promise.resolve({ status: 503 });
    if (answer === 'hang') {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborts += 1;
          reject(new Error('aborted'));
        }, { once: true });
      });
    }
    return Promise.reject(new Error('offline'));
  };
  const watchdog = new BackendWatchdog({
    probe, onStuck: incident => incidents.push(incident),
    now: () => monotonic, wallNow: () => wall, setTimer, clearTimer, probeDelayMs,
  });
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  const advance = async (ms, wallMs = ms) => {
    const target = monotonic + ms;
    const wallTarget = wall + wallMs;
    while (true) {
      const due = [...timers.values()].filter(timer => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      const span = target === monotonic ? 0 : (due.at - monotonic) / (target - monotonic);
      wall += Math.max(0, Math.round((wallTarget - wall) * span));
      monotonic = due.at;
      timers.delete(due.id);
      due.callback();
      await flush();
    }
    monotonic = target;
    wall = wallTarget;
    await flush();
  };
  return {
    watchdog, incidents, advance,
    jumpWall(ms) { wall += ms; },
    activeTimers: () => timers.size,
    aborts: () => aborts,
  };
}

test('an HTTP response at 59 seconds clears every earlier miss', async () => {
  const state = fixture({
    answers: [...Array(59).fill('error'), 'http', 'error'],
    probeDelayMs: 1000,
  });
  state.watchdog.start();
  await state.advance(60_000);
  assert.equal(state.incidents.length, 0);
  await state.advance(59_000);
  assert.equal(state.incidents.length, 0);
  await state.advance(1_000);
  assert.equal(state.incidents.length, 1);
});

test('wall-clock sleep cannot turn 50 monotonic seconds into a stuck backend', async () => {
  const state = fixture();
  state.watchdog.start();
  await state.advance(50_000);
  state.jumpWall(10 * 60 * 1000);
  await state.advance(5_000);
  assert.equal(state.incidents.length, 0);
});

test('sixty seconds with only three missed probes does not fire', async () => {
  const state = fixture({ probeDelayMs: 30_000 });
  state.watchdog.start();
  await state.advance(60_000);
  assert.equal(state.incidents.length, 0);
  await state.advance(30_000);
  assert.equal(state.incidents.length, 1);
});

test('hanging requests fire at the sixtieth monotonic second and only once', async () => {
  const state = fixture({ answers: Array(10).fill('hang') });
  state.watchdog.start();
  await state.advance(60_000);
  assert.equal(state.incidents.length, 1);
  assert.equal(state.incidents[0].stuckForMs, 60_000);
  assert.equal(state.incidents[0].failures >= 4, true);
  await state.advance(120_000);
  assert.equal(state.incidents.length, 1);
  assert.equal(state.activeTimers(), 0);
});

test('stop at 59 seconds cancels the pending generation and its in-flight probe', async () => {
  const state = fixture({ answers: [...Array(11).fill('error'), 'hang'] });
  state.watchdog.start();
  await state.advance(59_000);
  state.watchdog.stop();
  assert.equal(state.aborts(), 1);
  await state.advance(20_000);
  assert.equal(state.aborts(), 1);
  assert.equal(state.incidents.length, 0);
  assert.equal(state.activeTimers(), 0);
});

test('a new backend starts with no failures from the previous backend', async () => {
  const state = fixture();
  state.watchdog.start();
  await state.advance(55_000);
  state.watchdog.stop();
  state.watchdog.start();
  await state.advance(10_000);
  assert.equal(state.incidents.length, 0);
});
