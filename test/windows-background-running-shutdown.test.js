const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

for (const action of ['shutdown']) {
  test(`Windows background ${action} collects a live native parent and ordinary and detached native children`, { skip: process.platform !== 'win32' && 'native Windows running lifecycle' }, async t => {
    await new WindowsCommandScenario(t).background(action, 'running');
  });
}
