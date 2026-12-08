'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadServerProcess, child, flush } = require('./server-process-fixture.cjs');
const BackendWatchdog = require('../desktop/main/BackendWatchdog');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const DeviceService = require('../desktop/main/DeviceService');

function timedWatchdogFixture() {
  let monotonic = 0;
  let wall = Date.parse('2026-10-28T00:00:00.000Z');
  let nextTimer = 1;
  const timers = new Map();
  const setTimer = (callback, delay) => {
    const handle = { id: nextTimer++, at: monotonic + delay, callback, unref() {} };
    timers.set(handle.id, handle);
    return handle;
  };
  const clearTimer = handle => timers.delete(handle?.id);
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  class TimedWatchdog extends BackendWatchdog {
    constructor(options) {
      super({ ...options, now: () => monotonic, wallNow: () => wall, setTimer, clearTimer });
    }
  }
  return {
    Watchdog: TimedWatchdog,
    async advance(ms) {
      const target = monotonic + ms;
      while (true) {
        const due = [...timers.values()].filter(timer => timer.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        wall += due.at - monotonic;
        monotonic = due.at;
        timers.delete(due.id);
        due.callback();
        await flush();
      }
      wall += target - monotonic;
      monotonic = target;
      await flush();
    },
  };
}

function mutableDate(initial) {
  let current = Date.parse(initial);
  class TestDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [current]));
    }
    static now() { return current; }
  }
  return {
    Date: TestDate,
    set(value) { current = Date.parse(value); },
  };
}

const incident = {
  lastHealthyAt: '2026-10-28T00:00:00.000Z',
  stuckForMs: 60_000,
};

test('the watchdog SIGKILLs only the current ready backend and onExit owns the restart', () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const current = child(4242);
  const launches = [];
  server.launch = reason => launches.push(reason);
  server.process = current;
  server.status = { state: 'ready', detail: null };
  server.backendWatchdog.start();
  server.backendWatchdog.trigger(incident);

  assert.deepEqual(state.kills, [[4242, 'SIGKILL']]);
  assert.equal(server.pendingStuckReport.stuckSeconds, 60);
  assert.equal(server.pendingStuckReport.crashCount, 1);
  const reportId = server.pendingStuckReport.id;
  assert.equal(server.crashes, 0);

  server.onExit(current, null);
  assert.equal(server.pendingStuckReport.id, reportId);
  assert.equal(server.crashes, 1);
  assert.equal(server.status.state, 'restarting');
  const restartTimer = state.timers.find(timer => timer.delay === 250);
  assert.notEqual(restartTimer, undefined);
  restartTimer.callback();
  assert.deepEqual(launches, ['restarting']);
});

test('an exited backend pid is never killed and a stuck generation kills at most once', () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const current = child(5252);
  server.process = current;
  server.status = { state: 'ready', detail: null };
  server.backendWatchdog.start();
  server.backendWatchdog.trigger(incident);
  server._backendStuck(incident);
  assert.deepEqual(state.kills, [[5252, 'SIGKILL']]);

  const next = child(undefined);
  server.process = next;
  server.status = { state: 'ready', detail: null };
  server._backendStuck(incident);
  assert.deepEqual(state.kills, [[5252, 'SIGKILL']]);
});

test('这台已经有后台在跑：不起三回，直接停下给出这一种失败', () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.ensureWindow = () => {};
  const launches = [];
  server.launch = reason => launches.push(reason);
  const current = child(4321);
  server.process = current;
  server.stderr = [
    '',
    'startup refused: 这台电脑上已经有后台在跑（后台版，PID 999，http://127.0.0.1:8787），先停掉它再打开桌面 App',
    '',
  ];
  server.onExit(current, 1);

  assert.equal(server.crashes, 0, '这一种不是崩溃，⛔ 计进重启次数');
  assert.equal(state.timers.some(timer => timer.delay === 250), false, '⛔ 再起一次');
  assert.deepEqual(launches, []);
  assert.equal(server.status.state, 'error');
  assert.equal(server.deviceStatus().failure.kind, 'server_active');
  assert.match(server.deviceStatus().failure.message, /这台电脑上已经有后台在跑/);
});

