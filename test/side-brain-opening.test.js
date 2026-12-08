'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { windowBrain } = require('../src/lib/order-brain');
const { sideFixture, firstRound } = require('./side-brain-opening-fixture.cjs');

for (const kind of ['continued', 'fresh', 'transcript', 'cross-runner']) {
  test(`收着的副窗 ${kind}：第一轮在选定模型的会话，换模型阶段旧模型零轮`, async t => {
    const f = await sideFixture(t, { resume: kind === 'fresh' ? 'fresh' : 'session',
      serviceDeps: { windowSize: () => 200000 } });
    const selected = kind === 'continued' ? { ...f.original, model: 'model-b' }
      : kind === 'cross-runner' ? { runner: 'pi', provider: 'provider-a', model: 'model-b' } : f.selected;
    if (kind === 'fresh') {
      const directory = washDirectories(f.dir, 'switcher').handoff;
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'collected.md'), f.marker);
    }
    const token = f.scopedTokens.create('main');
    const result = kind === 'cross-runner' ? await f.open(selected) : await f.open(selected, token, 'main');
    assert.equal(result.status, 200, JSON.stringify(result));
    const first = await firstRound(f, selected);
    for (const key of ['runner', 'provider', 'model', 'account']) assert.equal(result.body[key], selected[key]);
    assert.equal(result.body.brainIgnored, undefined);
    assert.match(result.body.hint, /换成 .* 接回/);
    if (kind === 'continued') assert.equal(first.sessionId, 'old-claude');
    else assert.notEqual(first.sessionId, 'old-claude');
    if (kind === 'fresh') assert.ok(first.text.includes(f.marker), '新会话读收窗时的交接');
    if (kind === 'transcript' || kind === 'cross-runner') {
      assert.ok(fs.readFileSync(first.record, 'utf8').includes(f.transcriptMarker));
    }
    assert.deepEqual(windowBrain(f.persisted()), selected, '权威名册重新读回选中的模型');
    assert.equal(f.persisted().effort, 'low', '没带effort保留原窗的');
    assert.equal(f.persisted().permissions, 'ask');
  });
}

test('带effort和permissions：按请求设置，第一轮仍是新模型', async t => {
  const f = await sideFixture(t);
  const selected = { ...f.original, model: 'model-b', effort: 'high', permissions: 'never' };
  const result = await f.open(selected);
  assert.equal(result.status, 200, JSON.stringify(result));
  await firstRound(f, selected);
  assert.equal(f.persisted().effort, 'high');
  assert.equal(f.persisted().permissions, 'never');
});
