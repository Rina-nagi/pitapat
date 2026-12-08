'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeRuntime, cleanup, finishClaude } = require('./fixtures/runtime-contract-harness');
const { piSignal } = require('./fixtures/pi-fixture');

function live(t, config = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const made = makeRuntime({ config: { turnIdleMs: 5000, turnHardMs: 2000, ...config } });
  t.after(async () => { await cleanup(made); t.mock.timers.reset(); });
  return made;
}

function send(rt, text = 'work') {
  const promise = rt.send(text);
  promise.catch(() => {});
  return promise;
}

function retry(rt, waitMs) {
  rt._handleSignal({ type: 'flow', kind: 'retry', activity: true, waitMs,
    attempt: 1, maxAttempts: 6, text: 'waiting before continuing' });
}

function ask(proc, id) {
  proc.say({ type: 'control_request', request_id: id, request: {
    subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'true' },
  } });
}

for (const order of ['等待先到', '批准先到']) {
  test(`批准与限流并存：${order}，最后一种理由消失才续表`, async t => {
    const { rt, procs } = live(t);
    const work = send(rt);
    t.mock.timers.tick(400);
    if (order === '等待先到') {
      retry(rt, 3000);
      ask(procs[0], 'one');
      ask(procs[0], 'two');
      t.mock.timers.tick(3000);
      rt.answerApproval('one', 'allow');
    } else {
      ask(procs[0], 'one');
      retry(rt, 3000);
      rt.answerApproval('one', 'allow');
      t.mock.timers.tick(2000);
    }
    rt._handleSignal(piSignal.delta('still waiting'));
    rt._handleSignal(piSignal.toolEnd({ toolCallId: 'finished', toolName: 'read', result: { content: [] } }));
    t.mock.timers.tick(1000);
    assert.equal(procs[0].killed, undefined, 'one reason still holds both deadlines');
    if (order === '等待先到') rt.answerApproval('two', 'allow');
    t.mock.timers.tick(1599);
    assert.equal(procs[0].killed, undefined, 'signals while paused do not reset the saved hard budget');
    t.mock.timers.tick(1);
    assert.equal(procs[0].killed, true);
    await assert.rejects(work, /no step finished/);
  });
}

for (const ending of ['点停', '杀重起', '进程退出', '换会话', '失败']) {
  test(`限流等待中${ending}清本轮计时，下一轮没回话时看门狗照常响`, async t => {
    const { rt, procs } = live(t, { turnIdleMs: 1000, turnHardMs: 3000 });
    const work = send(rt);
    rt._handleSignal(piSignal.delta('old progress'));
    retry(rt, 5000);
    if (ending === '点停') {
      assert.equal(rt.abort().ok, true);
      finishClaude(procs[0]);
    } else if (ending === '杀重起') rt._killAndRestart('test requested restart', { requested: true });
    else if (ending === '进程退出') procs[0].closeNow(1);
    else if (ending === '换会话') rt.newSession();
    else rt._handleSignal(piSignal.failure('test failed'));
    await work.catch(() => {});
    assert.equal(rt.turnWatchdogs.reasons.size, 0);
    assert.equal(rt.turnWatchdogs.waitTimer, null);
    if (!rt.proc) rt.wake();
    const proc = rt.proc;
    const next = send(rt, 'next silent turn');
    t.mock.timers.tick(999);
    assert.notEqual(proc.killed, true);
    t.mock.timers.tick(1);
    assert.equal(proc.killed, true, 'next turn starts with a full, live idle watchdog');
    await assert.rejects(next, /no output/);
  });
}

test('旧轮已排到的自续回调不释放下一轮自己的等待', async t => {
  const { rt, procs } = live(t, { turnIdleMs: 1000, turnHardMs: 3000 });
  let oldResume;
  const timeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (callback, ms, ...args) => {
    if (ms === 5000) oldResume = callback;
    return timeout(callback, ms, ...args);
  });
  const first = send(rt);
  retry(rt, 5000);
  assert.equal(typeof oldResume, 'function');
  rt.abort();
  finishClaude(procs[0]);
  await first;
  const next = send(rt, 'next waiting turn');
  retry(rt, 10000);
  oldResume();
  t.mock.timers.tick(9999);
  assert.equal(procs[0].killed, undefined, 'a callback belonging to the old turn cannot release the new wait');
  t.mock.timers.tick(1);
  t.mock.timers.tick(999);
  assert.equal(procs[0].killed, undefined);
  t.mock.timers.tick(1);
  assert.equal(procs[0].killed, true);
  await assert.rejects(next, /no output/);
});
