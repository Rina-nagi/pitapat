'use strict';

const { test } = require('node:test');
const { checkFault } = require('./main-thread-stall-fixture.cjs');
const launchUtility = require('./window-process-utility.cjs');

for (const fault of ['paused', 'frames']) {
  test(`real Electron utility survives watchdog fault at ${fault}`, {
    timeout: 30000, skip: process.platform === 'linux',
  }, t => checkFault(t, launchUtility, fault));
}
