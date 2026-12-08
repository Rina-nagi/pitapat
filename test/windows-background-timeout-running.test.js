const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

test('Windows background timeout collects the running native tree and leaves timed_out', { skip: process.platform !== 'win32' && 'native Windows running timeout' }, async t => {
  await new WindowsCommandScenario(t).background('timeout', 'running');
});
