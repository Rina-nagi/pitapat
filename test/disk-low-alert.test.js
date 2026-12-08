const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const createDiskLowAlert = require('../src/lib/disk-low-alert');
const { diskLowBytes } = require('../src/lib/device-resources');

const GIB = 1024 ** 3;
const MINUTE = 60 * 1000;
const PERIOD = 10 * MINUTE;
const flush = () => new Promise(resolve => setImmediate(resolve));

function rig(t, { windows = [{ id: 'worker', transport: 'local' }, { id: 'main', transport: 'local' }],
  main = 'main', report } = {}) {
  let at = 0; let callback; let next; let period; let active = true; let cleared = 0; let reads = 0; let unref = false;
  let free = 100; let failed = false;
  const calls = [], logs = [], directories = [];
  const manager = new EventEmitter();
  manager.get = id => windows.find(window => window.id === id);
  manager.list = () => windows;
  const monitor = createDiskLowAlert({ manager, mainAgent: { resolve: () => ({ window: main }) },
    directory: '/data/device', now: () => at, logbook: { append: entry => logs.push(entry) },
    readResources: ({ directory }) => {
      reads += 1; directories.push(directory);
      return { disk: failed ? null : { freeBytes: free * GIB, totalBytes: 1000 * GIB, low: free * GIB < diskLowBytes(1000 * GIB) } };
    },
    report: (agent, message, options) => { calls.push({ agent, message, options }); return report?.(); },
    setTimer: (fn, ms) => { callback = fn; period = ms; next = at + ms; return { unref: () => { unref = true; } }; },
    clearTimer: () => { active = false; cleared += 1; },
  });
  t.after(() => monitor.stop());
  const advance = ms => {
    const end = at + ms;
    while (active && next <= end) { at = next; next += period; callback(); }
    at = end;
  };
  return { manager, monitor, windows, calls, logs, directories, advance,
    step(value) { free = value; advance(PERIOD); },
    fail() { failed = true; advance(PERIOD); },
    recover(value) { failed = false; free = value; advance(PERIOD); },
    rawTick: () => callback(), reads: () => reads, unref: () => unref, cleared: () => cleared,
    low: () => calls.filter(call => call.options.eventName === '磁盘快满了'),
    drop: () => calls.filter(call => call.options.eventName === '磁盘一小时掉了很多'),
  };
}

test('first read is after ten minutes and the interval is unrefed', t => {
  const r = rig(t);
  assert.equal(r.reads(), 0); assert.equal(r.unref(), true);
  r.advance(PERIOD - 1); assert.equal(r.reads(), 0);
  r.advance(1); assert.equal(r.reads(), 1); assert.deepEqual(r.directories, ['/data/device']);
  r.advance(PERIOD); assert.equal(r.reads(), 2); assert.equal(r.calls.length, 0);
});

test('an initial low reading reports once; enough to low to low reports once', t => {
  const fresh = rig(t); fresh.step(75); fresh.step(75);
  assert.equal(fresh.low().length, 1);
  const r = rig(t); r.step(90); r.step(75); r.step(75);
  assert.equal(r.low().length, 1); assert.equal(r.low()[0].agent, 'main');
});

test('hysteresis ignores six oscillations within five GiB of the threshold', t => {
  const r = rig(t); r.step(75);
  for (const value of [85, 75, 85, 75, 85, 75]) r.step(value);
  assert.equal(r.low().length, 1);
});

test('recovery needs strictly more than threshold plus ten GiB before rearming', t => {
  const r = rig(t); r.step(75); r.step(90); r.step(75);
  assert.equal(r.low().length, 1, 'equality does not reset the low state');
  r.step(90.1); r.step(75);
  assert.equal(r.low().length, 2);
});

test('a failed reading preserves low state and read errors are logged once until success', t => {
  const r = rig(t); r.step(75); r.fail(); r.fail();
  assert.equal(r.low().length, 1); assert.equal(r.logs.length, 1);
  r.recover(75); assert.equal(r.low().length, 1);
  r.fail(); assert.equal(r.logs.length, 2); assert.equal(r.low().length, 1);
});

