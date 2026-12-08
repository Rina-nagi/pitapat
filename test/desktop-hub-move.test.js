'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HubMove = require('../desktop/main/HubMove');
const HubSelection = require('../desktop/main/HubSelection');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-move-'));
  const h = {};
  t.after(async () => { await h.move?.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const warnings = [], calls = [];
  const logger = message => warnings.push(message);
  const file = path.join(root, 'hub.json');
  const selection = new HubSelection({ file, logger });
  selection.save(value => {
    value.homeDeviceId = 'home';
    value.members.local = { homeDeviceId: 'home', configFingerprint: 'family-config', needsRestart: false };
  });
  const devices = [{ id: 'home', state: 'ready' }, { id: 'local', state: 'ready', homeBridge: { connected: true } }];
  const manifest = { windowId: 'window', count: 2, digest: 'a'.repeat(64) };
  const page = { device: 'member-device', rows: [{ original: 1 }, { original: 2 }], done: true };
  Object.assign(h, { selection, devices, warnings, calls, file, manifest, page, kind: 'mousecrew',
    windows: [manifest], pages: null,
    accepted: { imported: 1, duplicate: 1 }, intercept: null });
  const request = async (id, method, route, body) => {
    calls.push({ id, method, route, body });
    if (h.intercept) {
      const result = h.intercept(id, route, body);
      if (result !== undefined) return result;
    }
    if (route === '/api/memory-move/export') return { kind: h.kind, windows: [] };
    if (route.endsWith('/export')) {
      if (!body.windowId) return { kind: h.kind, device: h.page.device, windows: h.windows };
      return h.pages?.[body.windowId] ?? h.page;
    }
    if (route.endsWith('/import')) return h.accepted;
    return { moved: body?.count ?? 2 };
  };
  h.create = () => new HubMove({ selection, devices: () => devices, request, logger, notify: () => {} });
  h.move = h.create();
  h.persisted = () => JSON.parse(fs.readFileSync(file, 'utf8')).archiveMoves?.local;
  return h;
}

const commits = h => h.calls.filter(call => call.route.endsWith('/commit'));
const imports = h => h.calls.filter(call => call.route.endsWith('/import'));

test('HubMove only commits after the home confirms the complete count; mismatches persist a human-readable block', async t => {
  const h = fixture(t);
  await h.move.run();
  assert.equal(commits(h).length, 1, 'positive control reaches the real commit request');
  assert.equal(h.persisted().status, 'done');
  h.selection.recordMove('local', { homeDeviceId: 'home', status: 'pending' });
  h.accepted = { imported: 1, duplicate: 0 };
  h.calls.length = 0;
  await h.move.retry();
  assert.equal(commits(h).length, 0);
  assert.equal(h.persisted().status, 'blocked');
  assert.equal(h.persisted().reason, 'count_mismatch');
  assert.match(h.warnings[0], /条数对不上/);
});

test('home backend rejection keeps its reason and an App restart retries the unfinished move', async t => {
  const h = fixture(t);
  h.intercept = (id, route) => {
    if (route.endsWith('/import')) throw Object.assign(new Error('rejected'), { code: 'key_failed', status: 409, backendCode: 'not_registered' });
  };
  await h.move.run();
  assert.equal(commits(h).length, 0);
  assert.equal(h.persisted().status, 'partial');
  assert.equal(h.persisted().reason, 'windows_refused');
  assert.match(h.warnings[0], /还没有这台设备的那扇窗口/);
  h.intercept = null;
  h.move = h.create();
  await h.move.run();
  assert.equal(commits(h).length, 1, 'same input succeeds after the rejecting condition is removed');
  assert.equal(h.persisted().status, 'done');
});

test('a refused window is skipped while the other windows still move, once per changed record', async t => {
  const h = fixture(t);
  const one = id => ({ windowId: id, name: `名-${id}`, count: 1, digest: 'b'.repeat(64) });
  h.windows = [one('first'), one('second'), one('third')];
  h.windows[1].name = '名-second\n第二行';
  h.pages = Object.fromEntries(h.windows.map(item => [item.windowId,
    { device: h.page.device, rows: [{ window: item.windowId }], done: true }]));
  h.accepted = { imported: 1, duplicate: 0 };
  h.intercept = (id, route, body) => {
    if (route.endsWith('/import') && body.rows[0].window === 'second') {
      throw Object.assign(new Error('rejected'), { code: 'key_failed', status: 409, backendCode: 'not_registered' });
    }
  };
  await h.move.run();
  assert.deepEqual(commits(h).map(call => call.body.windowId), ['first', 'third']);
  const progress = h.persisted();
  assert.equal(progress.status, 'partial');
  assert.equal(progress.reason, 'windows_refused');
  assert.deepEqual(progress.windows, [{ windowId: 'second', name: '名-second\n第二行', reason: 'not_registered' }]);
  assert.ok(Number.isFinite(Date.parse(progress.at)));
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /名-second 第二行/);
  assert.equal(h.warnings[0].split('\n').length, 1, 'a window name with a newline still logs one line');
});

