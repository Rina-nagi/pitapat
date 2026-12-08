'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cleanup, finishPi, makeRuntime, prompts, readyPi, stopPiAtStep,
} = require('./fixtures/runtime-contract-harness');
const { piRpc } = require('./fixtures/pi-fixture');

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

async function heldHumanMessage(made) {
  const current = made.rt.send('CURRENT', { source: 'dm', caller: 'dm' });
  readyPi(made.procs[0], 'pi-session');
  assert.equal(made.rt.armWashStop('step'), true);
  stopPiAtStep(made.procs[0]);
  const held = made.rt.send('HELD HUMAN', { source: 'dm', caller: 'dm' });
  finishPi(made.procs[0]);
  await settle(current, made, 'current Pi turn');
  assert.equal(made.rt.washStopPending(), true);
  assert.deepEqual(prompts(made.procs[0]), ['CURRENT']);
  return { held };
}

test('stop releases a Pi wash-stop queue before the next process drains it', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const { held } = await heldHumanMessage(made);
    made.rt.stop();
    made.rt.start();
    readyPi(made.procs[1], 'pi-session');
    assert.deepEqual(prompts(made.procs[1]), ['HELD HUMAN']);
    finishPi(made.procs[1]);
    await settle(held, made, 'held Pi turn after stop');
  } finally {
    await cleanup(made);
  }
});

test('process exit releases a Pi wash-stop queue before recovery drains it', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const { held } = await heldHumanMessage(made);
    made.procs[0].emit('close', 1, null);
    made.rt.start();
    readyPi(made.procs[1], 'pi-session');
    assert.deepEqual(prompts(made.procs[1]), ['HELD HUMAN']);
    finishPi(made.procs[1]);
    await settle(held, made, 'held Pi turn after exit');
  } finally {
    await cleanup(made);
  }
});

test('a stop that names its own session holds the Pi queue without waiting for the usage', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const current = made.rt.send('CURRENT', { source: 'dm', caller: 'dm' });
    readyPi(made.procs[0], 'pi-session');
    assert.equal(made.rt.armWashLine(185000), true);
    made.procs[0].say({ type: 'response', command: 'get_session_stats', success: true,
      data: { contextUsage: { tokens: 184999, contextWindow: 1_000_000 } } });
    made.procs[0].say(piRpc.extensionUiRequest({
      method: 'notify',
      message: `mousecrew-wash-stop:${JSON.stringify({ phase: 'stop', turnIndex: 2, session: 'pi-session' })}`,
    }));
    assert.equal(made.rt.washStopPending(), true);
    const held = made.rt.send('HELD HUMAN', { source: 'dm', caller: 'dm' });
    made.procs[0].say({ type: 'response', command: 'get_session_stats', success: true,
      data: { contextUsage: { tokens: 190000, contextWindow: 1_000_000 } } });
    finishPi(made.procs[0]);
    await settle(current, made, 'current Pi turn');
    assert.deepEqual(prompts(made.procs[0]), ['CURRENT']);
    made.rt.stop();
    made.rt.start();
    readyPi(made.procs[1], 'pi-session');
    assert.deepEqual(prompts(made.procs[1]), ['HELD HUMAN']);
    finishPi(made.procs[1]);
    await settle(held, made, 'held Pi turn after the stop');
  } finally {
    await cleanup(made);
  }
});

test('a session change that sends no opening releases a stopped Pi queue in the new session', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const { held } = await heldHumanMessage(made);
    const token = made.rt.beginSessionChange();
    made.rt.newSession(token);
    made.rt.endSessionChange(token);
    const next = made.procs[made.procs.length - 1];
    readyPi(next, 'pi-session-2');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(prompts(next), ['HELD HUMAN']);
    finishPi(next);
    await settle(held, made, 'held Pi turn after a session change without an opening');
  } finally {
    await cleanup(made);
  }
});
