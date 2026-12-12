const test = require('node:test');
const assert = require('node:assert');
const { createStartupTiming } = require('../src/lib/startup-timing');

const SHAPE = /^startup (\d+) ms \(boot (\d+) · config (\d+) · build (\d+) · listen (\d+)\)$/;

function spin(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* hold the thread like a synchronous load does */ }
}

test('each lap hands its value through and times only its own stretch', () => {
  const timing = createStartupTiming();
  const config = { port: 0 };
  assert.equal(timing.lap('config', config), config);
  const built = timing.lap('build', (spin(40), 'ctx'));
  assert.equal(built, 'ctx');
  const match = timing.summary().match(SHAPE);
  assert.ok(match, 'summary has the five laps in order');
  const [total, boot, configMs, buildMs, listenMs] = match.slice(1).map(Number);
  assert.equal(total, boot + configMs + buildMs + listenMs, 'total is the sum of the rounded laps');
  assert.ok(buildMs >= 39, `the 40 ms spent building lands in build, got ${buildMs}`);
  assert.ok(configMs < 39 && listenMs < 39, 'the build stretch does not leak into its neighbours');
});

test('boot counts from process start, so it is never zero in a running process', () => {
  const timing = createStartupTiming();
  timing.lap('config');
  timing.lap('build');
  const match = timing.summary().match(SHAPE);
  assert.ok(match);
  assert.ok(Number(match[2]) > 0);
});