test('a partial move keeps its record through the retry, then completes when the refused window is accepted', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = fixture(t);
  const one = id => ({ windowId: id, name: `名-${id}`, count: 1, digest: 'b'.repeat(64) });
  h.windows = [one('first'), one('second')];
  h.pages = Object.fromEntries(h.windows.map(item => [item.windowId,
    { device: h.page.device, rows: [{ window: item.windowId }], done: true }]));
  h.accepted = { imported: 1, duplicate: 0 };
  const refused = (id, route, body) => {
    if (route.endsWith('/import') && body.rows[0].window === 'second') {
      throw Object.assign(new Error('rejected'), { code: 'key_failed', status: 409, backendCode: 'not_registered' });
    }
  };
  h.intercept = refused;
  await h.move.run();
  const partial = h.persisted();
  const at = partial.at;
  t.mock.timers.tick(60000);
  await h.move.run();
  assert.equal(h.persisted().at, at, 'the same partial is not written or logged again');
  assert.equal(h.warnings.length, 1);
  t.mock.timers.tick(120000);
  let entered, release;
  const page = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  h.intercept = (id, route, body) => {
    if (route.endsWith('/import') && body.rows[0].window === 'second') { entered(); return page; }
  };
  const running = h.move.run();
  await started;
  assert.equal(h.persisted().status, 'partial', 'the retry in flight leaves the partial record in place');
  release({ imported: 1, duplicate: 0 });
  await running;
  assert.equal(h.persisted().status, 'done');
  assert.equal(h.persisted().reason, null);
  assert.equal(commits(h).filter(call => call.body.windowId === 'second').length, 1);
});

test('a hard failure after a refused window blocks the device instead of recording a partial', async t => {
  const h = fixture(t);
  const one = id => ({ windowId: id, name: `名-${id}`, count: 1, digest: 'b'.repeat(64) });
  h.windows = [one('second'), one('third')];
  h.pages = Object.fromEntries(h.windows.map(item => [item.windowId,
    { device: h.page.device, rows: [{ window: item.windowId }], done: true }]));
  h.accepted = { imported: 1, duplicate: 0 };
  h.intercept = (id, route, body) => {
    if (!route.endsWith('/import')) return;
    if (body.rows[0].window === 'second') {
      throw Object.assign(new Error('rejected'), { code: 'key_failed', status: 409, backendCode: 'not_registered' });
    }
    throw Object.assign(new Error('boom'), { code: 'key_failed', status: 500 });
  };
  await h.move.run();
  assert.equal(h.persisted().status, 'blocked');
  assert.ok(!h.persisted().windows);
  assert.equal(commits(h).length, 0);
});

for (const code of ['import_conflict', 'no_workspace']) {
  test(`the refused code ${code} goes into the partial record with a missing window name kept as null`, async t => {
    const h = fixture(t);
    h.intercept = (id, route) => {
      if (route.endsWith('/import')) throw Object.assign(new Error('rejected'), { code: 'key_failed', status: 409, backendCode: code });
    };
    await h.move.run();
    assert.equal(commits(h).length, 0);
    assert.deepEqual(h.persisted().windows, [{ windowId: 'window', name: null, reason: code }]);
  });
}

