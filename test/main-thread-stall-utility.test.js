'use strict';

const { test } = require('node:test');
const { checkStack } = require('./main-thread-stall-fixture.cjs');
const launchUtility = require('./window-process-utility.cjs');

for (const action of ['stream', 'native']) {
  test(`real Electron utility backend captures ${action} and resumes`, {
    timeout: 30000, skip: process.platform === 'linux',
  }, t => checkStack(t, launchUtility, action));
}
