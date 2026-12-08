'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { configureConnection } = require('./db-connection');
const { progress, backfillBatch, disable } = require('./message-search-index');
const { search, candidates } = require('./message-search-query');
const { recall, recallOpen } = require('./recall-query');
const readers = { search, candidates, recall, recallOpen };

let stopped = false;

function unavailable(db) {
  stopped = true;
  disable(db);
  db.close();
  parentPort.postMessage({ type: 'unavailable' });
  parentPort.close();
}

function serve() {
  const db = new DatabaseSync(workerData.dbPath);
  configureConnection(db);
  try { progress(db); }
  catch { unavailable(db); return; }
  parentPort.on('message', ({ id, kind, query }) => {
    if (stopped) return;
    db.exec('BEGIN');
    try {
      const result = readers[kind](db, query);
      db.exec('COMMIT');
      parentPort.postMessage({ id, result });
    } catch (error) {
      db.exec('ROLLBACK');
      if (['invalid_before', 'recall_unreadable'].includes(error.code)) parentPort.postMessage({ id, error: error.code });
      else unavailable(db);
    }
  });
  parentPort.postMessage({ type: 'ready' });
  const next = () => {
    if (stopped) return;
    try { if (backfillBatch(db)) setImmediate(next); }
    catch { unavailable(db); }
  };
  setImmediate(next);
}

try { serve(); }
catch { parentPort.postMessage({ type: 'unavailable' }); parentPort.close(); }