test('three crash exits stop in error and a manual restart clears the crash count', async () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.ensureWindow = () => {};
  server.launch = () => {};
  for (let index = 0; index < 3; index += 1) {
    const current = child(6000 + index);
    server.process = current;
    server.backendWatchdog.start();
    server.onExit(current, 7);
    if (index < 2) assert.equal(server.deviceStatus().failure, null);
  }
  assert.equal(server.crashes, 3);
  assert.equal(server.status.state, 'error');
  assert.match(server.status.detail, /Server exited with code 7/);
  assert.equal(server.deviceStatus().failure.kind, 'unknown');
  assert.match(server.deviceStatus().failure.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(state.timers.filter(timer => timer.delay === 250).length, 2);
  assert.equal(server.backendWatchdog.starts, 3);
  assert.equal(server.backendWatchdog.running, false);

  await server.restart();
  assert.equal(server.crashes, 0);
});

test('three fork failures publish one redacted classified failure only when giving up', () => {
  const secret = ['sk', 'fake-secret-value'].join('-');
  const hex = '0123456789abcdef0123456789abcdef01234567';
  const error = new Error(`Cannot find module ${secret} ${hex} Bearer bearer-secret`);
  error.code = 'MODULE_NOT_FOUND';
  const state = loadServerProcess({ forkImpl: () => { throw error; } });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.ensureWindow = () => {};

  server.launch();
  assert.equal(server.deviceStatus().failure, null);
  state.timers.find(timer => timer.delay === 250).callback();
  assert.equal(server.deviceStatus().failure, null);
  state.timers.filter(timer => timer.delay === 250).at(-1).callback();

  const failure = server.deviceStatus().failure;
  assert.equal(failure.kind, 'missing_dependency');
  assert.doesNotMatch(failure.message, new RegExp(`${secret}|${hex}|bearer-secret`));
  assert.match(server.status.detail, /Cannot find module/);
});

test('App failure redacts JSON source text while retaining config classification', () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.ensureWindow = () => {};
  const detail = 'startup refused: Unexpected token \'h\', ..."assword": \nhunter2-ve"... is not valid JSON';
  for (let index = 0; index < 3; index += 1) {
    const current = child(6050 + index);
    server.process = current;
    server.stderr = [detail];
    server.onExit(current, 1);
  }
  assert.equal(server.deviceStatus().failure.kind, 'config_invalid');
  assert.doesNotMatch(server.deviceStatus().failure.message, /hunter2|assword/);
  assert.match(server.deviceStatus().failure.message, /is not valid JSON/);
});

