'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { setImmediate: nextBatch } = require('node:timers/promises');
const { configureConnection } = require('./db-connection');
const { MessageRetentionStore, RETENTION_MS } = require('./MessageRetentionStore');

async function retainMessages({ dbPath, now, batchSize }) {
  const started = performance.now();
  const db = new DatabaseSync(dbPath);
  try {
    configureConnection(db);
    const store = new MessageRetentionStore(db);
    const progress = store.progress();
    let lastId = progress.lastId;
    let changed = 0, bytes = 0, maxBatchMs = 0;
    for (;;) {
      const batchStarted = performance.now();
      const rows = store.readBatch(lastId, batchSize);
      if (!rows.length) break;
      const batch = store.prepareBatch(rows, lastId, now - RETENTION_MS);
      if (batch.lastId !== lastId) {
        const result = store.commitBatch(batch);
        changed += result.changed;
        bytes += result.bytes;
        lastId = batch.lastId;
      }
      maxBatchMs = Math.max(maxBatchMs, performance.now() - batchStarted);
      if (batch.stopped || rows.length < batchSize) break;
      await nextBatch();
    }
    return { type: 'complete', changed, bytes, elapsedMs: performance.now() - started,
      maxBatchMs, progressReset: progress.reset };
  } finally {
    db.close();
  }
}

if (parentPort) {
  retainMessages(workerData).then(
    result => parentPort.postMessage(result),
    error => parentPort.postMessage({ type: 'failed', reason: (error.errcode & 0xff) === 5 ? 'locked' : 'failed' }),
  );
}

module.exports = { retainMessages };
