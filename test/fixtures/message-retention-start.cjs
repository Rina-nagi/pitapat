'use strict';

const path = require('node:path');
const workerThreads = require('node:worker_threads');
const { DatabaseMaintenance } = require('../../src/lib/db-maintenance');
const schedule = DatabaseMaintenance.prototype.schedule;
DatabaseMaintenance.prototype.schedule = function (delay) {
  return schedule.call(this, delay === undefined ? 0 : delay);
};

if (workerThreads.isMainThread && process.env.RETENTION_FIXTURE_HOLD === '1') {
  const NativeWorker = workerThreads.Worker;
  workerThreads.Worker = function (file, options) {
    if (path.basename(file) !== 'message-retention-worker.js') return new NativeWorker(file, options);
    const worker = new NativeWorker(path.join(__dirname, 'message-retention-worker.cjs'), {
      ...options, workerData: { ...options.workerData, mode: 'hold', reportReady: true,
        control: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 5) },
    });
    worker.on('message', result => {
      if (result.type === 'test-held') process.stdout.write('RETENTION-HELD\n');
    });
    return worker;
  };
}
