'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: realTimeout } = require('node:timers');
const { fixture, rows, path } = require('./acp-handoff-fixture.cjs');

async function until(check, what) {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    await new Promise(resolve => realTimeout(resolve, 10));
  }
  assert.fail(what);
}

function prompts(r) {
  return r.cfg.runner === 'acp' ? r.requests().map(row => row.value.params.prompt.at(-1).text)
    : rows(path.join(r.dir, 'legacy.jsonl')).filter(row => row.phase === 'foreground').map(row => row.text);
}

async function overLine(t, runner) {
  t.after(() => t.mock.timers.reset());
  const r = fixture(t, { runner });
  r.configure({ percentage: 90, tokens: 180001 });
  await r.warm();
  await until(() => r.rt.status().context.tokens >= 150000, 'real model usage has crossed the wash line');
  return r;
}

for (const runner of ['claude', 'pi', 'acp']) {
  test(`${runner}: 过线且没点停时，真调度会换会话并发开场白`, async t => {
    const r = await overLine(t, runner);
    const session = r.rt.localSessionId;
    r.enableAuto(150000);
    await until(() => r.washes.some(event => event.phase === 'done'), 'the positive control must really wash');
    await until(() => r.rt.state === 'idle' && prompts(r).some(text => text.includes('没做完的接着做')),
      'the positive control must really send the opening prompt');
    assert.notEqual(r.rt.localSessionId, session);
  });

  test(`${runner}: 人点停后不预写不换窗，下一条群消息结束后恢复`, async t => {
    const r = await overLine(t, runner);
    const session = r.rt.localSessionId;
    const held = r.rt.send('hold', { source: 'dm', caller: 'dm' });
    held.catch(() => {});
    await until(() => prompts(r).includes('hold'), 'the real foreground turn must start');
    r.enableAuto(150000);
    assert.equal(r.rt.abort().ok, true);
    assert.equal((await held).interrupted, true);
    assert.ok(r.rt.status().context.tokens >= 150000, 'the stopped turn still ends over the wash line');
    await new Promise(resolve => realTimeout(resolve, 30));
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    t.mock.timers.tick(30 * 60_000);
    await new Promise(resolve => realTimeout(resolve, 30));
    assert.equal(r.washes.length, 0, 'manual stop must not start an automatic wash');
    assert.equal(r.handoffs().length, 0, 'manual stop must not ask the window or a fork to write a handoff');
    assert.equal(r.rt.localSessionId, session);
    assert.equal(prompts(r).some(text => text.includes('没做完的接着做')), false);
    t.mock.timers.reset();
    await r.rt.send('group resumes the window', { source: 'group', caller: 'group:bridge' });
    await until(() => r.washes.some(event => event.phase === 'done'), 'a completed external turn must restore washing');
    assert.notEqual(r.rt.localSessionId, session);
  });

  test(`${runner}: 空闲点停pendingOnly也封住，后来的群轮结束才放开`, async t => {
    const r = await overLine(t, runner);
    const session = r.rt.localSessionId;
    r.enableAuto(150000);
    assert.deepEqual(r.rt.abort(), { ok: false, reason: 'idle' });
    await new Promise(resolve => realTimeout(resolve, 30));
    assert.equal(r.handoffs().length, 0);
    assert.equal(r.washes.length, 0);
    assert.equal(r.rt.localSessionId, session);
    await r.rt.send('later group', { source: 'group', caller: 'group:bridge' });
    await until(() => r.washes.some(event => event.phase === 'done'), 'the later real group turn restores washing');
  });

  test(`${runner}: 点停同刻排群，群真正结束以前不换`, async t => {
    const r = await overLine(t, runner);
    const session = r.rt.localSessionId;
    const first = r.rt.send('hold', { source: 'dm', caller: 'dm' });
    first.catch(() => {});
    await until(() => prompts(r).includes('hold'), 'the stopped turn must start');
    r.enableAuto(150000);
    assert.equal(r.rt.abort().ok, true);
    r.holding = r.rt.send('hold', { source: 'group', caller: 'group:bridge' });
    r.holding.catch(() => {});
    await first;
    await until(() => prompts(r).filter(text => text === 'hold').length === 2, 'the queued group must really start');
    assert.equal(r.handoffs().length, 0, 'a start alone must not lift the human pause');
    assert.equal(r.rt.localSessionId, session);
    await r.finishHeld();
    await until(() => r.washes.some(event => event.phase === 'done'), 'the queued group ending restores washing');
  });
}

test('ACP换定后开场已排但新进程还没就绪：人点停后不再发送开场', async t => {
  let paused;
  t.after(() => paused?.stdout.resume());
  const r = await overLine(t, 'acp');
  const original = r.rt.localSessionId;
  r.rt.on('log', event => {
    if (event.kind !== 'process-start' || r.rt.localSessionId === original) return;
    paused = r.rt.proc;
    paused.stdout.pause();
    r.configure({ percentage: 8 });
  });
  r.enableAuto(150000);
  await until(() => paused && r.rt.status().queueLength === 1,
    'the actual opening must already be queued behind the new process initialization');
  assert.equal(prompts(r).some(text => text.includes('没做完的接着做')), false);
  assert.deepEqual(r.rt.abort(), { ok: false, reason: 'idle' });
  paused.stdout.resume();
  await until(() => r.rt.state === 'idle' && r.rt.status().queueLength === 0,
    'the new real process must finish initialization and settle its queued opening');
  assert.equal(prompts(r).some(text => text.includes('没做完的接着做')), false,
    'an already queued automatic opening is still not an external round after a human stop');
  await r.rt.send('external after discarded opening', { source: 'group', caller: 'group:bridge' });
  assert.ok(prompts(r).some(text => text.includes('external after discarded opening')), 'only the stale opening is dropped');
});