test('health timeout is explicit on the third crash, ready clears it, and intentional exit keeps it', async () => {
  let healthy = false;
  const state = loadServerProcess({
    fetchImpl: async (_url, options = {}) => {
      if (healthy) {
        return { ok: true, json: async () => ({ ok: true, version: 'test', capabilities: [] }) };
      }
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.ensureWindow = () => {};
  server.crashes = 2;
  server.port = 1234;
  const timedOut = child(6100);
  server.process = timedOut;
  timedOut.once('exit', code => server.onExit(timedOut, code));
  const waiting = server.waitForHealth(timedOut);
  await flush();
  state.timers.find(timer => timer.delay === state.BackendStartup.MAX_WAIT_MS).callback();
  await waiting;
  assert.equal(server.deviceStatus().failure.kind, 'health_timeout');

  healthy = true;
  const ready = child(6101);
  server.process = ready;
  await server.waitForHealth(ready);
  assert.equal(server.deviceStatus().failure, null);

  const existing = { at: '2026-11-02T00:00:00.000Z', kind: 'unknown', message: 'old' };
  server.failure = existing;
  const intentional = child(6102);
  server.process = intentional;
  server.intentional.add(intentional);
  server.onExit(intentional, 0);
  assert.equal(server.deviceStatus().failure, existing);

  const stopping = child(6103);
  server.process = stopping;
  server.failure = existing;
  server.stopping = true;
  server.onExit(stopping, 0);
  assert.equal(server.deviceStatus().failure, existing);
});

test('local backend tail reads the log path from the real ServerProcess config', async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-local-tail-'));
  const state = loadServerProcess({ userData });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const dataDir = path.join(userData, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(server.configFile, JSON.stringify({ dbPath: 'data/mousecrew.db' }));
  const logFile = path.join(dataDir, 'server-log.jsonl');
  fs.writeFileSync(logFile, `${Array.from({ length: 65 }, (_, index) => `real-${index}`).join('\n')}\n`);
  const contents = { isDestroyed: () => false, mainFrame: {} };
  const window = { isDestroyed: () => false, webContents: contents };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const service = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(userData, 'devices.json') }),
    server,
    mainWindow: () => window,
    sendEvent: () => {},
    restartLocal: async () => {},
    socketRoot: path.join(userData, 'sockets'),
  });
  t.after(async () => {
    await service.destroy();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  const result = service.backendTail(event, 'local');
  assert.equal(server.backendLogFile(), logFile);
  assert.equal(result.log.lines.length, 60);
  assert.equal(result.log.lines[0], 'real-5');
  assert.equal(result.log.lines.at(-1), 'real-64');
});

test('manual restart at 59 seconds aborts the in-flight probe and cannot race a stuck kill', async () => {
  const timedWatchdog = timedWatchdogFixture();
  let probeCount = 0;
  let aborts = 0;
  const state = loadServerProcess({
    timedWatchdog,
    fetchImpl: async (url, options = {}) => {
      if (!url.endsWith('/healthz')) return { ok: true };
      probeCount += 1;
      if (probeCount !== 12) throw new Error('offline');
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          aborts += 1;
          reject(new Error('aborted'));
        }, { once: true });
      });
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const current = child(7000);
  let manualKills = 0;
  current.kill = () => { manualKills += 1; };
  current.on('exit', code => server.onExit(current, code));
  server.process = current;
  server.port = 1234;
  server.status = { state: 'ready', detail: null };
  server.backendWatchdog.start();
  server.launch = () => {};

  await timedWatchdog.advance(59_000);
  const restarting = server.restart();
  assert.notEqual(server.restartPromise, null);
  assert.equal(aborts, 1);
  assert.equal(manualKills, 1);
  await timedWatchdog.advance(10_000);
  assert.deepEqual(state.kills, []);

  current.emit('exit', 0);
  await restarting;
  await timedWatchdog.advance(10_000);
  assert.deepEqual(state.kills, []);
  assert.equal(server.crashes, 0);
  assert.equal(state.timers.filter(timer => timer.delay === 250).length, 0);
  assert.equal(server.backendWatchdog.running, false);
});

