'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const expectedSnapshots = require('./fixtures/session-lock-rotation-snapshots.json');
const {
  cleanup, finishClaude, finishPi, makeRuntime, prompts, readyPi, stopPiAtStep,
} = require('./fixtures/runtime-contract-harness');

function gateFile(made) {
  return path.join(made.dir, '.mousecrew', 'wash-stop', made.cfg.id, 'gate.json');
}

function selectSession(rt, sessionId) {
  rt.adoptSession(sessionId, 'Session', 'claude');
  const selected = rt.listSessions().sessions.find(entry => entry.sessionId === sessionId);
  assert.equal(rt.switchSession(selected.localSessionId).ok, true);
}

function normalizedRotate(value) {
  if (!value) return null;
  return {
    at: typeof value.at === 'string' ? '<timestamp>' : value.at,
    ok: value.ok,
    from: value.from,
    to: value.to,
    waitedMs: Number.isFinite(value.waitedMs) ? '<elapsed>' : value.waitedMs,
    ...(value.reason ? { reason: value.reason } : {}),
  };
}

function publicSnapshot(made, { probeToken = true } = {}) {
  const { rt } = made;
  const status = rt.status();
  const canArchive = rt.canArchive();
  let tokenAvailable = null;
  if (probeToken) {
    const token = rt.beginSessionChange();
    tokenAvailable = !!token;
    if (token) rt.endSessionChange(token);
  }
  const gate = fs.existsSync(gateFile(made));
  return {
    tokenAvailable,
    gate,
    status: {
      rotationStatus: status.rotationStatus,
      rotationWaitMs: Number.isFinite(status.rotationWaitMs) ? '<elapsed>' : status.rotationWaitMs,
      lastRotate: normalizedRotate(status.lastRotate),
      rotateQueued: status.rotateQueued,
      washLocked: status.washLocked,
      washFailure: status.washFailure,
    },
    canArchive,
  };
}

async function withRuntime(options, action) {
  const made = makeRuntime(options);
  try {
    return await action(made);
  } finally {
    await cleanup(made);
  }
}

