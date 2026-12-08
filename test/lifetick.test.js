const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createLifetick = require('../src/lib/lifetick');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { savedSessionLedger } = require('./fixtures/runtime-contract-harness');

const minute = 60 * 1000;
function fixture(t) {
  let now = 0;
  const timers = new Set();
  const clock = {
    setTimeout(fn, ms) {
      const timer = { fn, at: now + ms };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
    async tick(ms) {
      const end = now + ms;
      for (;;) {
        const timer = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!timer || timer.at > end) break;
        now = timer.at;
        timers.delete(timer);
        await timer.fn();
      }
      now = end;
    },
  };
  const manager = new AgentManager([normalizeAgent({
    id: 'mouse', transport: 'local', runner: 'claude', lifetick: true, wakeMessage: 'wake',
    workDir: fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lifetick-')),
  })]);
  const sent = [], warnings = [];
  manager.sendBackgroundMessage = async (...args) => { sent.push(args); };
  const alarm = createLifetick({ manager, clock, logger: { warn: message => warnings.push(message) } });
  t.after(() => { alarm.stop(); return manager.destroyAll(); });
  return { manager, clock, alarm, sent, warnings, timers };
}

test('lifetick wakes once at 50 minutes and another 50 minutes never wakes again', async t => {
  const { alarm, clock, sent } = fixture(t);
  alarm.humanMessage('mouse');
  await clock.tick(49 * minute);
  assert.equal(sent.length, 0);
  await clock.tick(minute);
  assert.equal(typeof sent[0][2].freshness, 'function');
  assert.deepEqual(sent, [[
    'mouse', 'wake', { showReply: true, delivery: 'lifetick', caller: 'heartbeat', freshness: sent[0][2].freshness },
  ]]);
  await clock.tick(50 * minute);
  assert.equal(sent.length, 1);
  alarm.humanMessage('mouse');
  await clock.tick(50 * minute);
  assert.equal(sent.length, 2);
});

test('lifetick resets on a human message at minute 49; stale callback cannot wake', async t => {
  const { alarm, clock, sent, timers } = fixture(t);
  alarm.humanMessage('mouse');
  const stale = [...timers][0];
  await clock.tick(49 * minute);
  alarm.humanMessage('mouse');
  await stale.fn(); // A callback already queued before cancellation is also harmless.
  await clock.tick(minute);
  assert.equal(sent.length, 0);
  await clock.tick(49 * minute);
  assert.equal(sent.length, 1);
});

test('lifetick reads live custom/default/empty wake text at the deadline', async t => {
  const { alarm, clock, sent, manager } = fixture(t);
  for (const text of ['changed while waiting', null, '']) {
    manager.get('mouse').wakeMessage = 'old';
    alarm.humanMessage('mouse');
    manager.get('mouse').wakeMessage = text;
    await clock.tick(50 * minute);
    assert.equal(sent.at(-1)[1], text ?? fs.readFileSync(
      path.join(__dirname, '../kit/seat/wake-message.md'), 'utf8',
    ));
  }
});

test('lifetick drops a disabled, removed, or nonlocal window at the deadline', async t => {
  for (const change of [cfg => { cfg.lifetick = false; }, cfg => { cfg.transport = 'remote'; }, null]) {
    const { alarm, clock, sent, manager } = fixture(t);
    alarm.humanMessage('mouse');
    if (change) change(manager.get('mouse'));
    else manager.registry.delete('mouse');
    await clock.tick(100 * minute);
    assert.equal(sent.length, 0);
  }
});

test('lifetick drops busy, queued, starting and background work but wakes stopped runtimes', async t => {
  const busyStates = [
    { state: 'busy' }, { state: 'starting' }, { currentJob: {} }, { queue: [{}] },
    { backgroundTaskCount: () => 1 }, { _backgroundWakePending: true }, { _backgroundTurn: {} },
  ];
  for (const busy of busyStates) {
    const { alarm, clock, sent, manager } = fixture(t);
    const rt = { state: 'idle', currentJob: null, queue: [], backgroundTaskCount: () => 0,
      _sessionLedger: savedSessionLedger(), destroy() { return true; }, ...busy };
    manager.instances.set('mouse', rt);
    alarm.humanMessage('mouse');
    await clock.tick(50 * minute);
    manager.instances.delete('mouse');
    await clock.tick(50 * minute);
    assert.equal(sent.length, 0);
  }
  const { alarm, clock, sent, manager } = fixture(t);
  manager.instances.set('mouse', { state: 'stopped', queue: [], backgroundTaskCount: () => 0,
    _sessionLedger: savedSessionLedger(), destroy() { return true; } });
  alarm.humanMessage('mouse');
  await clock.tick(50 * minute);
  assert.equal(sent.length, 1);
});

test('lifetick turning off cancels and turning on waits for the next human message', async t => {
  const { alarm, clock, sent, manager } = fixture(t);
  alarm.humanMessage('mouse');
  await clock.tick(20 * minute);
  manager.get('mouse').lifetick = false;
  alarm.cancel('mouse');
  alarm.humanMessage('mouse');
  manager.get('mouse').lifetick = true;
  await clock.tick(100 * minute);
  assert.equal(sent.length, 0);
  alarm.humanMessage('mouse');
  await clock.tick(50 * minute);
  assert.equal(sent.length, 1);
});

test('lifetick logs a failed send once without retry (sync and async failures)', async t => {
  for (const fail of [() => { throw Error('failed'); }, async () => { throw Error('failed'); }]) {
    const { alarm, clock, manager, warnings } = fixture(t);
    let calls = 0;
    manager.sendBackgroundMessage = () => { calls++; return fail(); };
    alarm.humanMessage('mouse');
    await clock.tick(100 * minute);
    assert.equal(calls, 1);
    assert.deepEqual(warnings, ['mouse: failed']);
  }
});

test('lifetick stop clears timers; a new instance never catches up old messages', async t => {
  const { alarm, clock, manager, sent, timers } = fixture(t);
  alarm.humanMessage('mouse');
  const stale = [...timers][0];
  alarm.stop();
  alarm.humanMessage('mouse');
  assert.equal(timers.size, 0);
  await stale.fn();
  const restarted = createLifetick({ manager, clock });
  t.after(() => restarted.stop());
  await clock.tick(100 * minute);
  assert.equal(sent.length, 0);
  restarted.humanMessage('mouse');
  await clock.tick(50 * minute);
  assert.equal(sent.length, 1);
});
