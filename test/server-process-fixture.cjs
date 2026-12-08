'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

function loadServerProcess({
  fetchImpl = async () => ({ ok: true, json: async () => ({ ok: true }) }),
  timedWatchdog = null,
  DateImpl = Date,
  performanceImpl = performance,
  forkImpl = () => { throw new Error('fork not configured'); },
  getAppMetrics = () => [],
  setTimer = null,
  clearTimer = clearTimeout,
  userData = '/tmp/server-process-fixture',
  platform = 'darwin',
} = {}) {
  const watchdogs = [];
  class FakeWatchdog {
    constructor(options) {
      this.options = options;
      this.starts = 0;
      this.stops = 0;
      this.running = false;
      watchdogs.push(this);
    }
    start() { this.starts += 1; this.running = true; }
    stop() { this.stops += 1; this.running = false; }
    trigger(incident) {
      if (!this.running) return;
      this.running = false;
      this.options.onStuck(incident);
    }
  }
  const kills = [];
  const timers = [];
  const context = {
    AbortController,
    AbortSignal,
    Date: DateImpl,
    performance: performanceImpl,
    __dirname: path.join(ROOT, 'desktop', 'main'),
    clearTimeout: clearTimer,
    console,
    fetch: fetchImpl,
    process: {
      env: {}, execPath: '/test/electron', platform,
      kill: (pid, signal) => kills.push([pid, signal]),
    },
    module: { exports: {} }, exports: {},
    setTimeout: setTimer || ((callback, delay) => {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    }),
  };
  let BackendStartup;
  context.require = (specifier) => {
    if (specifier === 'electron') return {
      app: { getPath: () => userData, getAppMetrics }, utilityProcess: { fork: forkImpl },
    };
    if (specifier === './BackendWatchdog') return timedWatchdog?.Watchdog || FakeWatchdog;
    if (specifier === './BackendStartup') {
      const startup = { ...context, module: { exports: {} } };
      vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'desktop/main/BackendStartup.js'), 'utf8'), startup);
      BackendStartup = startup.module.exports;
      return BackendStartup;
    }
    if (specifier === './BrowserPopout') return require('../desktop/main/BrowserPopout');
    if (specifier === './createMainWindow') return () => ({ isDestroyed: () => false });
    if (specifier === './startFailure') return require('../desktop/main/startFailure');
    if (specifier.startsWith('.')) return () => {};
    return require(specifier);
  };
  const source = fs.readFileSync(path.join(ROOT, 'desktop/main/ServerProcess.js'), 'utf8');
  vm.runInNewContext(source, context);
  return { ServerProcess: context.module.exports, BackendStartup, watchdogs, kills, timers, timedWatchdog };
}

function child(pid) {
  const value = new EventEmitter();
  value.pid = pid;
  value.stdout = new EventEmitter();
  value.stderr = new EventEmitter();
  value.kill = () => value.emit('exit', 0);
  return value;
}

module.exports = { loadServerProcess, child, flush };
