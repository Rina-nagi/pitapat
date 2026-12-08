const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ClaudeLoginExpiry = require('../src/lib/claude-login-expiry');

function fakeClock() {
  const timers = [];
  return {
    timers,
    setTimeout(fn, delay) {
      const timer = { fn, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { timer.cleared = true; },
    next() { return timers.find(timer => !timer.cleared && !timer.ran); },
    runNext() {
      const timer = this.next();
      assert.ok(timer, 'expected a scheduled probe');
      timer.ran = true;
      timer.fn();
      return timer;
    },
  };
}

function config(id, claudeHome) {
  return {
    id, displayName: `Window ${id}`, runner: 'claude',
    claudeHomeExplicit: claudeHome !== undefined,
    claudeHome: claudeHome || '/unused/default',
  };
}

test('Claude login expiry owns account locks, one push, exact status and account-scoped release', () => {
  const clock = fakeClock();
  const notifications = [];
  const changes = [];
  const now = new Date('2026-10-23T12:00:00.000Z');
  const owner = new ClaudeLoginExpiry({
    provider: async () => ({ loggedIn: false }), clock, now: () => now,
    notify: (...args) => notifications.push(args),
  });
  const accountDir = path.resolve('/tmp/mou312/account');
  const first = owner.register(config('a', accountDir), needed => changes.push(['a', needed]));
  const second = owner.register(config('b', path.join(accountDir, '.')), needed => changes.push(['b', needed]));
  const defaultAccount = owner.register(config('default'), needed => changes.push(['default', needed]));

  assert.equal(clock.next(), undefined, 'an unlocked account has no probe');
  assert.equal(first.required('Login expired · Please run /login'), true);
  assert.equal(second.required('Not logged in · Please run /login'), true);
  assert.equal(first.required('duplicate'), false);
  assert.deepEqual(first.status(), {
    needed: true, provider: 'claude', since: now.toISOString(),
    message: 'Login expired · Please run /login',
  });
  assert.deepEqual(notifications, [['login', 'a', 'Window a']]);
  assert.equal(clock.timers.length, 1, 'same-account windows share one probe');
  assert.equal(owner.complete('/tmp/mou312/other'), 0);
  assert.equal(first.locked(), true);
  assert.equal(owner.complete(accountDir), 2);
  assert.equal(first.status(), null);
  assert.equal(second.status(), null);
  assert.equal(clock.timers[0].cleared, true);
  assert.deepEqual(changes, [['a', true], ['b', true], ['a', false], ['b', false]]);

  defaultAccount.required('Not logged in');
  assert.equal(notifications.length, 2, 'a different account has its own push');
  assert.equal(owner.complete(null), 1);
  first.required('Expired again');
  assert.equal(notifications.length, 3, 'a later expiry can push again after release');
  first.close();
  second.close();
  defaultAccount.close();
});

test('Claude login expiry probes only while locked and releases all windows when login returns', async () => {
  const clock = fakeClock();
  const statuses = [{ loggedIn: false }, { loggedIn: true }];
  const changes = [];
  const owner = new ClaudeLoginExpiry({
    provider: async () => statuses.shift(), notify: async () => {}, clock,
  });
  const first = owner.register(config('a'), needed => changes.push(['a', needed]));
  const second = owner.register(config('b'), needed => changes.push(['b', needed]));
  first.required('expired');
  second.required('expired');
  assert.equal(clock.runNext().delay, 5 * 60 * 1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.locked(), true);
  assert.equal(clock.timers.length, 2, 'failed status schedules the next five-minute probe');
  clock.runNext();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.locked(), false);
  assert.equal(second.locked(), false);
  assert.equal(clock.next(), undefined, 'release leaves no probe behind');
  assert.deepEqual(changes, [['a', true], ['b', true], ['a', false], ['b', false]]);
});
