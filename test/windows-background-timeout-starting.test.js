const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

test('Windows background timeout before group publication collects the startup and leaves timed_out', { skip: process.platform !== 'win32' && 'native Windows startup timeout' }, async t => {
  await new WindowsCommandScenario(t).background('timeout', 'starting');
});
