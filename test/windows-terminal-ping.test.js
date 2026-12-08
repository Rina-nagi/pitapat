'use strict';

const test = require('node:test');
const windowsTerminalHarness = require('./windows-terminal-harness.cjs');

test('Windows terminal interrupts and closes a foreground ping', { skip: process.platform !== 'win32', timeout: 85000 }, async t => {
  await windowsTerminalHarness(t, 'ping');
});