test('stop aborts the in-flight health request and ends real watchdog polling', async () => {
  const timedWatchdog = timedWatchdogFixture();
  let probes = 0;
  let probeSignal = null;
  const state = loadServerProcess({
    timedWatchdog,
    fetchImpl: async (url, options = {}) => {
      probes += 1;
      probeSignal = options.signal;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  server.process = child(7200);
  server.status = { state: 'ready', detail: null };
  server.backendWatchdog.start();
  await timedWatchdog.advance(0);
  assert.equal(probes, 1);
  assert.equal(probeSignal.aborted, false);

  server.stop();
  assert.equal(probeSignal.aborted, true);
  await timedWatchdog.advance(20_000);
  assert.equal(server.backendWatchdog.running, false);
  assert.equal(probes, 1);
});

test('onExit ends real watchdog polling before scheduling the existing restart', async () => {
  const timedWatchdog = timedWatchdogFixture();
  let probes = 0;
  const state = loadServerProcess({
    timedWatchdog,
    fetchImpl: async () => {
      probes += 1;
      throw new Error('offline');
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  const current = child(7300);
  server.process = current;
  server.status = { state: 'ready', detail: null };
  server.backendWatchdog.start();
  await timedWatchdog.advance(10_000);
  const beforeExit = probes;

  server.onExit(current, 7);
  await timedWatchdog.advance(20_000);
  assert.equal(server.backendWatchdog.running, false);
  assert.equal(probes, beforeExit);
});

test('an error-state backend is not killed and a later menu restart ready state watches again', async () => {
  const timedWatchdog = timedWatchdogFixture();
  let healthReady = false;
  const state = loadServerProcess({
    timedWatchdog,
    fetchImpl: async () => {
      if (!healthReady) throw new Error('offline');
      return { ok: true, json: async () => ({ ok: true, version: 'test', capabilities: [] }) };
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  server.ensureWindow = () => {};
  server.launch = () => {};
  const current = child(7400);
  server.process = current;
  server.status = { state: 'error', detail: 'status request failed' };
  server.backendWatchdog.start();

  await timedWatchdog.advance(60_000);
  assert.deepEqual(state.kills, []);
  assert.equal(server.backendWatchdog.running, false);

  await server.restart();
  healthReady = true;
  const replacement = child(7401);
  server.process = replacement;
  await server.waitForHealth(replacement);
  assert.equal(server.status.state, 'ready');
  assert.equal(server.backendWatchdog.running, true);
});

test('error and menu restart retain a pending report until the next ready backend sends it', async () => {
  const posted = [];
  const state = loadServerProcess({ fetchImpl: async (url, options = {}) => {
    if (url.endsWith('/healthz')) {
      return { ok: true, json: async () => ({ ok: true, version: 'test', capabilities: [] }) };
    }
    posted.push(JSON.parse(options.body));
    return { ok: true, status: 202 };
  } });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  server.token = 'app-token';
  server.ensureWindow = () => {};
  server.launch = () => {};
  server.pendingStuckReport = {
    id: 'backend-stuck-error', lastHealthyAt: '2026-10-28T00:00:00.000Z',
    killedAt: '2026-10-28T00:01:00.000Z', stuckSeconds: 60, crashCount: 1,
  };
  const old = child(7500);
  server.process = old;
  server.status = { state: 'error', detail: 'status request failed' };

  await server._sendPendingStuckReport(old);
  assert.equal(posted.length, 0);
  assert.equal(server.pendingStuckReport.id, 'backend-stuck-error');

  server.process = null;
  await server.restart();
  assert.equal(server.pendingStuckReport.id, 'backend-stuck-error');

  const replacement = child(7501);
  server.process = replacement;
  await server.waitForHealth(replacement);
  await flush();
  assert.deepEqual(posted.map(item => item.id), ['backend-stuck-error']);
  assert.equal(server.pendingStuckReport, null);
});

test('manual restart while a stuck-killed child exits retains its report for the next ready backend', async () => {
  const posted = [];
  const state = loadServerProcess({ fetchImpl: async (url, options = {}) => {
    if (url.endsWith('/healthz')) {
      return { ok: true, json: async () => ({ ok: true, version: 'test', capabilities: [] }) };
    }
    posted.push(JSON.parse(options.body));
    return { ok: true, status: 202 };
  } });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  server.token = 'app-token';
  server.ensureWindow = () => {};
  server.launch = () => {};
  const current = child(7550);
  server.process = current;
  server.status = { state: 'ready', detail: null };
  server.backendWatchdog.start();
  server._backendStuck(incident);
  const reportId = server.pendingStuckReport.id;

  await server.restart();
  assert.equal(server.pendingStuckReport.id, reportId);

  const replacement = child(7551);
  server.process = replacement;
  await server.waitForHealth(replacement);
  await flush();
  assert.deepEqual(posted.map(item => item.id), [reportId]);
  assert.equal(server.pendingStuckReport, null);
});

test('a report network error stays pending and the next ready backend retries it', async () => {
  const posted = [];
  const state = loadServerProcess({ fetchImpl: async (url, options = {}) => {
    if (url.endsWith('/healthz')) {
      return { ok: true, json: async () => ({ ok: true, version: 'test', capabilities: [] }) };
    }
    posted.push(JSON.parse(options.body));
    if (posted.length === 1) throw new Error('network down');
    return { ok: true, status: 202 };
  } });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  server.token = 'app-token';
  server.ensureWindow = () => {};
  server.pendingStuckReport = {
    id: 'backend-stuck-network', lastHealthyAt: '2026-10-28T00:00:00.000Z',
    killedAt: '2026-10-28T00:01:00.000Z', stuckSeconds: 60, crashCount: 1,
  };

  const first = child(7600);
  server.process = first;
  await server.waitForHealth(first);
  await flush();
  assert.equal(server.pendingStuckReport.id, 'backend-stuck-network');

  const second = child(7601);
  server.process = second;
  await server.waitForHealth(second);
  await flush();
  assert.deepEqual(posted.map(item => item.id), ['backend-stuck-network', 'backend-stuck-network']);
  assert.equal(server.pendingStuckReport, null);
});

test('a report timeout aborts that POST, stays pending, and retries on the next ready backend', async () => {
  const posted = [];
  let firstSignal = null;
  let finishFirstRequest;
  const firstRequestFinished = new Promise(resolve => { finishFirstRequest = resolve; });
  const state = loadServerProcess({ fetchImpl: (url, options = {}) => {
    if (url.endsWith('/healthz')) {
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, version: 'test', capabilities: [] }) });
    }
    posted.push(JSON.parse(options.body));
    if (posted.length === 1) {
      firstSignal = options.signal;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          finishFirstRequest();
          reject(new Error('aborted'));
        }, { once: true });
      });
    }
    return Promise.resolve({ ok: true, status: 202 });
  } });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  server.token = 'app-token';
  server.ensureWindow = () => {};
  server.pendingStuckReport = {
    id: 'backend-stuck-timeout', lastHealthyAt: '2026-10-28T00:00:00.000Z',
    killedAt: '2026-10-28T00:01:00.000Z', stuckSeconds: 60, crashCount: 1,
  };

  const first = child(7700);
  server.process = first;
  await server.waitForHealth(first);
  const timeout = state.timers.find(timer => timer.delay === 5000);
  assert.notEqual(timeout, undefined);
  assert.equal(firstSignal.aborted, false);
  timeout.callback();
  assert.equal(firstSignal.aborted, true);
  await firstRequestFinished;
  await flush();
  assert.equal(server.pendingStuckReport.id, 'backend-stuck-timeout');

  const second = child(7701);
  server.process = second;
  await server.waitForHealth(second);
  await flush();
  assert.deepEqual(posted.map(item => item.id), ['backend-stuck-timeout', 'backend-stuck-timeout']);
  assert.equal(server.pendingStuckReport, null);
});

test('ready retries one pending report with the same id until a 2xx response clears it', async () => {
  const posted = [];
  let reportAttempt = 0;
  const state = loadServerProcess({ fetchImpl: async (url, options = {}) => {
    if (url.endsWith('/healthz')) {
      return { ok: true, json: async () => ({ ok: true, version: 'test', capabilities: [] }) };
    }
    posted.push(JSON.parse(options.body));
    reportAttempt += 1;
    return { ok: reportAttempt > 1, status: reportAttempt > 1 ? 202 : 503 };
  } });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  server.token = 'app-token';
  server.ensureWindow = () => {};
  server.pendingStuckReport = {
    id: 'backend-stuck-1', lastHealthyAt: '2026-10-28T00:00:00.000Z',
    killedAt: '2026-10-28T00:01:00.000Z', stuckSeconds: 60, crashCount: 1,
  };

  const first = child(8001);
  server.process = first;
  assert.equal(server.backendWatchdog.starts, 0);
  await server.waitForHealth(first);
  await Promise.resolve();
  assert.equal(server.backendWatchdog.starts, 1);
  assert.equal(server.pendingStuckReport.id, 'backend-stuck-1');

  server.onExit(first, 7);
  const second = child(8002);
  server.process = second;
  await server.waitForHealth(second);
  await Promise.resolve();
  assert.equal(server.backendWatchdog.starts, 2);
  assert.equal(server.pendingStuckReport, null);
  assert.deepEqual(posted.map(item => item.id), ['backend-stuck-1', 'backend-stuck-1']);

  const third = child(8003);
  server.process = third;
  await server.waitForHealth(third);
  await Promise.resolve();
  assert.equal(server.backendWatchdog.starts, 3);
  assert.deepEqual(posted.map(item => item.id), ['backend-stuck-1', 'backend-stuck-1']);
});

test('three stuck kills merge with the first time and the latest incident fields before 2xx clears it', async () => {
  const clock = mutableDate('2026-10-28T00:02:30.000Z');
  const posted = [];
  const state = loadServerProcess({
    DateImpl: clock.Date,
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/healthz')) {
        return { ok: true, json: async () => ({ ok: true, version: 'test', capabilities: [] }) };
      }
      posted.push(JSON.parse(options.body));
      return { ok: posted.length > 2, status: posted.length > 2 ? 202 : 503 };
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 1234;
  server.token = 'app-token';
  server.ensureWindow = () => {};
  server.pendingStuckReport = {
    id: 'backend-stuck-a', lastHealthyAt: '2026-10-28T00:00:00.000Z',
    firstKilledAt: '2026-10-28T00:01:00.000Z', killedAt: '2026-10-28T00:01:00.000Z',
    stuckSeconds: 60, crashCount: 1, times: 1,
  };

  const first = child(8101);
  server.process = first;
  await server.waitForHealth(first);
  await flush();
  assert.equal(posted.length, 1);
  assert.equal(server.pendingStuckReport.id, 'backend-stuck-a');

  server.crashes = 4;
  clock.set('2026-10-28T00:03:00.000Z');
  server._backendStuck({ lastHealthyAt: '2026-10-28T00:02:00.000Z', stuckForMs: 75_000 });
  const mergedTwice = server.pendingStuckReport;
  assert.notEqual(mergedTwice.id, 'backend-stuck-a');
  assert.equal(mergedTwice.times, 2);
  assert.equal(mergedTwice.firstKilledAt, '2026-10-28T00:01:00.000Z');
  assert.equal(mergedTwice.killedAt, '2026-10-28T00:03:00.000Z');
  assert.equal(mergedTwice.crashCount, 5);
  assert.equal(mergedTwice.lastHealthyAt, '2026-10-28T00:02:00.000Z');
  assert.equal(mergedTwice.stuckSeconds, 75);

  const second = child(8102);
  server.process = second;
  await server.waitForHealth(second);
  await flush();
  assert.equal(posted[1].id, mergedTwice.id);
  assert.equal(posted[1].times, 2);
  assert.equal(server.pendingStuckReport.id, mergedTwice.id);

  server.crashes = 5;
  clock.set('2026-10-28T00:05:00.000Z');
  server._backendStuck({ lastHealthyAt: '2026-10-28T00:04:00.000Z', stuckForMs: 90_000 });
  const mergedThrice = server.pendingStuckReport;
  assert.notEqual(mergedThrice.id, mergedTwice.id);
  assert.equal(mergedThrice.times, 3);
  assert.equal(mergedThrice.firstKilledAt, '2026-10-28T00:01:00.000Z');
  assert.equal(mergedThrice.killedAt, '2026-10-28T00:05:00.000Z');
  assert.equal(mergedThrice.crashCount, 6);
  assert.equal(mergedThrice.lastHealthyAt, '2026-10-28T00:04:00.000Z');
  assert.equal(mergedThrice.stuckSeconds, 90);

  const third = child(8103);
  server.process = third;
  await server.waitForHealth(third);
  await flush();
  assert.equal(posted[2].id, mergedThrice.id);
  assert.equal(posted[2].times, 3);
  assert.equal(server.pendingStuckReport, null);
});

test('stop prevents an already-counting watchdog from killing the backend', () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const current = child(9000);
  server.process = current;
  server.status = { state: 'ready', detail: null };
  server.backendWatchdog.start();
  server.stop();
  server.backendWatchdog.trigger(incident);
  assert.deepEqual(state.kills, []);
});

test('on Mac manual restart waits for the old backend even beyond the App quit ceiling', async () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const current = child(9103);
  const events = [];
  current.kill = () => events.push('signal');
  server.launch = () => events.push('replacement launch');
  server.process = current;
  const restarting = server.restart();
  state.timers.find(timer => timer.delay === 10000)?.callback();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.deepEqual(events, ['signal'], 'manual restart must not launch before the old backend exit');
  assert.equal(server.process, current);
  events.push('old exit');
  current.emit('exit', 0);
  await restarting;
  assert.deepEqual(events, ['signal', 'old exit', 'replacement launch']);
});

