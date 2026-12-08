const assert = require('node:assert/strict');
const fs = require('node:fs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');

function fixture(t, id = 'tester') {
  const { root } = temporaryRoot(t);
  const proc = createFakeProcess();
  const cfg = normalizeAgent({ id, runner: 'claude', transport: 'local', workDir: root,
    idleTimeoutMs: 60000, turnIdleMs: 60000, turnHardMs: 120000 });
  const lines = [], beforeClose = [];
  const manager = new AgentManager([cfg], { dataDir: root, spawn: () => proc,
    logbook: { append: line => lines.push(line) } });
  const rt = manager.runtime(id);
  t.after(async () => {
    for (const release of beforeClose) release();
    const runtimes = new Set([rt, ...manager.instances.values()]);
    await manager.destroyAll();
    await Promise.all([...runtimes].map(runtime => runtime._sessionLedger.flush()));
    proc.closeNow();
  });
  return { root, rt, manager, proc, lines, beforeClose, read: () => JSON.parse(fs.readFileSync(rt.sessionFile, 'utf8')) };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function holdWrite(t, f) {
  const file = f.rt.sessionFile;
  const entered = deferred(), gate = deferred();
  const open = fs.promises.open;
  let writes = 0, active = 0, maximum = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).startsWith(`${file}.tmp-`)) {
      writes++;
      active++;
      maximum = Math.max(active, maximum);
      const number = writes;
      const sync = handle.sync.bind(handle), close = handle.close.bind(handle);
      t.mock.method(handle, 'sync', async () => {
        if (number === 1) { entered.resolve(); await gate.promise; }
        return sync();
      });
      t.mock.method(handle, 'close', async () => { try { return await close(); } finally { active--; } });
    }
    return handle;
  });
  f.beforeClose.push(gate.resolve);
  return { entered: entered.promise, release: gate.resolve, writes: () => writes,
    verify: () => assert.equal(maximum, 1, 'only one daily write may own a handle') };
}

function failNextPublication(t, f) {
  const rename = fs.renameSync;
  let failures = 0;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.rt.sessionFile && !failures) {
      failures++;
      throw Object.assign(new Error('simulated ledger publication failure'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  return { count: () => failures, restore: () => mock.mock.restore() };
}

module.exports = { fixture, deferred, holdWrite, failNextPublication };