test('public lock snapshots pin session changes, wash stages, and Pi stop stages', async () => {
  const snapshots = {};

  snapshots.newSession = await withRuntime({}, made => {
    made.rt.newSession();
    return publicSnapshot(made);
  });
  snapshots.switchSession = await withRuntime({}, made => {
    made.rt.adoptSession('target-session', 'Target', 'claude');
    const target = made.rt.listSessions().sessions.find(entry => entry.sessionId === 'target-session');
    made.rt.switchSession(target.localSessionId);
    return publicSnapshot(made);
  });
  snapshots.importWithoutFork = await withRuntime({}, made => {
    made.rt.adoptImportedSession('imported-session', 'Imported', 'claude');
    return publicSnapshot(made);
  });
  snapshots.runnerChange = await withRuntime({}, made => {
    made.rt.adoptSession('runner-session', 'Runner', 'claude');
    const target = made.rt.listSessions().sessions.find(entry => entry.sessionId === 'runner-session');
    made.rt.switchSession(target.localSessionId);
    const token = made.rt.beginSessionChange();
    made.rt.rotate();
    made.rt.prepareRunnerChange('pi');
    const snapshot = publicSnapshot(made);
    made.rt.endSessionChange(token);
    return snapshot;
  });
  snapshots.tokenHeld = await withRuntime({}, made => {
    const token = made.rt.beginSessionChange();
    const snapshot = publicSnapshot(made);
    made.rt.endSessionChange(token);
    return snapshot;
  });
  snapshots.tokenEnded = await withRuntime({}, made => {
    const token = made.rt.beginSessionChange();
    made.rt.endSessionChange(token);
    return publicSnapshot(made);
  });
  snapshots.tokenCancelled = await (async () => {
    const made = makeRuntime();
    try {
      made.rt.start();
      const token = made.rt.beginSessionChange();
      const work = made.rt.send('cancel me', {
        source: 'background', sessionChangeToken: token,
      });
      assert.equal(made.rt.cancelSessionChangeWork(token, 'cancelled by contract'), 1);
      await assert.rejects(work, /cancelled by contract/);
      const snapshot = publicSnapshot(made);
      made.rt.endSessionChange(token);
      return snapshot;
    } finally {
      await cleanup(made);
    }
  })();

  const queuedRotate = makeRuntime();
  try {
    const current = queuedRotate.rt.send('current turn', { source: 'dm' });
    queuedRotate.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
    assert.deepEqual(queuedRotate.rt.rotate(), { queued: true });
    snapshots.rotateQueued = publicSnapshot(queuedRotate);
    finishClaude(queuedRotate.procs[0], 'done', 'old-session');
    await current;
  } finally {
    await cleanup(queuedRotate);
  }

  const pendingRotate = makeRuntime();
  try {
    selectSession(pendingRotate.rt, 'old-session');
    assert.deepEqual(pendingRotate.rt.rotate(), { queued: false, rotating: true });
    snapshots.rotatePending = publicSnapshot(pendingRotate);
  } finally {
    await cleanup(pendingRotate);
  }

  const wash = makeRuntime();
  try {
    wash.rt.ensureLocalSession();
    const failure = {
      reason: 'prewrite_failed', detail: null, at: '2026-10-24T00:00:00.000Z',
      current: 10, limit: 20, by: 'tokens',
    };
    assert.equal(wash.rt.markWashFailure(failure), true);
    snapshots.prewriteFailed = publicSnapshot(wash);
    const token = wash.rt.beginSessionChange();
    assert.equal(wash.rt.beginWashFallback(token), true);
    snapshots.fallbackRunning = publicSnapshot(wash);
    assert.equal(wash.rt.failWashFallback('no_file'), true);
    wash.rt.endSessionChange(token);
    snapshots.fallbackFailed = publicSnapshot(wash);
    assert.equal(wash.rt.prepareWashRetry(), true);
    snapshots.retrying = publicSnapshot(wash);
  } finally {
    await cleanup(wash);
  }

  const pi = makeRuntime({ runner: 'pi' });
  try {
    const turn = pi.rt.send('current work', { source: 'dm', caller: 'dm' });
    readyPi(pi.procs[0], 'pi-session');
    assert.equal(pi.rt.armWashStop('step'), true);
    snapshots.piArmed = publicSnapshot(pi);
    stopPiAtStep(pi.procs[0]);
    snapshots.piStopped = publicSnapshot(pi);
    finishPi(pi.procs[0]);
    await turn;
    snapshots.piTurnEnded = publicSnapshot(pi);
  } finally {
    await cleanup(pi);
  }

  const { repeatedCrash, ...expectedCore } = expectedSnapshots;
  assert.deepEqual(snapshots, expectedCore);
});

test('a held token gates rotate, config restart, import, stale send, dequeue, and replacement', async () => {
  const made = makeRuntime();
  try {
    made.rt.start();
    const token = made.rt.beginSessionChange();
    assert.ok(token);
    assert.deepEqual(made.rt.rotate(), { queued: true });
    made.rt.keepAlive();
    assert.equal(made.procs.length, 1);
    assert.equal(made.procs[0].killed, undefined);
    assert.equal(made.rt.status().rotateQueued, true);
    assert.deepEqual(
      made.rt.adoptImportedSession('blocked-import', 'Blocked', 'claude'),
      { ok: false, reason: 'busy' },
    );

    made.rt.endSessionChange(token);
  } finally {
    await cleanup(made);
  }

  const restart = makeRuntime();
  try {
    restart.rt.start();
    const token = restart.rt.beginSessionChange();
    const cfg = { ...restart.rt.cfg, model: 'changed-model' };
    assert.deepEqual(restart.rt.updateConfig(cfg), { queued: true });
    restart.rt.keepAlive();
    assert.equal(restart.procs.length, 1);
    assert.equal(restart.procs[0].killed, undefined);
    restart.rt.endSessionChange(token);
    restart.rt.keepAlive();
    assert.equal(restart.procs.length, 2);
  } finally {
    await cleanup(restart);
  }

  const queued = makeRuntime();
  try {
    queued.rt.start();
    const token = queued.rt.beginSessionChange();
    const ordinary = queued.rt.send('ordinary first', { source: 'dm' });
    const reserved = queued.rt.send('reserved second', {
      source: 'background', sessionChangeToken: token,
    });
    assert.deepEqual(prompts(queued.procs[0]), ['reserved second']);
    finishClaude(queued.procs[0], 'reserved done');
    assert.equal((await reserved).text, 'reserved done');
    queued.rt.endSessionChange(token);
    assert.deepEqual(prompts(queued.procs[0]), ['reserved second', 'ordinary first']);
    finishClaude(queued.procs[0], 'ordinary done');
    assert.equal((await ordinary).text, 'ordinary done');
  } finally {
    await cleanup(queued);
  }

  const managed = makeRuntime();
  const manager = new AgentManager([managed.cfg], { dataDir: managed.dir, spawn: managed.spawn });
  try {
    const runtime = manager.runtime(managed.cfg.id);
    const token = runtime.beginSessionChange();
    assert.ok(token);
    assert.equal(manager.canReplace(managed.cfg.id), false);
    runtime.endSessionChange(token);
    assert.equal(manager.canReplace(managed.cfg.id), true);
  } finally {
    await manager.destroyAll();
    await cleanup(managed);
  }
});

