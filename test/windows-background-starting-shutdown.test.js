const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

for (const action of ['shutdown']) {
  test(`Windows background ${action} while group identity is still unpublished leaves no process or ledger entry`, { skip: process.platform !== 'win32' && 'native Windows startup lifecycle' }, async t => {
    await new WindowsCommandScenario(t).background(action, 'starting');
  });
}
