'use strict';

const assert = require('node:assert/strict');
const { parentPort, workerData } = require('node:worker_threads');
const { MessageRetentionStore } = require('../../src/lib/MessageRetentionStore');
const control = new Int32Array(workerData.control);
const apply = MessageRetentionStore.prototype.applyChanges;
const commit = MessageRetentionStore.prototype.commitBatch;
const read = MessageRetentionStore.prototype.readBatch;
let held = false;

if (workerData.mode === 'committed-unknown') {
  const post = parentPort.postMessage.bind(parentPort);
  parentPort.postMessage = () => post({ type: 'complete', changed: 'bad reply' });
  MessageRetentionStore.prototype.readBatch = function (...args) {
    return Atomics.load(control, 4) ? [] : read.apply(this, args);
  };
}

if (workerData.mode === 'unknown') {
  parentPort.postMessage({ type: 'complete', changed: 'not a count', private: 'private正文/path' });
} else {
  MessageRetentionStore.prototype.applyChanges = function (changes) {
    assert.equal(this.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(this.db.prepare('PRAGMA secure_delete').get().secure_delete, 1);
    const result = apply.call(this, changes);
    if (!held && ['hold', 'throw', 'crash', 'locked-write'].includes(workerData.mode)) {
      held = true;
      Atomics.store(control, 0, 1);
      if (workerData.reportReady) parentPort.postMessage({ type: 'test-held' });
      if (workerData.mode === 'throw') throw new Error('private正文/path');
      if (workerData.mode === 'crash') process.exit(2);
      if (workerData.mode === 'locked-write') {
        Atomics.wait(control, 2, 0, 10000);
        Atomics.wait(control, 3, 0, 150);
      } else Atomics.wait(control, 1, 0, 10000);
    }
    return result;
  };
  MessageRetentionStore.prototype.commitBatch = function (batch) {
    const result = commit.call(this, batch);
    const count = Atomics.add(control, 4, 1) + 1;
    if (workerData.mode === 'checkpoint' && count === 1) {
      Atomics.store(control, 0, 1);
      Atomics.wait(control, 1, 0, 10000);
    }
    return result;
  };
  require('../../src/lib/message-retention-worker');
}
