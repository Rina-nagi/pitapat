const test = require('node:test');
const assert = require('node:assert');
const OutputSpeed = require('../src/lib/output-speed');

test('speed sums tokens over seconds of the counted steps, rounded to one decimal', () => {
  const speed = new OutputSpeed();
  assert.equal(speed.speed(), null);
  assert.deepEqual(speed.step({ ms: 2000, tokens: 100, model: 'm' }), { tokensPerSecond: 50, steps: 1 });
  assert.deepEqual(speed.step({ ms: 1000, tokens: 50, model: 'm' }), { tokensPerSecond: 50, steps: 2 });
  assert.deepEqual(speed.speed(), { tokensPerSecond: 50, steps: 2 });
  // 100 / 3000ms = 33.33… → 33.3
  assert.deepEqual(new OutputSpeed().step({ ms: 3000, tokens: 100, model: 'm' }),
    { tokensPerSecond: 33.3, steps: 1 });
});

test('a step is not counted without a start, without positive output, or under 0.5s', () => {
  for (const step of [
    { ms: null, tokens: 100, model: 'm' },   // no content block ever arrived
    { ms: 2000, tokens: 0, model: 'm' },
    { ms: 2000, tokens: null, model: 'm' },
    { ms: 499, tokens: 100, model: 'm' },
  ]) {
    const speed = new OutputSpeed();
    assert.equal(speed.step(step), null, JSON.stringify(step));
    assert.equal(speed.speed(), null);
  }
  // …but an errored/interrupted call still counts — it recorded a usage row too.
  const speed = new OutputSpeed();
  assert.deepEqual(speed.step({ ms: 1000, tokens: 10, model: 'm' }), { tokensPerSecond: 10, steps: 1 });
});

test('only the latest 20 counted steps go into the sum', () => {
  const speed = new OutputSpeed();
  let last;
  for (let i = 0; i < 21; i++) last = speed.step({ ms: 1000, tokens: 10, model: 'm' });
  // Step 1 fell off: (20 × 10) / (20 × 1s) = 10.0 over 20 steps.
  assert.deepEqual(last, { tokensPerSecond: 10, steps: 20 });
  assert.equal(speed.speed().steps, 20);
});

test('a different model starts the window over; an uncounted step never poisons it', () => {
  const speed = new OutputSpeed();
  speed.step({ ms: 1000, tokens: 10, model: 'a' });
  // A step that is not counted does not touch the previous-model comparison.
  speed.step({ ms: null, tokens: 10, model: 'b' });
  assert.deepEqual(speed.speed(), { tokensPerSecond: 10, steps: 1 });
  // A counted step on another model empties what came before.
  assert.deepEqual(speed.step({ ms: 2000, tokens: 30, model: 'b' }), { tokensPerSecond: 15, steps: 1 });
  // null counts as its own model: a step whose row names none is a change too.
  assert.deepEqual(speed.step({ ms: 2000, tokens: 30, model: null }), { tokensPerSecond: 15, steps: 1 });
});
