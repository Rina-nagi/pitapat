'use strict';

process.parentPort.on('message', event => {
  if (event.data !== 'busy') return;
  process.parentPort.postMessage({ phase: 'busy' });
  const until = performance.now() + 3_000;
  while (performance.now() < until) Math.sqrt(performance.now());
  process.parentPort.postMessage({ phase: 'idle' });
});
process.parentPort.postMessage({ phase: 'ready' });
setInterval(() => {}, 1_000);
