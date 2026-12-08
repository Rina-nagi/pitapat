'use strict';

const { isMainThread, workerData } = require('node:worker_threads');
if (!isMainThread && workerData?.gate) {
  const { DatabaseSync } = require('node:sqlite');
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    if (sql.includes('sqlite_master')) {
      const gate = new Int32Array(workerData.gate);
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      Atomics.wait(gate, 1, 0);
    }
    return prepare.call(this, sql, ...args);
  };
}
