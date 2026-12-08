'use strict';

const { test } = require('node:test');
const { checkFault } = require('./main-thread-stall-fixture.cjs');

for (const fault of ['paused', 'Debugger.resume', 'Debugger.disable']) {
  test(`real node backend survives watchdog fault at ${fault}`, { timeout: 40000 },
    t => checkFault(t, 'node', fault));
}
