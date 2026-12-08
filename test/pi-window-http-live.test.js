const test = require('node:test');
const appPiWindow = require('./pi-window-http-fixture.cjs');

test('App Pi HTTP login, chat and native rotation', t => appPiWindow(t, async window => {
  await window.rotate();
}));
