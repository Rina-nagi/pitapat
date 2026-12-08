'use strict';

const { test, assert } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

test('旧家清单缺homeDevice：不取不送、照本机起并说一行，不回退地址', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '缺身份前的本机');
  const before = await f.status();
  await f.set('AGENTS.md', '缺身份回包不能取');
  f.local('USER.md', '缺身份时不能送');
  const list = f.mouseFiles.list.bind(f.mouseFiles);
  const oldHome = t.mock.method(f.mouseFiles, 'list', async mouse => {
    const reply = await list(mouse);
    delete reply.homeDevice;
    return reply;
  });
  assert.equal((await f.wake(0)).agents, '缺身份前的本机');
  const status = await f.status();
  assert.equal(status.error, 'invalid_home_files');
  assert.equal(status.lastSyncedAt, before.lastSyncedAt);
  assert.equal((await f.get('USER.md')).content, null);
  assert.equal(f.flows.filter(value => value.showInConversation && value.text.startsWith('家连不上')).length, 1);
  await f.stop(0); oldHome.mock.restore();
  assert.equal((await f.wake(0)).agents, '缺身份回包不能取');
  assert.equal(Buffer.from((await f.get('USER.md')).content, 'base64').toString(), '缺身份时不能送');
});
