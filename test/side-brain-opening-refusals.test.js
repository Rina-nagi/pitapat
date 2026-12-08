'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { windowBrain } = require('../src/lib/order-brain');
const contextWindowFor = require('../src/lib/context-window');
const PiLogin = require('../src/lib/PiLogin');
const { sideFixture, firstRound } = require('./side-brain-opening-fixture.cjs');

for (const reason of ['转写装不下', '读不到原会话', '换模型被拒']) {
  test(`收着但${reason}：明确沿用原模型，换模型阶段没有旧模型摘要`, async t => {
    const f = await sideFixture(t, { serviceDeps: { windowSize: () => reason === '转写装不下' ? 1 : 200000 } });
    if (reason === '读不到原会话') fs.writeFileSync(f.oldFile, 'not a conversation\n');
    const held = reason === '换模型被拒' ? f.manager.runtime('switcher') : null;
    const token = held?.beginSessionChange();
    t.after(() => held?.endSessionChange(token));
    const result = await f.open(f.selected);
    held?.endSessionChange(token);
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.body.brainIgnored, true);
    assert.match(result.body.hint, /沿用原来的 .*model-a/);
    assert.ok(result.body.hint.includes(reason), result.body.hint);
    if (held) assert.ok(result.body.hint.includes('agent is busy'), '带上原换模型口拒绝的原因');
    const first = await firstRound(f, f.original);
    assert.equal(first.sessionId, 'old-claude');
    assert.deepEqual(windowBrain(f.persisted()), f.original);
    assert.equal(f.events.some(row => row.carried === 'handoff' || row.carried === 'transcript_tail'), false);
  });
}

for (const changing of [false, true]) {
  test(`收窗跨家转写${changing ? '执行时容量变小' : '容量稳定对照'}：不跑旧摘要`, async t => {
    let reads = 0, narrowed = changing;
    const login = Object.create(PiLogin.prototype);
    login._context = async () => ({ runtime: { getModels: () => [{
      id: 'model-b', contextWindow: ++reads === 1 || !narrowed ? 200000 : 8192,
    }] } });
    const f = await sideFixture(t, { serviceDeps: { windowSize: cfg => contextWindowFor(cfg, login) } });
    fs.writeFileSync(f.oldFile, JSON.stringify({ type: 'user', uuid: 'old-message', parentUuid: null,
      message: { role: 'user', content: f.transcriptMarker + 'a'.repeat(80000) } }) + '\n');
    const selected = { runner: 'pi', provider: 'provider-a', model: 'model-b' };
    const result = await f.open(selected);
    assert.equal(result.status, 200, JSON.stringify(result));
    const oldRounds = f.received().filter(row => row.account === f.original.account);
    t.diagnostic(JSON.stringify({ changing, reads, result, oldRounds: oldRounds.map(row => ({
      model: row.model, account: row.account, sessionId: row.sessionId, text: row.text.slice(0, 180),
    })), events: f.events }));
    assert.equal(oldRounds.length, 0, '真正执行转写时也不能调用旧模型摘要');
    const first = await firstRound(f, changing ? f.original : selected);
    assert.deepEqual(windowBrain(f.persisted()), changing ? f.original : selected);
    if (changing) {
      assert.equal(result.body.brainIgnored, true);
      assert.match(result.body.hint, /沿用原来的 .*model-a.*转写装不下/);
      assert.equal(first.sessionId, 'old-claude');
      await f.until(() => f.manager.canReplace('switcher'), f.diagnostic);
      assert.equal(f.manager.runtime('switcher').sessionChangeActive, false);
      assert.equal((await f.sides.collect('switcher')).ok, true);
      assert.equal(f.persisted().side.collected, true);
      assert.equal(f.persisted().side.resume, 'fresh');
      narrowed = false;
      const beforeRetry = f.received().length;
      const retried = await f.open(selected);
      assert.equal(retried.status, 200, JSON.stringify(retried));
      assert.equal(retried.body.brainIgnored, undefined);
      const next = await firstRound({ ...f, received: () => f.received().slice(beforeRetry) }, selected);
      assert.ok(next.text.includes(f.marker), '新模型首轮读到真实收窗写成的交接');
      assert.deepEqual(windowBrain(f.persisted()), selected);
    } else {
      assert.equal(result.body.brainIgnored, undefined);
      assert.ok(fs.readFileSync(first.record, 'utf8').includes(f.transcriptMarker));
    }
  });
}

test('派单带不同模型进收着的分支仍409且不改配置、不跑模型', async t => {
  const f = await sideFixture(t);
  f.orders.set('APP-1', { id: 'APP-1', assignee: 'workspace', thread: 'line', brain: f.selected });
  const before = fs.readFileSync(f.agentsFile, 'utf8');
  const result = await f.openings.open({ workspaceId: 'workspace', topic: 'line', orderRefs: ['APP-1'] });
  assert.equal(result.status, 409, JSON.stringify(result));
  assert.equal(result.code, 'order_brain_conflict');
  assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), before);
  assert.equal(f.received().length, 0);
});

test('醒着且不同模型：明确brainIgnored且名册一字不动', async t => {
  const f = await sideFixture(t);
  await f.open();
  await firstRound(f, f.original);
  const before = fs.readFileSync(f.agentsFile, 'utf8');
  const result = await f.open(f.selected);
  assert.equal(result.body.existing, true);
  assert.equal(result.body.brainIgnored, true);
  assert.match(result.body.hint, /已经醒着，沿用原来的 .*；要换等它收起来以后再带着模型叫回/);
  assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), before);
  assert.equal(f.received().length, 1);
});
