const test = require('node:test');
const { runRotation } = require('./pi-window-http-entries-fixture.cjs');

test('App Pi HTTP work-companion rotation saves two fork entries without putting them in the opening', async t => {
  await runRotation(t, 'work-companion');
});
