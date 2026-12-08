'use strict';

const { workerData, parentPort } = require('node:worker_threads');
const { capture } = require('./main-thread-stall-capture');
const { StallRecord } = require('./main-thread-stall-record');
const { HEARTBEAT_MS, stalledFor, StallPolicy } = require('./main-thread-stall-policy');

const beat = new BigInt64Array(workerData.heartbeat);
const store = new StallRecord(workerData.directory);
let current = null;
let taking = false;
let stopped = false;
const policy = new StallPolicy();

function stop() {
  stopped = true;
  clearInterval(timer);
  if (!taking) parentPort.close();
}

function reportError(error) {
  parentPort.postMessage({ error: error.message });
  stop();
}

async function take(now, heartbeat) {
  taking = true;
  current = { id: `${process.pid}-${now}`, pid: process.pid, startedAt: new Date(heartbeat + HEARTBEAT_MS).toISOString(),
    observedAt: now, lagMs: stalledFor(now, heartbeat) };
  try {
    store.write(current);
    try { Object.assign(current, await capture()); }
    catch (error) { current.error = error.message; }
    current.lagMs = Math.max(current.lagMs, stalledFor(Date.now(), heartbeat));
    store.write(current);
    parentPort.postMessage({ record: current });
  } catch (error) { reportError(error); }
  finally { policy.complete(Date.now()); taking = false; if (stopped) parentPort.close(); }
}

const timer = setInterval(() => {
  const now = Date.now();
  const heartbeat = Number(Atomics.load(beat, 0));
  try {
    if (taking && current && now - current.observedAt >= 1000) {
      current.observedAt = now;
      current.lagMs = Math.max(current.lagMs, stalledFor(now, heartbeat));
      store.write(current);
    }
    if (!taking && !current && policy.begin(now, heartbeat)) void take(now, heartbeat);
  } catch (error) { reportError(error); }
}, HEARTBEAT_MS);

parentPort.on('message', message => {
  if (message.stop) { stop(); return; }
  if (message.ack !== current?.id) return;
  try { store.remove(message.ack); current = null; }
  catch (error) { reportError(error); }
});
