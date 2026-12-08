'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { resumeForMessage, sendResumeRound, withOpening } = require('../src/lib/resume-round');
const { sideFixture, firstRound } = require('./side-brain-opening-fixture.cjs');

for (const channel of ['界面', '家桥']) {
  test(`换模型途中${channel}叫回：等同一占位，开场一次并进入新会话`, async t => {
    let entered, release;
    const atSize = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const f = await sideFixture(t, { serviceDeps: { windowSize: async () => {
      entered(); await gate; return 200000;
    } } });
    t.after(release);
    const changing = f.open(f.selected);
    await atSize;
    assert.equal(f.received().length, 0);
    let joined;
    const atResume = new Promise(resolve => { joined = resolve; });
    const method = channel === '界面' ? 'resume' : 'prepare';
    const original = f.sides[method];
    t.mock.method(f.sides, method, (...args) => { const result = original(...args); joined(); return result; });
    const competing = channel === '界面' ? f.api('/api/side-windows/switcher/resume', {})
      : resumeForMessage(f.sides, { id: 'switcher', side: f.manager.get('switcher').side });
    await atResume;
    assert.equal(f.received().length, 0, '并发口还在等换模型，不偷跑旧模型');
    release();
    const [changed, resumed] = await Promise.all([changing, competing]);
    assert.equal(changed.status, 200, JSON.stringify(changed));
    assert.equal(channel === '界面' ? resumed.body.resuming : resumed.ranResume === false, true);
    const first = await firstRound(f, f.selected);
    assert.notEqual(first.sessionId, 'old-claude');
    assert.ok(fs.readFileSync(first.record, 'utf8').includes(f.transcriptMarker));
    if (channel === '家桥') {
      await sendResumeRound(f.manager, f.manager.get('switcher'), withOpening(resumed.opening, 'BRIDGE-FOLLOW-UP'),
        { caller: 'group:bridge', showReply: true });
      assert.equal(f.received().length, 2);
      assert.equal(f.received()[1].text, 'BRIDGE-FOLLOW-UP', '搭上的家桥消息不重复开场');
    }
  });
}

test('正被别处接回时不换，回明白原因，开场不重复', async t => {
  const f = await sideFixture(t);
  let entered, release;
  const enteredRead = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const read = f.sides.threads.getThread;
  t.mock.method(f.sides.threads, 'getThread', async (...args) => {
    if (args[0] === 'parked') { entered(); await gate; }
    return read(...args);
  });
  t.after(release);
  const existingResume = f.sides.resume({ id: 'switcher' });
  await enteredRead;
  let joined;
  const atResume = new Promise(resolve => { joined = resolve; });
  const original = f.sides.resume;
  t.mock.method(f.sides, 'resume', (...args) => { const result = original(...args); joined(); return result; });
  const changing = f.open(f.selected);
  await atResume;
  release();
  const [, result] = await Promise.all([existingResume, changing]);
  assert.equal(result.body.brainIgnored, true, JSON.stringify(result));
  assert.ok(result.body.hint.includes('这扇正被别处叫回'));
  await firstRound(f, f.original);
});
