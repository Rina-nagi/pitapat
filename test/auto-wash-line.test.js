'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AutoWashScheduler = require('../src/lib/auto-wash-scheduler');
const { SessionChangeLock } = require('../src/lib/session-change-lock');
const { lineFile } = require('../src/lib/pi-wash-stop');

const tick = () => new Promise(resolve => setImmediate(resolve));
const washBy = (cfg, by, enabled = true) => ({ ...cfg,
  autoWash: { enabled, by, limit: by === 'compactions' ? 2 : 200000 } });
const readLine = file => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);

function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-line-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = { autoWashAttempted: false };
  const lock = new SessionChangeLock({
    runner: 'pi', workDir: root, id: 'pi-window', ledger: { currentEntry: () => entry },
  });
  const cfg = { runner: 'pi', transport: 'local', pi: { provider: 'deepseek', model: 'test' },
    autoWash: { enabled: true, by: 'tokens', limit: 200000 } };
  const runtime = {
    cfg, state: 'busy', sessionId: 'session-a',
    currentSessionHasContent: () => true,
    canArchive: () => false,
    washLocked: () => false,
    status: () => ({ context: { tokens: 190000, window: 1000000 } }),
    armWashLine: tokens => lock.armWashLine({ tokens, sessionId: runtime.sessionId }),
    armWashStop: mode => lock.armWashStop({
      mode, state: runtime.state, activeTurn: true, sessionId: runtime.sessionId,
    }),
    washStopPending: () => lock.washStopPending(),
  };
  const manager = {
    instances: new Map([['pi-window', runtime]]),
    _handoffPrewrites: new Map(),
    _compactionReserveTokens: () => 0,
    _say() {},
    emit() {},
  };
  return { entry, cfg, runtime, line: lineFile(root, 'pi-window'),
    scheduler: new AutoWashScheduler(manager) };
}

test('the wash line follows the token policy and is revoked when the window stops washing by tokens', async t => {
  const w = harness(t);
  w.scheduler.schedule('pi-window', w.runtime);
  await tick();
  assert.deepEqual(readLine(w.line), { session: 'session-a', tokens: 200000 });

  w.runtime.cfg = washBy(w.cfg, 'tokens', false);
  w.scheduler.schedule('pi-window', w.runtime);
  await tick();
  assert.equal(readLine(w.line), null);

  w.runtime.cfg = w.cfg;
  w.scheduler.schedule('pi-window', w.runtime);
  await tick();
  assert.deepEqual(readLine(w.line), { session: 'session-a', tokens: 200000 });

  w.runtime.cfg = washBy(w.cfg, 'compactions');
  w.scheduler.schedule('pi-window', w.runtime);
  await tick();
  assert.equal(readLine(w.line), null);
});

test('a session that already spent its one automatic wash is not armed for a second stop', async t => {
  const w = harness(t);
  w.scheduler.schedule('pi-window', w.runtime);
  await tick();
  assert.deepEqual(readLine(w.line), { session: 'session-a', tokens: 200000 });

  w.entry.autoWashAttempted = true;
  w.scheduler.schedule('pi-window', w.runtime);
  await tick();
  assert.equal(readLine(w.line), null);
});