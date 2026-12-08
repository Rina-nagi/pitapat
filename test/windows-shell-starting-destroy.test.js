const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

for (const action of ['destroy']) {
  test(`Windows ! ${action} while group identity is still unpublished collects the command`, { skip: process.platform !== 'win32' && 'native Windows startup lifecycle' }, async t => {
    await new WindowsCommandScenario(t).shell(action, 'starting');
  });
}
