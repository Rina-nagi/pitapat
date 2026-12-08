const test = require('node:test');
const assert = require('node:assert');
const GroupInterjection = require('../src/lib/group-interjection');

class FakeTimers {
  constructor() { this.now = 0; this.tasks = []; }
  setTimeout(fn, delay) {
    const task = { fn, at: this.now + delay, cleared: false, unrefed: false };
    task.unref = () => { task.unrefed = true; };
    this.tasks.push(task);
    return task;
  }
  clearTimeout(task) { task.cleared = true; }
  active() { return this.tasks.filter(task => !task.cleared); }
  runNext() {
    const task = this.active().sort((a, b) => a.at - b.at)[0];
    assert.ok(task, 'expected an active timer');
    task.cleared = true;
    this.now = task.at;
    task.fn();
  }
}

function harness({ senders = ['human'], fallbackMinutes = 10, appGroup = false,
  eligible = true, transport = 'local', runner = 'pi', outcome = 'delivered', settings = true,
  followup = async () => 'done' } = {}) {
  const timers = new FakeTimers();
  const logs = [];
  const interjections = [];
  const runtime = {
    currentTurnIsAppGroup: () => appGroup,
    interject(message, opts) {
      interjections.push({ message, opts });
      if (!eligible) return null;
      if (outcome === 'throw') throw new Error('gone');
      if (outcome === 'requeued') {
        opts.onInterjectionStatus('requeued', 'session-a');
        return Promise.resolve({ skipped: 'stale' });
      }
      opts.onInterjectionStatus(outcome, 'session-a', false, outcome === 'delivered' ? 'turn-a' : undefined);
      return Promise.resolve({
        delivered: outcome === 'delivered', status: outcome, localSessionId: 'session-a',
        ...(outcome === 'delivered' ? { turnId: 'turn-a' } : {}),
      });
    },
  };
  const manager = {
    get: () => ({ id: 'window-a', transport, runner }),
    runtime: () => runtime,
  };
  const owner = new GroupInterjection({
    manager,
    settings: settings ? { get: () => ({ senders, fallbackMinutes }) } : null,
    say: (level, text, meta) => logs.push({ level, text, meta }),
    followup,
    timers,
    now: () => timers.now,
  });
  const track = (sender = 'human', freshness = null, groupTurn = null, onDelivered = null,
    immediateInterjection = false) => owner.track({
    windowId: 'window-a', sender, message: '[group] human: hello', freshness, groupTurn, onDelivered,
    immediateInterjection,
  });
  return { owner, timers, logs, interjections, runtime, manager, track };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('the life table keeps every App-group sender/state cell distinct', async (t) => {
  const cells = [
    { name: 'idle listed', idle: true, sender: 'human', fallback: 10, expected: 'normal' },
    { name: 'idle unlisted before', idle: true, sender: 'system', fallback: 10, expected: 'normal' },
    { name: 'idle unlisted due', idle: true, sender: 'system', fallback: 1, due: true, expected: 'normal' },
    { name: 'idle fallback off', idle: true, sender: 'system', fallback: null, expected: 'normal' },
    { name: 'App group listed', appGroup: true, sender: 'human', fallback: 10, expected: 'interject-no-followup' },
    { name: 'App group unlisted before', appGroup: true, sender: 'system', fallback: 10, expected: 'timer' },
    { name: 'App group unlisted due', appGroup: true, sender: 'system', fallback: 1, due: true, expected: 'interject-no-followup' },
    { name: 'App group fallback off', appGroup: true, sender: 'system', fallback: null, expected: 'timer' },
    { name: 'DM listed', sender: 'human', fallback: 10, expected: 'interject-followup' },
    { name: 'DM unlisted before', sender: 'system', fallback: 10, expected: 'timer' },
    { name: 'DM unlisted due', sender: 'system', fallback: 1, due: true, expected: 'interject-followup' },
    { name: 'DM fallback off', sender: 'system', fallback: null, expected: 'timer' },
    { name: 'visible background listed', sender: 'human', fallback: 10, expected: 'interject-followup' },
    { name: 'visible background unlisted before', sender: 'system', fallback: 10, expected: 'timer' },
    { name: 'visible background unlisted due', sender: 'system', fallback: 1, due: true, expected: 'interject-followup' },
    { name: 'visible background fallback off', sender: 'system', fallback: null, expected: 'timer' },
    { name: 'hidden listed', eligible: false, sender: 'human', fallback: 10, expected: 'timer' },
    { name: 'hidden unlisted before', eligible: false, sender: 'system', fallback: 10, expected: 'timer' },
    { name: 'hidden unlisted due', eligible: false, sender: 'system', fallback: 1, due: true, expected: 'retry' },
    { name: 'hidden fallback off', eligible: false, sender: 'system', fallback: null, expected: 'timer' },
    { name: 'waiting approval listed', eligible: false, sender: 'human', fallback: 10, expected: 'timer' },
    { name: 'waiting approval unlisted before', eligible: false, sender: 'system', fallback: 10, expected: 'timer' },
    { name: 'waiting approval unlisted due', eligible: false, sender: 'system', fallback: 1, due: true, expected: 'retry' },
    { name: 'waiting approval fallback off', eligible: false, sender: 'system', fallback: null, expected: 'timer' },
    { name: 'wash/login lock listed', eligible: false, sender: 'human', fallback: 10, expected: 'timer' },
    { name: 'wash/login lock unlisted before', eligible: false, sender: 'system', fallback: 10, expected: 'timer' },
    { name: 'wash/login lock unlisted due', eligible: false, sender: 'system', fallback: 1, due: true, expected: 'retry' },
    { name: 'wash/login lock fallback off', eligible: false, sender: 'system', fallback: null, expected: 'timer' },
  ];

  for (const cell of cells) {
    await t.test(cell.name, async () => {
      let followups = 0;
      const h = harness({
        appGroup: cell.appGroup, eligible: cell.eligible !== false,
        fallbackMinutes: cell.fallback, followup: async () => { followups++; },
      });
      const record = h.track(cell.sender);
      if (cell.due) h.timers.now = 60_000;
      if (cell.idle) h.owner.started(record);
      h.owner.queued(record);
      await flush();
      const activeTimers = h.timers.active();
      const actual = record.delivered
        ? (followups ? 'interject-followup' : 'interject-no-followup')
        : (activeTimers.some(task => task.at - h.timers.now === 60_000) && cell.due ? 'retry'
          : (activeTimers.length ? 'timer' : (cell.idle ? 'normal' : 'queued')));
      assert.equal(actual, cell.expected);
      h.owner.destroy();
    });
  }
});

test('fallback timers are single, unrefed, re-read settings, and clear when the turn starts', () => {
  let fallbackMinutes = 10;
  const h = harness();
  h.owner.settings.get = () => ({ senders: [], fallbackMinutes });
  const changed = h.track('system');
  h.owner.queued(changed);
  assert.equal(h.timers.active().length, 1);
  assert.equal(h.timers.active()[0].unrefed, true);
  h.owner.queued(changed);
  assert.equal(h.timers.active().length, 1, 'one queued message owns at most one timer');
  fallbackMinutes = null;
  h.timers.runNext();
  assert.equal(h.interjections.length, 0, 'the timer reads the now-disabled fallback instead of its old value');
  assert.equal(h.timers.active().length, 1, 'fallback-off messages still poll settings once a minute');
  h.owner.started(changed);

  fallbackMinutes = 10;
  const started = h.track('system');
  h.owner.queued(started);
  h.owner.started(started);
  assert.equal(h.timers.active().length, 0);
});

test('queued messages re-read changed settings within one minute', () => {
  let settings = { senders: [], fallbackMinutes: 10 };
  const h = harness();
  h.owner.settings.get = () => settings;
  h.owner.queued(h.track('system'));
  h.timers.runNext();
  settings = { senders: [], fallbackMinutes: 1 };
  h.timers.runNext();
  assert.equal(h.timers.now, 120_000);
  assert.equal(h.interjections.length, 1);

  settings = { senders: [], fallbackMinutes: null };
  const listed = h.track('human');
  h.owner.queued(listed);
  settings = { senders: ['human'], fallbackMinutes: null };
  h.timers.runNext();
  assert.equal(h.interjections.length, 2);
});

test('system does not interject before fallback without the per-message flag', () => {
  const h = harness({ senders: ['system'], fallbackMinutes: 10 });
  h.owner.queued(h.track('system'));
  assert.equal(h.interjections.length, 0);
  assert.equal(h.timers.active()[0].at, 60_000);
});

test('the per-message flag interjects immediately without settings and retries after one minute when unavailable', () => {
  for (const settings of [true, false]) {
    const h = harness({ settings });
    h.owner.queued(h.track('system', null, null, null, true));
    assert.equal(h.interjections.length, 1, `settings=${settings}`);
    assert.equal(h.timers.active().length, 0);
  }

  const unavailable = harness({ eligible: false, settings: false });
  unavailable.owner.queued(unavailable.track('system', null, null, null, true));
  assert.equal(unavailable.interjections.length, 1);
  assert.equal(unavailable.timers.active()[0].at, 60_000);
  unavailable.timers.runNext();
  assert.equal(unavailable.interjections.length, 2);
});

test('system always uses fallback even when listed', async () => {
  const due = harness({ senders: ['system'], fallbackMinutes: 10 });
  due.owner.queued(due.track('system'));
  assert.equal(due.interjections.length, 0);
  for (let minute = 0; minute < 10; minute++) due.timers.runNext();
  await flush();
  assert.equal(due.interjections.length, 1);
  assert.equal(JSON.parse(due.logs[0].text).mode, 'fallback');

  const disabled = harness({ senders: ['system'], fallbackMinutes: null });
  disabled.owner.queued(disabled.track('system'));
  disabled.timers.runNext();
  assert.equal(disabled.interjections.length, 0);
});

test('a stale fallback message is dropped before an interjection attempt', () => {
  let stale = false;
  let checks = 0;
  const h = harness({ senders: [], fallbackMinutes: 1 });
  const record = h.track('system', () => {
    checks++;
    return stale ? { skip: true, reason: 'closed' } : null;
  });
  h.owner.queued(record);
  stale = true;
  h.timers.runNext();
  assert.equal(checks, 2);
  assert.equal(h.interjections.length, 0);
  assert.equal(record.finished, true);
});

test('a freshness exception fails open for an interjection attempt', () => {
  const h = harness();
  h.owner.queued(h.track('human', () => { throw new Error('probe'); }));
  assert.equal(h.interjections.length, 1);
  assert.equal(h.logs.filter(entry => entry.level === 'error').length, 1);
});

test('a group message that became the active turn is not interjected into itself', () => {
  const h = harness();
  h.runtime.currentJob = { opts: { groupTurn: 'same-turn' } };
  h.owner.queued(h.track('human', null, 'same-turn'));
  assert.equal(h.interjections.length, 0);
  assert.equal(h.logs.length, 0);
  assert.equal(h.timers.active().length, 0);
});

test('a visible background turn with no currentJob still accepts an interjection', () => {
  const h = harness();
  h.runtime.currentJob = null;
  h.owner.queued(h.track());
  assert.equal(h.interjections.length, 1);
});

test('a listed sender that cannot interject retries even with fallback disabled', () => {
  const h = harness({ fallbackMinutes: null, eligible: false });
  h.owner.queued(h.track());
  assert.equal(h.interjections.length, 1);
  assert.equal(h.timers.active().length, 1);
  assert.equal(h.timers.active()[0].at, 60_000);
});

test('a due fallback that cannot interject retries one minute later until the normal turn starts', () => {
  const h = harness({ senders: [], fallbackMinutes: 1, eligible: false });
  const record = h.track('system');
  h.owner.queued(record);
  h.timers.runNext();
  assert.equal(h.interjections.length, 1);
  assert.equal(h.timers.active().length, 1);
  assert.equal(h.timers.active()[0].at - h.timers.now, 60_000);
  h.owner.started(record);
  assert.equal(h.timers.active().length, 0);
});

test('delivered interjections stale the ordinary queue; requeued copies stale themselves instead', async () => {
  const delivered = harness();
  const record = delivered.track();
  delivered.owner.queued(record);
  await flush();
  assert.deepEqual(delivered.owner.freshness(record), { skip: true, reason: 'app_group_interjected' });

  const requeued = harness({ outcome: 'requeued' });
  const retained = requeued.track();
  requeued.owner.queued(retained);
  await flush();
  assert.equal(requeued.owner.freshness(retained), null, 'the original queued message remains live');
  assert.deepEqual(requeued.interjections[0].opts.freshness(), {
    skip: true, reason: 'app_group_interjection_copy',
  });
});

test('a delivered interjection marks the ordinary group delivery exactly once, with the turn that took it', async () => {
  const sessions = [];
  const h = harness();
  h.owner.queued(h.track('human', null, null, (session, turnId) => sessions.push([session, turnId])));
  await flush();
  assert.deepEqual(sessions, [['session-a', 'turn-a']]);
});

test('a delivery the runtime only reports through its result still names the turn', async () => {
  const sessions = [];
  const h = harness();
  h.runtime.interject = () => Promise.resolve({ delivered: true, localSessionId: 'session-a', turnId: 'turn-b' });
  h.owner.queued(h.track('human', null, null, (session, turnId) => sessions.push([session, turnId])));
  await flush();
  assert.deepEqual(sessions, [['session-a', 'turn-b']]);
});

test('delivery-time turn ownership decides whether a group follow-up is needed', async () => {
  let appGroup = true;
  let status;
  let followups = 0;
  const h = harness({ appGroup: true, followup: async () => { followups++; } });
  h.runtime.currentTurnIsAppGroup = () => appGroup;
  h.runtime.interject = (_message, opts) => {
    status = opts.onInterjectionStatus;
    return new Promise(() => {});
  };
  h.owner.queued(h.track());
  appGroup = false;
  status('delivered');
  await flush();
  assert.equal(followups, 1);
});

test('a requeued fallback attempt releases its gate and retries later', async () => {
  const h = harness({ senders: [], fallbackMinutes: 1, outcome: 'requeued' });
  const record = h.track('system');
  h.timers.now = 60_000;
  h.owner.queued(record);
  await flush();
  assert.equal(record.attempting, false);
  assert.equal(h.timers.active().length, 1);
  assert.equal(h.timers.active()[0].at - h.timers.now, 60_000);
});

test('undelivered fallback attempts keep the ordinary message and retry later', async () => {
  const h = harness({ senders: [], fallbackMinutes: 1, outcome: 'undelivered' });
  const record = h.track('system');
  h.timers.now = 60_000;
  h.owner.queued(record);
  await flush();
  assert.equal(h.owner.freshness(record), null);
  assert.equal(h.timers.active().length, 1);
  assert.equal(h.timers.active()[0].at - h.timers.now, 60_000);
});

test('external staleness and a vanished window clear the owned timer', () => {
  const stale = harness({ senders: [], fallbackMinutes: 10 });
  const record = stale.track('system', () => ({ skip: true, reason: 'closed' }));
  stale.owner.queued(record);
  assert.deepEqual(stale.owner.freshness(record), { skip: true, reason: 'closed' });
  assert.equal(stale.timers.active().length, 0);

  const gone = harness({ senders: [], fallbackMinutes: 1 });
  const pending = gone.track('system');
  gone.owner.queued(pending);
  gone.manager.get = () => null;
  gone.timers.runNext();
  assert.equal(gone.timers.active().length, 0);
});

test('three deliveries in one visible non-group round queue exactly one follow-up', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let followups = 0;
  const h = harness({ followup: () => { followups++; return held; } });
  for (let index = 0; index < 3; index++) h.owner.queued(h.track());
  await flush();
  assert.equal(followups, 1);
  release();
  await held;
});