test('ACP在途预写被人点停撤掉，后来群轮后同会话能重新分叉', async t => {
  t.after(() => t.mock.timers.reset());
  const r = fixture(t);
  r.configure({ percentage: 60, holdHandoff: true });
  await r.warm();
  const original = r.rt.sessionId;
  r.enableAuto(150000);
  await until(() => r.handoffs().length === 1, 'the real prewrite must already be in flight');
  assert.equal(r.rt.abort().reason, 'idle');
  await new Promise(resolve => realTimeout(resolve, 30));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.timers.tick(30 * 60000);
  await new Promise(resolve => realTimeout(resolve, 30));
  assert.equal(r.handoffs().length, 1);
  assert.equal(r.washes.length, 0);
  t.mock.timers.reset();
  r.configure({ holdHandoff: false, percentage: 90 });
  await r.rt.send('new group after prewrite stop', { source: 'group', caller: 'group:bridge' });
  await until(() => r.washes.some(event => event.phase === 'done'), 'the next external round must really wash');
  const copies = new Set(r.requests().filter(row => row.value.params.sessionId !== original
    && row.value.params.prompt.at(-1).text.includes('存到')).map(row => row.value.params.sessionId));
  assert.equal(copies.size, 2, 'the same session can start a fresh fork after its stopped prewrite');
});

test('看门狗借停口打断正在跑的工具，不算人点停，结束后照常自动换', async t => {
  const r = await overLine(t, 'acp');
  const watchdogs = [];
  r.rt.on('watchdog', event => watchdogs.push(event));
  r.configure({ holdTool: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const current = r.rt.send('hold', { source: 'group', caller: 'group:bridge' });
  current.catch(() => {});
  await until(() => r.rt.status().activity?.phase === 'tool', 'the real tool must be active before the watchdog');
  r.enableAuto(150000);
  r.configure({ now: Date.now() + 60000 });
  t.mock.timers.tick(60000);
  await current;
  assert.equal(watchdogs[0]?.interrupted, true, 'the watchdog must really take the tool interrupt route');
  await until(() => r.washes.some(event => event.phase === 'done'), 'a watchdog is not a human pause');
});

test('普通出错结束不是人点停，照常自动换', async t => {
  const r = await overLine(t, 'acp');
  r.configure({ promptError: true });
  await assert.rejects(r.rt.send('ordinary failed round', { source: 'group' }), /Fixture prompt failed/);
  r.configure({ promptError: false });
  r.enableAuto(150000);
  await until(() => r.washes.some(event => event.phase === 'done'), 'ordinary failure must not pause automatic washing');
});

test('Claude模型自己醒来的尾声，不是点停后来的一条外来消息', async t => {
  const r = await overLine(t, 'claude');
  const session = r.rt.localSessionId;
  const done = [];
  r.rt.on('done', event => done.push(event));
  r.enableAuto(150000);
  r.rt.abort();
  r.rt.proc.stdin.write(`${JSON.stringify({ type: 'fixture:self-wake' })}\n`);
  await until(() => done.some(event => event.caller === 'self-wake'), 'the real Claude self-wake must actually complete');
  await new Promise(resolve => realTimeout(resolve, 30));
  assert.equal(r.washes.length, 0, 'unsolicited model output must not lift the human pause');
  assert.equal(r.handoffs().length, 0);
  assert.equal(r.rt.localSessionId, session);
  await r.rt.send('real external group', { source: 'group', caller: 'group:bridge' });
  await until(() => r.washes.some(event => event.phase === 'done'), 'an actual external turn still restores washing');
});

test('Pi已在线上停住：人点停后，后来群消息仍能在原会话真正开始', async t => {
  const r = await overLine(t, 'pi');
  const session = r.rt.localSessionId;
  const first = r.rt.send('hold', { source: 'dm', caller: 'dm' });
  first.catch(() => {});
  await until(() => prompts(r).includes('hold'), 'the foreground Pi turn must start');
  assert.equal(r.rt.armWashStop('step'), true);
  r.rt.proc.stdin.write(`${JSON.stringify({ type: 'fixture:wash-stop' })}\n`);
  await first;
  assert.equal(r.rt.washStopPending(), true, 'the real protocol stop must hold the window');
  r.enableAuto(150000);
  r.rt.abort();
  let outcome;
  const group = r.rt.send('group after held stop', { source: 'group', caller: 'group:bridge' })
    .then(value => { outcome = value; }, error => { outcome = error; });
  await until(() => outcome, 'human stop must release the old Pi wash hold so a new group turn can run');
  await group;
  assert.equal(outcome instanceof Error, false);
  assert.equal(prompts(r).includes('group after held stop'), true);
  await until(() => r.washes.some(event => event.phase === 'done'), 'a completed external turn restores washing');
  assert.notEqual(r.rt.localSessionId, session);
});
