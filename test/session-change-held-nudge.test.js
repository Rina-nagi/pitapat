'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cleanup, finishPi, makeRuntime, prompts, readyPi, stopPiAtStep,
} = require('./fixtures/runtime-contract-harness');

const NUDGE = 'ORDER-1 in progress';
const NUDGE_OPTS = { source: 'background', caller: 'order:nudge' };

function settle(work, made, label) {
  return Promise.race([
    work,
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(
        `${label} did not settle: ${JSON.stringify(made.rt.status())}`,
      )), 500);
      timer.unref?.();
    }),
  ]);
}

async function stopBetweenSteps(made) {
  const current = made.rt.send('CURRENT', { source: 'dm', caller: 'dm' });
  readyPi(made.procs[0], 'pi-session');
  assert.equal(made.rt.armWashStop('step'), true);
  stopPiAtStep(made.procs[0]);
  finishPi(made.procs[0]);
  await settle(current, made, 'current Pi turn');

  assert.equal(made.rt.washStopPending(), true);
  assert.equal(made.rt.sessionChangeActive, false);
  assert.equal(made.rt.washFailure(), null);
  assert.deepEqual(prompts(made.procs[0]), ['CURRENT']);
  assert.equal(made.rt.queue.length, 0);
}

async function assertOneHeldNudge(rt) {
  rt.send(NUDGE, NUDGE_OPTS);
  assert.equal(rt.queue.length, 1);

  const duplicate = rt.send(NUDGE, NUDGE_OPTS);
  assert.equal(rt.queue.length, 1);
  assert.deepEqual(await duplicate, { text: '', skipped: 'duplicate' });
}

test('a Pi stop between steps deduplicates identical held order nudges', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    await stopBetweenSteps(made);
    await assertOneHeldNudge(made.rt);
  } finally {
    await cleanup(made);
  }
});

test('an active Pi session change deduplicates identical held order nudges', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    await stopBetweenSteps(made);
    const token = made.rt.beginSessionChange();

    assert.ok(token);
    assert.equal(made.rt.washStopPending(), false);
    assert.equal(made.rt.sessionChangeActive, true);
    assert.equal(made.rt.washFailure(), null);
    assert.equal(made.rt.canArchive(), false);

    await assertOneHeldNudge(made.rt);
  } finally {
    await cleanup(made);
  }
});

test('a new Pi session awaiting its opening message deduplicates identical held order nudges', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    await stopBetweenSteps(made);
    const previousLocalSessionId = made.rt.listSessions().currentLocalSessionId;
    const token = made.rt.beginSessionChange();

    assert.ok(token);
    assert.notEqual(made.rt.newSession(token).previous, undefined);
    assert.equal(made.rt.endSessionChange(token, { opening: true }), true);
    assert.notEqual(made.rt.listSessions().currentLocalSessionId, previousLocalSessionId);
    assert.equal(made.rt.washStopPending(), false);
    assert.equal(made.rt.sessionChangeActive, false);
    assert.equal(made.rt.washFailure(), null);
    assert.deepEqual(made.procs.flatMap(prompts), ['CURRENT']);

    await assertOneHeldNudge(made.rt);
    assert.deepEqual(made.procs.flatMap(prompts), ['CURRENT']);
  } finally {
    await cleanup(made);
  }
});

test('an ordinary Pi runtime without a stop or lock keeps identical order nudges', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    assert.equal(made.rt.washStopPending(), false);
    assert.equal(made.rt.sessionChangeActive, false);
    assert.equal(made.rt.washFailure(), null);

    made.rt.send(NUDGE, NUDGE_OPTS);
    made.rt.send(NUDGE, NUDGE_OPTS);

    assert.equal(made.rt.queue.length, 2);
  } finally {
    await cleanup(made);
  }
});
