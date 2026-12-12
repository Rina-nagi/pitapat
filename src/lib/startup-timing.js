'use strict';

// One backend start split into laps, from process start to listening. The summary rides
// on the server-start log line so a slow start says where its time went; before listening
// nothing else gets written, and a synchronous load cannot be sampled while it runs.
//   boot   — process start until start() is called (loading the code, entry checks)
//   config — loading config and seats
//   build  — wiring every service
//   listen — from wiring done until the socket listens
function createStartupTiming() {
  let last = performance.now();
  const laps = [['boot', last]];
  function lap(name, value) {
    const at = performance.now();
    laps.push([name, at - last]);
    last = at;
    return value;
  }
  function summary() {
    lap('listen');
    const rounded = laps.map(([name, ms]) => [name, Math.max(0, Math.round(ms))]);
    const total = rounded.reduce((sum, [, ms]) => sum + ms, 0);
    return `startup ${total} ms (${rounded.map(([name, ms]) => `${name} ${ms}`).join(' · ')})`;
  }
  return { lap, summary };
}

module.exports = { createStartupTiming };
