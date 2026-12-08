'use strict';

const { test } = require('node:test');
const { checkFault } = require('./main-thread-stall-fixture.cjs');

for (const fault of ['frames', 'crash']) {
  test(`real node backend survives watchdog fault at ${fault}`, { timeout: fault === 'crash' ? 80000 : 40000 },
    t => checkFault(t, 'node', fault));
}
