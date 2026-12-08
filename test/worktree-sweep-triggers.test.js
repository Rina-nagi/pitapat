const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const WorktreeSweepTriggers = require('../src/lib/WorktreeSweepTriggers');
const { AgentManager } = require('../src/lib/agent-manager');
const { savedSessionLedger } = require('./fixtures/runtime-contract-harness');

function rig(t, { last, instant = new Date(2026, 10, 10, 4, 59).getTime() } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-triggers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (last) fs.writeFileSync(path.join(root, 'worktree-sweep-last.json'), JSON.stringify({ at: last }));
  const manager = new EventEmitter();
  const timers = new Set(); const calls = []; const logs = []; let now = instant;
  const side = { id: 'side', side: { parentThread: 'line', collected: true } };
  const orders = [{ id: 'APP-001', status: 'closed' }, { id: 'APP-002', status: 'accepted' }];
  const sweep = { async sweep(input) { calls.push(input); return { removed: 0 }; }, stop() { this.stopped = true; } };
  const sides = { list: () => [side], threads: { threadOrders: async () => orders } };
  const triggers = new WorktreeSweepTriggers({ sweep, manager, sides, dataDir: root,
    logbook: { append: entry => logs.push(entry) }, now: () => now,
    setTimer(callback, delay) {
      const timer = { callback, at: now + delay, unrefed: false, unref() { this.unrefed = true; } };
      timers.add(timer); return timer;
    }, clearTimer: timer => timers.delete(timer) });
  t.after(() => triggers.stop());
  return { root, manager, timers, calls, logs, sweep, sides, orders, triggers,
    advance(at) { now = at; }, async fire(timer) { timers.delete(timer); await timer.callback(); await new Promise(resolve => setImmediate(resolve)); } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

 test('collect end only scans the landed orders on that collected side thread', async t => {
  const r = rig(t);
  r.manager.emit('side:collect', { agent: 'side', phase: 'start' }); await settle();
  assert.deepEqual(r.calls, []);
  r.manager.emit('side:collect', { agent: 'side', phase: 'end' }); await settle();
  assert.deepEqual(r.calls, [{ source: 'collect', orderIds: ['APP-001'] }]);
  assert.equal(fs.existsSync(r.triggers.stateFile), false, 'a scoped collect is not a full scan');
});

test('no landed orders or thread read failure does not start or queue a sweep', async t => {
  const r = rig(t); r.orders[0].status = 'in_progress';
  await r.triggers.collected({ agent: 'side', phase: 'end' }); assert.deepEqual(r.calls, []);
  r.sides.threads.threadOrders = async () => { throw new Error('private remote response'); };
  await r.triggers.collected({ agent: 'side', phase: 'end' });
  assert.deepEqual(r.calls, []); assert.equal(r.triggers.pending.size, 0);
  assert.match(r.logs.at(-1).text, /读副窗的线失败/);
  assert.doesNotMatch(JSON.stringify(r.logs), /private remote response/);
});

test('single flight merges collect ids into the next sweep, daily skips, manual returns 409', async t => {
  const r = rig(t); let finish;
  r.sweep.sweep = input => { r.calls.push(input); return new Promise(resolve => { finish = resolve; }); };
  const first = r.triggers.manual(); await settle();
  assert.throws(() => r.triggers.manual(), error => error.code === 'sweep_running' && error.statusCode === 409);
  r.triggers.daily(); assert.equal(r.calls.length, 1);
  await r.triggers.collected({ agent: 'side', phase: 'end' });
  r.orders.push({ id: 'APP-003', status: 'pending_restart' });
  await r.triggers.collected({ agent: 'side', phase: 'end' });
  assert.equal(r.calls.length, 1);
  finish({ removed: 0 }); await first; await settle();
  assert.deepEqual(r.calls[1], { source: 'collect', orderIds: ['APP-001', 'APP-003'] });
  finish({ removed: 0 }); await r.triggers.running;
  assert.equal(r.triggers.running, null);
});

test('failed sweeps release single flight and run the queued collect next', async t => {
  const r = rig(t); let reject;
  r.sweep.sweep = input => {
    r.calls.push(input);
    if (r.calls.length === 1) return new Promise((_, fail) => { reject = fail; });
    return Promise.resolve({ removed: 0 });
  };
  const first = r.triggers.manual(); await settle();
  await r.triggers.collected({ agent: 'side', phase: 'end' });
  reject(new Error('failure')); await assert.rejects(first); await settle();
  assert.equal(r.calls.length, 2); assert.equal(r.triggers.running, null);
});

test('daily uses local 05:00 and a slept-over deadline fires once, timers are unrefed', async t => {
  const r = rig(t, { last: new Date(2026, 10, 10, 4, 59).toISOString() });
  const timer = r.triggers.dailyTimer;
  assert.equal(new Date(timer.at).getHours(), 5); assert.equal(new Date(timer.at).getMinutes(), 0);
  assert.ok([...r.timers].every(item => item.unrefed));
  r.advance(timer.at + 2 * 86400000 + 3600000);
  await r.fire(timer);
  assert.equal(r.calls.length, 1); assert.equal(r.calls[0].source, 'daily');
  assert.ok(r.triggers.dailyTimer.at > timer.at + 2 * 86400000 + 3600000);
  assert.equal(r.timers.size, 1);
});

for (const last of [null, '2026-11-08T00:00:00Z']) {
  test(`startup catches up once after two minutes (${last || 'never scanned'})`, async t => {
    const r = rig(t, { last });
    const timer = r.triggers.startupTimer;
    assert.equal(timer.at - new Date(2026, 10, 10, 4, 59).getTime(), 120000);
    r.advance(timer.at); await r.fire(timer);
    assert.equal(r.calls.length, 1); assert.equal(r.calls[0].source, 'daily');
    assert.equal(r.triggers.startupTimer, null);
  });
}

test('wall-clock checks catch sleep across 05:00 once after a 04:00 full scan', async t => {
  const atFour = new Date(2026, 10, 10, 4).getTime();
  const r = rig(t, { last: new Date(atFour).toISOString(), instant: atFour });
  assert.equal(r.triggers.startupTimer, undefined);
  const asleepTimer = r.triggers.dailyTimer;
  assert.ok(asleepTimer.at <= atFour + 60000);
  r.advance(new Date(2026, 10, 10, 9).getTime()); await r.fire(asleepTimer);
  assert.deepEqual(r.calls, [{ source: 'daily', orderIds: undefined }]);
  const nextCheck = r.triggers.dailyTimer; r.advance(nextCheck.at); await r.fire(nextCheck);
  assert.equal(r.calls.length, 1);
});

test('a completed manual full scan satisfies an overdue 05:00 wall-clock check', async t => {
  const atFour = new Date(2026, 10, 10, 4).getTime();
  const r = rig(t, { last: new Date(atFour).toISOString(), instant: atFour });
  const asleepTimer = r.triggers.dailyTimer;
  r.advance(new Date(2026, 10, 10, 9).getTime()); await r.triggers.manual();
  await r.fire(asleepTimer);
  assert.deepEqual(r.calls, [{ source: 'manual', orderIds: undefined }]);
});

test('collect does not replace the last full scan or suppress startup catchup', async t => {
  const last = '2026-11-08T00:00:00Z'; const r = rig(t, { last });
  const original = fs.readFileSync(r.triggers.stateFile, 'utf8');
  await r.triggers.collected({ agent: 'side', phase: 'end' });
  assert.equal(fs.readFileSync(r.triggers.stateFile, 'utf8'), original);
  const startup = r.triggers.startupTimer; r.advance(startup.at); await r.fire(startup);
  assert.deepEqual(r.calls.map(row => row.source), ['collect', 'daily']);
  assert.notEqual(fs.readFileSync(r.triggers.stateFile, 'utf8'), original);
});

test('stopped full sweeps do not update the last completed full-scan time', async t => {
  const r = rig(t, { last: '2026-11-08T00:00:00Z' });
  const original = fs.readFileSync(r.triggers.stateFile, 'utf8');
  for (const stopped of ['读不到单', '读不出此刻在用的目录', '恢复清单写不进去']) {
    r.sweep.sweep = async () => ({ removed: 0, stopped });
    await r.triggers.manual();
    assert.equal(fs.readFileSync(r.triggers.stateFile, 'utf8'), original);
  }
  r.sweep.sweep = async () => ({ removed: 0, stopped: null });
  await r.triggers.manual();
  assert.notEqual(fs.readFileSync(r.triggers.stateFile, 'utf8'), original);
});

test('recent scan does not get startup catchup and an intervening scan cancels the need', async t => {
  const r = rig(t, { last: new Date(2026, 10, 10, 4, 0).toISOString() });
  assert.equal(r.triggers.startupTimer, undefined);
  const overdue = rig(t);
  await overdue.triggers.manual();
  const timer = overdue.triggers.startupTimer;
  overdue.advance(timer.at); await overdue.fire(timer);
  assert.equal(overdue.calls.length, 1);
});

test('manager destroy immediately stops new work and does not wait for or replay in-flight work', async t => {
  const r = rig(t); let finish;
  r.sweep.sweep = input => { r.calls.push(input); return new Promise(resolve => { finish = resolve; }); };
  const inFlight = r.triggers.manual(); await settle();
  await r.triggers.collected({ agent: 'side', phase: 'end' });
  r.manager.emit('manager:destroy');
  assert.equal(r.sweep.stopped, true); assert.equal(r.timers.size, 0);
  assert.equal(r.triggers.pending.size, 0);
  assert.throws(() => r.triggers.manual(), error => error.statusCode === 503);
  r.triggers.daily(); await r.triggers.collected({ agent: 'side', phase: 'end' });
  finish({ removed: 0 }); await inFlight;
  assert.equal(r.calls.length, 1); assert.equal(fs.existsSync(r.triggers.stateFile), false);
  assert.match(r.logs.at(-1).text, /不等在途/);
  const restarted = rig(t);
  assert.equal(restarted.triggers.pending.size, 0);
});

test('a late collect read failure after shutdown never appends to the closed logbook', async t => {
  const r = rig(t); let fail;
  r.sides.threads.threadOrders = () => new Promise((resolve, reject) => { fail = reject; });
  r.manager.emit('side:collect', { agent: 'side', phase: 'end' }); await settle();
  r.manager.emit('manager:destroy');
  r.triggers.logbook.append = () => { throw new Error('logbook is already closed'); };
  fail(new Error('thread read failed')); await settle();
  assert.deepEqual(r.calls, []);
});

test('AgentManager destroy signal precedes runtime destruction', async () => {
  const manager = new AgentManager([]);
  const calls = [];
  manager.on('manager:destroy', () => calls.push('signal'));
  manager.instances.set('x', {
    _sessionLedger: savedSessionLedger(),
    destroy() { calls.push('runtime'); return true; },
  });
  const destroyed = manager.destroyAll();
  assert.deepEqual(calls, ['signal', 'runtime']);
  await destroyed;
});
