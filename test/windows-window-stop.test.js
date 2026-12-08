'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wrapper = require.resolve('../src/lib/stop-windows-process');
const load = Module._load;
Module._load = function(request, parent, isMain) {
  if (parent?.filename === wrapper && request === '../../kit/core/background/stopWindowsProcessTree') {
    return proc => {
      proc.cleanup = Promise.withResolvers();
      queueMicrotask(() => proc.emit('close', 0));
      return proc.cleanup.promise;
    };
  }
  return load.call(this, request, parent, isMain);
};
let AgentManager;
try { ({ AgentManager } = require('../src/lib/agent-manager')); }
finally { Module._load = load; }
const { normalizeAgent } = require('../src/config');

test('Windows stop and destroyAll retain the window until its descendants are collected for every runner', async t => {
  for (const runner of ['pi', 'acp', 'claude']) for (const action of ['stop', 'destroyAll']) {
    await t.test(`${runner}: ${action}`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-stop-'));
      t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
      const cfg = normalizeAgent({ id: 'worker', runner, transport: 'local', workDir, contextWatch: false,
        acp: { provider: 'kiro', command: 'unused-command' } });
      const manager = new AgentManager([cfg]);
      const runtime = manager.runtime(cfg.id);
      const proc = new EventEmitter();
      proc.pid = 123;
      proc._mousecrewSpawnedAt = [100, 110];
      proc.stdin = { end() {} };
      runtime.proc = proc;
      manager.deps.windowProcesses.record(runtime, proc);
      let stopped, settled = false;
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      try {
        if (action === 'stop') runtime.stop();
        else stopped = manager.destroyAll().then(() => { settled = true; });
        await new Promise(setImmediate);
        assert.ok(proc.cleanup, 'the real runtime stop entered Windows tree collection');
        assert.equal(manager.deps.windowProcesses.current.has(proc), true, 'root close must retain a pending tree receipt');
        if (stopped) {
          t.mock.timers.tick(6000);
          await new Promise(setImmediate);
          assert.equal(settled, false, 'the root-close deadline must not skip tree collection');
        }
        proc.cleanup.resolve(true);
        await new Promise(setImmediate);
        assert.equal(manager.deps.windowProcesses.current.has(proc), false);
        if (stopped) { await stopped; assert.equal(settled, true); }
      } finally {
        proc.cleanup?.resolve(true);
        Object.defineProperty(process, 'platform', platform);
        await manager.destroyAll();
      }
    });
  }
});