test('initial and enough read failures do not fabricate a low transition', t => {
  const r = rig(t); r.fail(); r.fail(); assert.equal(r.calls.length, 0); assert.equal(r.logs.length, 1);
  r.recover(100); r.fail(); assert.equal(r.calls.length, 0); assert.equal(r.logs.length, 2);
  r.recover(75); assert.equal(r.low().length, 1);
});

test('six four-GiB drops use the hourly peak rather than just the previous reading', t => {
  const r = rig(t); r.step(300);
  for (const value of [296, 292, 288, 284, 280, 276]) r.step(value);
  assert.equal(r.drop().length, 1); assert.equal(r.low().length, 0);
  assert.match(r.drop()[0].message, /一小时里从 300\.0 GiB 掉到 280\.0 GiB/);
});

test('fast-drop reports have a one-hour cooldown and can report again after it', t => {
  const r = rig(t); r.step(300); r.step(280); r.step(260);
  assert.equal(r.drop().length, 1);
  r.advance(49 * MINUTE); assert.equal(r.drop().length, 1);
  r.step(240); assert.equal(r.drop().length, 2);
});

test('hourly peak excludes older samples and enough low and low states all track fast drops', t => {
  for (const [start, end, count] of [[300, 280, 0], [100, 79, 1], [75, 55, 1]]) {
    const r = rig(t); r.step(start); r.step(end);
    assert.equal(r.drop().length, 1); assert.equal(r.low().length, count);
  }
  const r = rig(t); r.step(300); r.step(290); r.advance(60 * MINUTE); r.step(279);
  assert.equal(r.drop().length, 0, 'an expired 300 GiB peak cannot cause a report');
});

test('reports use backend identity exact caller and a path-free one-decimal human message', t => {
  const r = rig(t); r.step(79.9);
  const call = r.low()[0];
  assert.deepEqual(call.options, { caller: 'disk-low', eventName: '磁盘快满了', userWindowId: null, userWindowName: 'App 后台' });
  assert.match(call.message, /^【壳子报的，不是哪个窗口自己说的】/);
  assert.match(call.message, /还剩 79\.9 GiB，总共 1000\.0 GiB，快满线是 80\.0 GiB/);
  assert.ok(call.message.endsWith('看看合了的单的工作树、测试现场、构建产物和下载'));
  assert.doesNotMatch(call.message, /[\\/]/);
});

test('unrecognized main uses the first local window and no window never causes a delayed report', t => {
  const r = rig(t, { main: 'missing', windows: [{ id: 'remote', transport: 'terminal' }, { id: 'first', transport: 'local' }] });
  r.step(75); assert.equal(r.low()[0].agent, 'first');
  for (const prefix of [[], [85], [75]]) {
    const empty = rig(t, { windows: [], main: null });
    for (const value of prefix) empty.step(value);
    const value = prefix[0] === 75 ? 55 : 75;
    empty.step(value);
    const expected = prefix[0] === 75 ? 2 : 1;
    assert.equal(empty.logs.length, expected); assert.equal(empty.calls.length, 0);
    empty.windows.push({ id: 'later', transport: 'local' }); empty.step(value);
    assert.equal(empty.calls.length, 0); assert.equal(empty.logs.length, expected);
  }
});

for (const failure of ['throw', 'reject']) {
  test(`a ${failure} from the report outlet is logged without retries or rearming`, async t => {
    for (const prefix of [[], [85], [75]]) {
      const r = rig(t, { report: () => { if (failure === 'throw') throw new Error('fixture failure'); return Promise.reject(new Error('fixture failure')); } });
      for (const value of prefix) r.step(value);
      const value = prefix[0] === 75 ? 55 : 75;
      r.step(value); await flush(); r.step(value); await flush();
      assert.equal(r.low().length, 1);
      assert.equal(r.calls.length, prefix[0] === 75 ? 2 : 1);
      assert.equal(r.logs.length, r.calls.length);
    }
  });
}

test('manager destroy clears the interval; even an already queued callback cannot read or report', t => {
  for (const prefix of [[], [100], [75]]) {
    const r = rig(t);
    for (const value of prefix) r.step(value);
    const reads = r.reads(), calls = r.calls.length;
    r.manager.emit('manager:destroy'); r.advance(60 * MINUTE); r.rawTick();
    assert.equal(r.cleared(), 1); assert.equal(r.reads(), reads); assert.equal(r.calls.length, calls);
    assert.equal(r.manager.listenerCount('manager:destroy'), 0);
  }
});