test('on Mac App stop remains pending until the backend exits', async () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const current = child(9100);
  let signals = 0;
  current.kill = () => { signals += 1; };
  server.process = current;
  let finished = false;
  const stopping = server.stop().then(() => { finished = true; });
  await flush();
  assert.equal(signals, 1);
  assert.equal(finished, false, 'App may not quit while its backend still cleans up');
  assert.ok(state.timers.some(timer => timer.delay === 10000));
  current.emit('exit', 0);
  await stopping;
  assert.equal(finished, true);
});

test('on Mac App stop uses the existing ten-second ceiling for a backend that never exits', async () => {
  const state = loadServerProcess();
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const current = child(9101);
  let signals = 0;
  current.kill = () => { signals += 1; };
  server.process = current;
  let finished = false;
  const stopping = server.stop().then(() => { finished = true; });
  await flush();
  assert.equal(finished, false);
  state.timers.find(timer => timer.delay === 10000).callback();
  await stopping;
  assert.equal(finished, true);
  assert.equal(signals, 1);
});

test('on Mac health timeout still sends its signal without waiting for backend exit', async () => {
  const state = loadServerProcess({ fetchImpl: async (_url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }) });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const current = child(9102);
  let signals = 0;
  current.kill = () => { signals += 1; };
  server.process = current;
  const waiting = server.waitForHealth(current);
  await flush();
  state.timers.find(timer => timer.delay === state.BackendStartup.MAX_WAIT_MS).callback();
  await waiting;
  assert.equal(signals, 1);
  assert.equal(server.healthTimeouts.has(current), true);
  assert.equal(state.timers.some(timer => timer.delay === 10000), false);
});

