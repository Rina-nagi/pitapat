require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert');
const timersPromises = require('node:timers/promises');

// 两格一组按写的顺序跑：前一格开假钟、留下还排着的计时器就结束（reset），后一格开新假钟再去 clear 它。
let staleOnEmptyQueue;
let staleOnBusyQueue;

test('a timer still queued when its mock timers reset is left behind', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  staleOnEmptyQueue = setTimeout(() => {}, 4000);
});

test('clearing that leftover timer on an empty new queue keeps the next deadline firing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  clearTimeout(staleOnEmptyQueue);
  let fired = false;
  setTimeout(() => { fired = true; }, 5000);
  t.mock.timers.tick(5000);
  assert.equal(fired, true, '期限计时器响了');
});

test('two timers still queued when their mock timers reset are left behind', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  setTimeout(() => {}, 100);
  staleOnBusyQueue = setTimeout(() => {}, 200);
});

test('clearing a leftover timer on a busy new queue removes none of the new timers', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fired = [];
  setTimeout(() => { fired.push('short'); }, 50);
  setTimeout(() => { fired.push('long'); }, 5000);
  clearTimeout(staleOnBusyQueue);
  t.mock.timers.tick(5000);
  assert.deepEqual(fired, ['short', 'long'], '新假钟的两个计时器都响了');
});

// 同一只假钟 reset 再开：上一轮经 timers/promises、scheduler.wait 建的计时器，取消时走的是假钟私有的 clear。
async function abortLeftoverAfterReset(t, apis, start) {
  const controller = new AbortController();
  t.mock.timers.enable({ apis });
  const leftover = start(controller.signal);
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  controller.abort();
  await assert.rejects(leftover, { name: 'AbortError' });
  let fired = false;
  setTimeout(() => { fired = true; }, 5000);
  t.mock.timers.tick(5000);
  return fired;
}

test('aborting a timers/promises setTimeout left from before a reset keeps the re-enabled deadline firing', async t => {
  const fired = await abortLeftoverAfterReset(t, ['setTimeout'], signal => timersPromises.setTimeout(4000, undefined, { signal }));
  assert.equal(fired, true, '重开后的期限计时器响了');
});

test('aborting a timers/promises setImmediate left from before a reset keeps the re-enabled deadline firing', async t => {
  const fired = await abortLeftoverAfterReset(t, ['setImmediate'], signal => timersPromises.setImmediate(undefined, { signal }));
  assert.equal(fired, true, '重开后的期限计时器响了');
});

test('aborting a scheduler.wait left from before a reset keeps the re-enabled deadline firing', async t => {
  const fired = await abortLeftoverAfterReset(t, ['scheduler.wait'], signal => timersPromises.scheduler.wait(4000, { signal }));
  assert.equal(fired, true, '重开后的期限计时器响了');
});

test('aborting a started timers/promises setInterval left from before a reset keeps the re-enabled deadline firing', async t => {
  const fired = await abortLeftoverAfterReset(t, ['setInterval'], signal => timersPromises.setInterval(4000, undefined, { signal }).next());
  assert.equal(fired, true, '重开后的期限计时器响了');
});

test('resetting a clock that is already off leaves the timers it still holds clearable after it is enabled again', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scheduleOnThisClock = setTimeout;
  t.mock.timers.reset();
  let heldFired = false;
  const held = scheduleOnThisClock(() => { heldFired = true; }, 100);
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  clearTimeout(held);
  t.mock.timers.tick(100);
  assert.equal(heldFired, false, '清掉的那个没响');
});