test('late report rejection after shutdown cannot append to a closed logbook', async t => {
  let reject;
  const r = rig(t, { report: () => new Promise((resolve, fail) => { reject = fail; }) });
  r.step(75); r.manager.emit('manager:destroy'); reject(new Error('late'));
  await flush(); assert.equal(r.logs.length, 0);
});

test('a restarted monitor begins with no low state hourly readings or drop cooldown', t => {
  for (const prefix of [[], [100], [75, 55]]) {
    const first = rig(t);
    for (const value of prefix) first.step(value);
    first.manager.emit('manager:destroy');
    const restarted = rig(t); assert.equal(restarted.reads(), 0); restarted.step(55);
    assert.equal(restarted.low().length, 1); assert.equal(restarted.drop().length, 0);
    restarted.step(35); assert.equal(restarted.drop().length, 1);
  }
});

test('real agents router wires the data directory to the generic user-report outlet after ten minutes', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: new Date(2026, 10, 10, 12).getTime() });
  const { AgentManager } = require('../src/lib/agent-manager');
  const { createAgentsRouter } = require('./routes-helpers.cjs');
  const { UserReports } = require('../src/lib/user-reports');
  const { normalizeAgent } = require('../src/config');
  const { buildIdentity } = require('../src/lib/identity');
  const { createMainAgent } = require('../src/lib/main-agent');
  const { LogBook } = require('../src/lib/logbook');
  const { open } = require('../src/db');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-low-router-'));
  const dbPath = path.join(root, 'database.db');
  const workspaces = [{ id: 'ws', name: 'Fixture' }];
  const raw = [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'pi',
    workDir: root, permissions: 'never', localMcp: false, kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: root, extensions: [], args: [] } }];
  const cfg = normalizeAgent(raw[0], workspaces);
  const book = new LogBook(root, { mirror: false }); t.after(() => book.close());
  const manager = new AgentManager([cfg], { dataDir: root, logbook: book });
  t.after(() => manager.destroyAll());
  const store = open(dbPath); t.after(() => store.close());
  const mainAgent = createMainAgent({ dataDir: root, roster: () => manager.list(), workspaces: () => workspaces, manager });
  const seen = [], directories = [];
  t.mock.method(UserReports.prototype, 'beginFailure', input => { seen.push(input); return { deliverWindow: null }; });
  t.mock.method(fs, 'statfsSync', directory => { directories.push(directory); return { bavail: 79, blocks: 1000, bsize: GIB }; });
  fs.writeFileSync(path.join(root, 'worktree-sweep-last.json'), JSON.stringify({ at: new Date().toISOString() }));
  const router = createAgentsRouter({ manager, mainAgent, identity: buildIdentity([cfg], () => workspaces),
    workspace: 'ws', store, requireToken: (req, res, next) => next(),
    config: { workspaces, dbPath, tokenFile: path.join(root, 'auth.json') }, roster: raw,
    agentsFile: path.join(root, 'agents.json'), meetings: null, telegram: { on() {}, setOrderRouter() {} },
    phonePush: null, lifetick: null, serverStartedAt: new Date().toISOString(), conversationArchive: { record() {} },
    pi: null, homeBridge: null, logbook: book, projects: null, dispatcher: null });
  assert.ok(router); assert.equal(directories.length, 0);
  t.mock.timers.tick(PERIOD - 1); assert.equal(directories.length, 0); assert.equal(seen.length, 0);
  t.mock.timers.tick(1); await flush();
  assert.deepEqual(directories, [path.dirname(dbPath)]); assert.equal(seen.length, 1);
  assert.equal(seen[0].caller, 'disk-low'); assert.equal(seen[0].windowId, null);
  assert.equal(seen[0].windowName, 'App 后台');
  manager.destroyAll(); t.mock.timers.tick(PERIOD); await flush();
  assert.equal(directories.length, 1); assert.equal(seen.length, 1);
  // 收尾删临时目录必须排在关掉库、日志本、manager 之后：after 钩子先登记先跑，
  // 删的时候还有东西开着的话，Windows 上删不掉（EBUSY）。
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
});
