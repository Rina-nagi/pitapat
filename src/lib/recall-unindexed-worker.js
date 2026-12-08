'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { configureConnection } = require('./db-connection');
const { recall, recallOpen } = require('./recall-query');
const readers = { recall, recallOpen };

function read({ dbPath, kind, query }) {
  const db = new DatabaseSync(dbPath);
  try {
    configureConnection(db);
    db.exec('BEGIN');
    try { return readers[kind](db, query); }
    finally { db.exec('ROLLBACK'); }
  } finally {
    db.close();
  }
}

try { parentPort.postMessage({ result: read(workerData) }); }
catch { parentPort.postMessage({ error: 'recall_unreadable' }); }
