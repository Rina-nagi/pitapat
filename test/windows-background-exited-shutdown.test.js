const test = require('node:test');
const WindowsCommandScenario = require('./WindowsCommandScenario');

for (const action of ['shutdown']) {
  test(`Windows background ${action} collects native descendants holding output after the shell exits`, { skip: process.platform !== 'win32' && 'native Windows exited-shell lifecycle' }, async t => {
    await new WindowsCommandScenario(t).background(action, 'shell-exited');
  });
}
