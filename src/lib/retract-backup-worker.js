'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const wipeBackups = require('./retract-backup-wipe');

parentPort.postMessage(wipeBackups(workerData.dbPath, workerData.item, workerData.removeAll));
