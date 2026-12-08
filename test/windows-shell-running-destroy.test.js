const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

for (const action of ['destroy']) {
  test(`Windows ! ${action} collects a live native parent and ordinary and detached native children`, { skip: process.platform !== 'win32' && 'native Windows running lifecycle' }, async t => {
    await new WindowsCommandScenario(t).shell(action, 'running');
  });
}
