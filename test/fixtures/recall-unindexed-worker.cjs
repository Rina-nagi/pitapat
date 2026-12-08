'use strict';

const { parentPort, workerData } = require('node:worker_threads');

function wait(buffer) {
  if (!buffer) return;
  const gate = new Int32Array(buffer);
  Atomics.add(gate, 1, 1);
  Atomics.wait(gate, 0, 0, 10000);
}

if (workerData.exitBeforeResult) process.exit(1);
wait(workerData.recallGate);
if (workerData.recallError) parentPort.postMessage({ error: 'recall_unreadable' });
else require('../../src/lib/recall-unindexed-worker');
wait(workerData.recallExitGate);
