'use strict';

const BUSY_TIMEOUT_MS = 5000;

function configureConnection(db) {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA secure_delete = ON');
  db.exec('PRAGMA foreign_keys = ON');
}

module.exports = { configureConnection, BUSY_TIMEOUT_MS };
