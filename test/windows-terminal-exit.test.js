'use strict';

const test = require('node:test');
const windowsTerminalHarness = require('./windows-terminal-harness.cjs');

test('Windows terminal releases its console host when the shell exits', { skip: process.platform !== 'win32', timeout: 85000 }, async t => {
  await windowsTerminalHarness(t, 'exit');
});
