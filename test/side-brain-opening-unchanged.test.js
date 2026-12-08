'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { sideFixture, firstRound } = require('./side-brain-opening-fixture.cjs');

for (const awake of [false, true]) for (const hasBrain of [false, true]) {
  test(`${awake ? '醒着' : '收着'}×${hasBrain ? '同模型（只差effort）' : '无模型'}：完整回包保持不变`, async t => {
    const f = await sideFixture(t);
    if (awake) { await f.open(); await firstRound(f, f.original); }
    const result = await f.open(hasBrain ? { ...f.original, effort: 'high' } : null);
    const common = { ok: true, status: 200, id: 'switcher', workspace: 'workspace', thread: 'line',
      window: 'switcher', state: 'awake', ...f.original };
    assert.deepEqual(result, { status: 200, body: awake ? { ...common, existing: true,
      hint: '副窗 switcher 已经醒着，沿用这只，没有再送第一句话' }
      : { ...common, ranResume: true, resumed: true, mode: 'session',
        hint: '副窗 switcher 接回了，第一句话已经送进去' } });
    t.diagnostic(`完整回包 ${JSON.stringify(result)}`);
    assert.equal(f.persisted().effort, 'low');
    await firstRound(f, f.original);
  });
}

test('主agent令牌真实鉴权：没钥匙拒绝，不借server身份就能叫回新模型', async t => {
  const f = await sideFixture(t, { serviceDeps: { windowSize: () => 200000 } });
  const denied = await f.open(f.selected, 'invalid-token', 'main');
  assert.equal(denied.status, 401);
  assert.equal(f.received().length, 0);
  const token = f.scopedTokens.create('main');
  const result = await f.open(f.selected, token, 'main');
  assert.equal(result.status, 200, JSON.stringify(result));
  await firstRound(f, f.selected);
});