test('offline member stays pending; reconnect resumes and records the completion timestamp', async t => {
  const h = fixture(t);
  h.devices[1].state = 'waiting';
  await h.move.run();
  assert.equal(h.calls.length, 0);
  assert.equal(h.persisted().status, 'pending');
  assert.equal(h.persisted().reason, 'device_offline');
  h.devices[1].state = 'ready';
  await h.move.run();
  assert.equal(commits(h).length, 1);
  assert.equal(h.persisted().status, 'done');
  assert.ok(Number.isFinite(Date.parse(h.persisted().at)));
});

test('stopping the App during export prevents import and commit, then the next App can replay the same input', async t => {
  const h = fixture(t);
  let entered, release;
  const pageEntered = new Promise(resolve => { entered = resolve; });
  const page = new Promise(resolve => { release = resolve; });
  h.intercept = (id, route, body) => {
    if (route.endsWith('/export') && body.windowId) { entered(); return page; }
  };
  const running = h.move.run();
  await pageEntered;
  const stopped = h.move.stop();
  release(h.page);
  await stopped; await running;
  assert.equal(imports(h).length, 0);
  assert.equal(commits(h).length, 0);
  h.intercept = null;
  h.move = h.create();
  await h.move.run();
  assert.equal(imports(h).length, 1, 'positive replay exercises the exact same home import path');
  assert.equal(commits(h).length, 1);
  assert.equal(h.persisted().status, 'done');
});

for (const kind of ['external', null]) test(`no move when the home kind is ${kind}`, async t => {
  const h = fixture(t);
  h.kind = kind;
  await h.move.run();
  assert.equal(h.persisted().categories.archive, undefined);
  assert.equal(h.persisted().categories.memory, undefined);
  for (const category of ['board', 'group', 'custody']) assert.equal(h.persisted().categories[category].status, 'done');
  assert.equal(imports(h).length, 0); assert.equal(commits(h).length, 0);
  h.kind = 'mousecrew';
  await h.move.retry();
  assert.equal(imports(h).length, 1);
  assert.equal(commits(h).length, 1);
});

test('configure(null) does not export any device and reselecting a home starts the move', async t => {
  const h = fixture(t);
  h.selection.save(value => { value.homeDeviceId = null; });
  await h.move.run();
  assert.equal(h.calls.length, 0);
  assert.equal(h.persisted(), undefined);
  h.selection.save(value => { value.homeDeviceId = 'home'; });
  await h.move.run();
  assert.equal(commits(h).length, 1);
});

test('online failures back off from one minute to thirty and going offline resets the delay', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = fixture(t);
  h.intercept = (id, route) => { if (route.endsWith('/import')) throw new DOMException('temporary timeout', 'TimeoutError'); };
  await h.move.run();
  let attempts = imports(h).length;
  assert.equal(attempts, 1);
  for (const delay of [60000, 120000, 240000, 480000, 960000, 1800000, 1800000]) {
    t.mock.timers.tick(delay - 1); await h.move.run();
    assert.equal(imports(h).length, attempts);
    t.mock.timers.tick(1); await h.move.run();
    assert.equal(imports(h).length, ++attempts);
    assert.equal(h.persisted().status, 'blocked');
  }
  h.devices[1].state = 'offline'; await h.move.run();
  assert.equal(h.persisted().status, 'pending');
  h.devices[1].state = 'ready'; await h.move.run();
  assert.equal(imports(h).length, ++attempts);
  h.intercept = null;
  t.mock.timers.tick(59999); await h.move.run();
  assert.equal(commits(h).length, 0);
  t.mock.timers.tick(1); await h.move.run();
  assert.equal(commits(h).length, 1);
  assert.equal(h.persisted().status, 'done');
});

test('network timeout keeps originals uncommitted and persists a string reason instead of a DOMException number', async t => {
  const h = fixture(t);
  h.intercept = (id, route) => {
    if (route.endsWith('/import')) throw new DOMException('fixture timeout', 'TimeoutError');
  };
  await h.move.run();
  assert.equal(commits(h).length, 0);
  assert.equal(h.persisted().status, 'blocked');
  assert.equal(h.persisted().reason, 'home_unreachable');
  assert.match(h.warnings[0], /连不上/);
  h.intercept = null;
  await h.move.retry();
  assert.equal(commits(h).length, 1);
  assert.equal(h.persisted().status, 'done');
});
