'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

test('a process which never closes times out instead of permitting a cut', async () => {
  const RetractRuntime = require('../src/lib/retract-runtime');
  const proc = new EventEmitter();
  const rt = { proc, cfg: { runner: 'claude' }, stop() {} };
  const retr = new RetractRuntime(rt);
  const token = Symbol('retract');
  retr.token = token;
  const original = global.setTimeout;
  global.setTimeout = (fn, delay, ...args) => original(fn, delay === 10000 ? 5 : delay, ...args);
  try { await assert.rejects(retr.stop(token), { code: 'retract_stop_timeout' }); }
  finally { global.setTimeout = original; }
});

test('Windows window without a process id waits for close without a tree receipt', async () => {
  const RetractRuntime = require('../src/lib/retract-runtime');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    const proc = new EventEmitter();
    const rt = { proc, cfg: { runner: 'pi' }, stop() { this.proc = null; } };
    const retr = new RetractRuntime(rt);
    const token = Symbol('retract');
    retr.token = token;
    let settled = false;
    const stopped = retr.stop(token).then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    proc.emit('close');
    await stopped;
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('every Windows runner waits for the tree receipt even after the root closes', async t => {
  for (const runner of ['pi', 'acp', 'claude']) for (const clean of [true, false]) await t.test(`${runner}: ${clean ? 'collected' : 'not collected'}`, async () => {
    let finish;
    const cleanup = new Promise(resolve => { finish = resolve; });
    const modulePath = require.resolve('../src/lib/retract-runtime');
    const load = Module._load;
    Module._load = function(request, parent, isMain) {
      if (parent?.filename === modulePath && request === './stop-windows-process') {
        const stop = () => true;
        stop.cleanupFor = () => cleanup;
        return stop;
      }
      return load.call(this, request, parent, isMain);
    };
    let RetractRuntime;
    try { delete require.cache[modulePath]; RetractRuntime = require(modulePath); }
    finally { Module._load = load; delete require.cache[modulePath]; }
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const proc = new EventEmitter();
      proc.pid = 123;
      let retr;
      const rt = { proc, cfg: { runner }, stop() {
        retr.stopWindowsProcess(proc, () => {});
        this.proc = null; proc.emit('close');
      } };
      retr = new RetractRuntime(rt);
      const token = Symbol('retract');
      retr.token = token;
      let settled = false;
      const result = retr.stop(token).then(() => { settled = true; return true; }, error => { settled = true; return error.code; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      finish(clean);
      assert.equal(await result, clean ? true : 'retract_stop_failed');
      if (!clean) {
        await assert.rejects(retr.stop(token), { code: 'retract_previous_stop_failed' });
        retr.processStarted();
        await retr.stop(token);
      }
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
