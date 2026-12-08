const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

for (const phase of ['shell-exited']) {
  test(`Windows background output limit collects native descendants while ${phase}`, { skip: process.platform !== 'win32' && 'native Windows output limit' }, async t => {
    await new WindowsCommandScenario(t).background('output', phase);
  });
}
