'use strict';

const { test } = require('node:test');
const { checkRecovery } = require('./main-thread-stall-fixture.cjs');
const launchUtility = require('./window-process-utility.cjs');

test('killed Electron utility replays a native wait without a stack once across two restarts', {
  timeout: 80000, skip: process.platform === 'linux',
}, t => checkRecovery(t, launchUtility, 'native'));