test('on Windows the App asks the backend to shut itself down and does not kill it', async () => {
  let asked = null;
  let current = null;
  const state = loadServerProcess({
    platform: 'win32',
    fetchImpl: async (url, init) => {
      asked = { url, method: init.method, authorization: init.headers.Authorization };
      current.emit('exit', 0);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.token = 'server-token';
  server.port = 4321;
  current = child(4242);
  let kills = 0;
  current.kill = () => { kills += 1; };
  server.process = current;

  await server.stop();

  assert.deepEqual(asked, {
    url: 'http://127.0.0.1:4321/api/server/shutdown',
    method: 'POST',
    authorization: 'Bearer server-token',
  });
  assert.equal(kills, 0);
});

test('on Windows a backend that never answers is killed when the limit runs out', async () => {
  const state = loadServerProcess({
    platform: 'win32',
    fetchImpl: async () => ({ ok: false, json: async () => ({}) }),
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.token = 'server-token';
  server.port = 4321;
  const current = child(4343);
  let kills = 0;
  current.kill = () => { kills += 1; current.emit('exit', null); };
  server.process = current;

  const stopping = server.stop();
  for (let tick = 0; tick < 6; tick += 1) await flush();
  assert.equal(kills, 0);
  const blind = state.timers.find(timer => timer.delay === 3000);
  assert.notEqual(blind, undefined, 'asked but not answered waits the blind limit before killing');
  blind.callback();
  await stopping;
  assert.equal(kills, 1);
});