test('exec, remote, and terminal windows keep their existing non-interjection behavior', () => {
  for (const config of [
    { runner: 'exec', transport: 'local' },
    { runner: 'pi', transport: 'remote' },
    { runner: 'pi', transport: 'terminal' },
  ]) {
    const h = harness(config);
    h.owner.queued(h.track());
    assert.equal(h.interjections.length, 0);
    assert.equal(h.timers.active().length, 0);
  }
});

test('logs are redacted and distinguish App-group attempts from the home bridge', async () => {
  const h = harness();
  h.owner.queued(h.track());
  await flush();
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].meta.kind, 'app-group-interjection');
  assert.doesNotMatch(h.logs[0].text, /hello/);
  const payload = JSON.parse(h.logs[0].text);
  assert.deepEqual(Object.keys(payload).sort(),
    ['count', 'mode', 'status', 'waitedMs', 'window'].sort());
  assert.deepEqual(payload, {
    window: 'window-a', count: 1, mode: 'sender-list', waitedMs: 0, status: 'delivered',
  });
});

test('a message that never reached the runtime logs no line on its first attempt', () => {
  const h = harness();
  h.manager.runtime = () => { throw new Error('cold start'); };
  const record = h.track();
  h.owner.queued(record);
  assert.equal(h.logs.length, 0, 'the first attempt is silent');
  h.timers.runNext();
  assert.equal(h.logs.length, 1, 'the retry logs the single failure line');
  assert.equal(JSON.parse(h.logs[0].text).status, 'unavailable');
  h.timers.runNext();
  assert.equal(h.logs.length, 1, 'further failures do not log again');
});

test('a failed message logs one line across different failure statuses then one delivered line', async () => {
  let stage = 0;
  const h = harness();
  h.runtime.interject = (message, opts) => {
    if (stage === 0) return null;
    const status = stage === 1 ? 'undelivered' : 'delivered';
    opts.onInterjectionStatus(status);
    return Promise.resolve({ status, delivered: status === 'delivered' });
  };
  const record = h.track();
  h.owner.queued(record);
  await flush();
  stage = 1;
  h.timers.runNext();
  await flush();
  assert.equal(h.logs.length, 1, 'unavailable then undelivered is still one failure line');
  assert.equal(JSON.parse(h.logs[0].text).status, 'undelivered');
  stage = 2;
  h.timers.runNext();
  await flush();
  assert.equal(h.logs.length, 2);
  assert.equal(JSON.parse(h.logs[1].text).status, 'delivered');
});