test('send rejects an expired session-change token before queued work can drain', async () => {
  const made = makeRuntime();
  try {
    made.rt.start();
    const token = made.rt.beginSessionChange();
    made.rt.endSessionChange(token);
    const blocker = made.rt.send('active blocker', { source: 'dm' });
    let outcome = 'pending';
    const expired = made.rt.send('too late', {
      source: 'background', sessionChangeToken: token,
    }).then(
      () => { outcome = 'resolved'; },
      error => { outcome = `rejected:${error.message}`; },
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(outcome, 'rejected:session change ended');
    finishClaude(made.procs[0], 'blocker done');
    await blocker;
    await expired;
  } finally {
    await cleanup(made);
  }
});

test('a wash lock rejects a visible group interjection through the public gate', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const active = made.rt.send('active direct turn', { source: 'dm', caller: 'dm' });
    readyPi(made.procs[0], 'pi-interjection');
    made.procs[0].say({
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: 'active direct turn' }] },
    });
    assert.equal(made.rt.canInterject({ source: 'home-group', caller: 'group:bridge' }), true);
    assert.equal(made.rt.markWashFailure({
      reason: 'prewrite_failed', detail: null, at: '2026-10-24T00:00:00.000Z',
      current: 10, limit: 20, by: 'tokens',
    }), true);
    assert.equal(made.rt.canInterject({ source: 'home-group', caller: 'group:bridge' }), false);
    finishPi(made.procs[0]);
    await active;
  } finally {
    await cleanup(made);
  }
});

test('repeated public process exits preserve a queued rotate while resetting the session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const made = makeRuntime();
  try {
    const sessions = [];
    made.rt.on('session', event => sessions.push(event));
    made.rt.adoptSession('crashing-session', 'Crashing', 'claude');
    const target = made.rt.listSessions().sessions.find(entry => entry.sessionId === 'crashing-session');
    made.rt.switchSession(target.localSessionId);
    made.rt.start();
    const token = made.rt.beginSessionChange();
    assert.deepEqual(made.rt.rotate(), { queued: true });

    made.procs[0].emit('close', 1, null);
    t.mock.timers.tick(2000);
    made.procs[1].emit('close', 1, null);
    t.mock.timers.tick(4000);
    made.procs[2].emit('close', 1, null);

    assert.equal(sessions.some(event => event.reason === 'reset'), true);
    assert.equal(made.rt.status().sessionId, null);
    assert.equal(made.rt.status().rotateQueued, true);
    assert.equal(made.rt.beginSessionChange(), null);
    assert.deepEqual(publicSnapshot(made), expectedSnapshots.repeatedCrash);
    made.rt.endSessionChange(token);
  } finally {
    await cleanup(made);
    t.mock.timers.reset();
  }
});
