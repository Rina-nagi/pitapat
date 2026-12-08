'use strict';

const { isMainThread, workerData } = require('node:worker_threads');
if (!isMainThread && workerData?.dbPath && Object.hasOwn(workerData, 'removeAll')) {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.dirname(workerData.dbPath);
  if (fs.existsSync(path.join(dir, 'hold-retract-worker'))) {
    const { DatabaseSync } = require('node:sqlite');
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql, ...args) {
      if (sql.includes('sqlite_master')) {
        fs.writeFileSync(path.join(dir, 'retract-worker-entered'), 'held');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      return prepare.call(this, sql, ...args);
    };
  }
}
