'use strict';

const { test } = require('node:test');
const { checkLogFailure } = require('./main-thread-stall-fixture.cjs');
const launchUtility = require('./window-process-utility.cjs');

test('real Electron utility keeps serving and preserves samples when diagnostic retirement hits ENOSPC', {
  timeout: 60000, skip: process.platform === 'linux',
}, t => checkLogFailure(t, launchUtility, true));
