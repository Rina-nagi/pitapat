'use strict';

const test = require('node:test');
const windowsTerminalHarness = require('./windows-terminal-harness.cjs');

test('Windows terminal leaves its separately opened notepad running', { skip: process.platform !== 'win32', timeout: 85000 }, async t => {
  await windowsTerminalHarness(t, 'notepad');
});
