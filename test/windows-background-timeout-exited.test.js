const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

test('Windows background timeout collects native descendants after the shell exits', { skip: process.platform !== 'win32' && 'native Windows exited-shell timeout' }, async t => {
  await new WindowsCommandScenario(t).background('timeout', 'shell-exited');
});
