const test = require('node:test');
const appPiWindow = require('./pi-window-http-fixture.cjs');

test('App Pi HTTP login, chat, compaction and inherited PATH', t => appPiWindow(t, async window => {
  await window.compact();
  await window.recall();
  await window.compactCommand();
}));
