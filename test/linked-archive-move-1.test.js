'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { unitBackend, rig, insert, rows, backups, logs } = require('./linked-archive-move-fixture.cjs');

const refused = code => Object.assign(new Error('fixture refusal'), { statusCode: 409, upstreamBody: { code } });

test('linked member migration guards and recovery through connection events', async t => {
  const h = await unitBackend(t);

  await t.test('moves original rows and timestamps into backup, then an empty second trip sends no import', async t => {
    const r = rig(t, h);
    for (let n = 0; n < 23; n++) insert(h, r.id, `original-${n}`);
    const original = rows(h, r.id);
    const before = backups(h).length;
    await r.connect();
    assert.equal(rows(h, r.id).length, 0);
    assert.deepEqual(backups(h).slice(before).map(row => JSON.parse(row.message_json)), original);
    assert.equal(r.bridge.calls.length, 1);
    assert.equal(r.bridge.calls[0].body.rows.length, 23);
    assert.ok(r.bridge.calls[0].body.rows.every(row => row.entry.at === original[0].ts));
    assert.deepEqual(Object.keys(r.bridge.calls[0].body), ['rows']);
    await r.connect();
    assert.equal(r.bridge.calls.length, 1, 'already empty local windows are not sent again');
  });

  await t.test('an occupied window returns not_registered while the other window moves, then retries and migrates after release', async t => {
    const r = rig(t, h), b = rig(t, h);
    r.manager.list = () => [b.window, r.window];
    r.manager.get = id => id === b.id ? b.window : id === r.id ? r.window : null;
    insert(h, r.id, 'allowed'); insert(h, b.id, 'occupied-original');
    const original = rows(h, b.id), send = r.bridge.requestData.bind(r.bridge);
    let occupied = true, calls = 0;
    r.bridge.requestData = (...args) => {
      if (args[2].rows[0].homeIdentityId === b.window.homeIdentity.id) {
        calls++;
        if (occupied) return Promise.reject(refused('not_registered'));
      }
      return send(...args);
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await r.connect();
    assert.equal(rows(h, r.id).length, 0, 'another refused window does not stop the allowed one');
    assert.deepEqual(rows(h, b.id), original);
    assert.equal(calls, 1);
    assert.equal(logs(h).filter(row => row.agent === b.id).length, 1);
    assert.match(logs(h).find(row => row.agent === b.id).text, /名册还没推上去，或被另一台占着/);
    t.mock.timers.tick(60000); await r.worker.running;
    assert.equal(calls, 2, 'an occupied window is retried without a connection event');
    assert.deepEqual(rows(h, b.id), original);
    assert.equal(logs(h).filter(row => row.agent === b.id).length, 1, 'the same reason is logged only once');
    occupied = false;
    t.mock.timers.tick(120000); await r.worker.running;
    assert.equal(calls, 3);
    assert.equal(rows(h, b.id).length, 0);
    assert.equal(logs(h).filter(row => row.agent === b.id).length, 2, 'success is announced after a refusal');
  });

  await t.test('not_registered retries at 60 seconds and then moves after the roster arrives', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'waiting-for-roster');
    const send = r.bridge.requestData.bind(r.bridge);
    let registered = false;
    r.bridge.requestData = (...args) => registered ? send(...args) : Promise.reject(refused('not_registered'));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await r.connect();
    assert.equal(rows(h, r.id).length, 1);
    registered = true;
    t.mock.timers.tick(59999); await Promise.resolve();
    assert.equal(r.bridge.calls.length, 0);
    t.mock.timers.tick(1); await r.worker.running;
    assert.equal(rows(h, r.id).length, 0);
    assert.equal(r.bridge.calls.length, 1);
  });

  await t.test('backoff doubles from 60 seconds and stays at 30 minutes without overlapping attempts', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'retry-original');
    let calls = 0;
    r.bridge.requestData = async () => { calls++; throw refused('not_registered'); };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await r.connect();
    for (const wait of [60000, 120000, 240000, 480000, 960000, 1800000, 1800000]) {
      const before = calls;
      t.mock.timers.tick(wait - 1); await Promise.resolve();
      assert.equal(calls, before);
      t.mock.timers.tick(1); await r.worker.running;
      assert.equal(calls, before + 1);
    }
    assert.equal(rows(h, r.id).length, 1);
    assert.equal(logs(h).filter(row => row.agent === r.id).length, 1);
  });

  await t.test('reconnection resets an eight-minute backoff to an immediate trip and then sixty seconds', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'backoff-reset-original');
    let calls = 0;
    r.bridge.requestData = async () => { calls++; throw refused('not_registered'); };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await r.connect();
    for (const wait of [60000, 120000, 240000]) {
      t.mock.timers.tick(wait); await r.worker.running;
    }
    assert.equal(calls, 4);
    r.bridge.connected = false; r.bridge.group.emit('connection', { connected: false });
    await r.connect();
    assert.equal(calls, 5, 'reconnection starts immediately instead of waiting eight minutes');
    t.mock.timers.tick(59999); await Promise.resolve();
    assert.equal(calls, 5);
    t.mock.timers.tick(1); await r.worker.running;
    assert.equal(calls, 6, 'the first retry after reconnection waits only sixty seconds');
    assert.equal(rows(h, r.id).length, 1);
  });

  await t.test('a timeout after an earlier window was imported leaves every local window untouched this trip', async t => {
    const r = rig(t, h), b = rig(t, h);
    r.manager.list = () => [r.window, b.window];
    r.manager.get = id => id === b.id ? b.window : id === r.id ? r.window : null;
    insert(h, r.id, 'earlier-window'); insert(h, b.id, 'later-window');
    const send = r.bridge.requestData.bind(r.bridge);
    r.bridge.requestData = async (...args) => {
      if (args[2].rows[0].homeIdentityId === b.window.homeIdentity.id)
        throw Object.assign(new Error('fixture timeout'), { code: 'timeout' });
      return send(...args);
    };
    const before = backups(h).length, beforeLogs = logs(h).length;
    await r.connect();
    assert.equal(r.bridge.calls.length, 1, 'the earlier import really returned successfully');
    assert.equal(rows(h, r.id).length, 1);
    assert.equal(rows(h, b.id).length, 1);
    assert.equal(backups(h).length, before);
    assert.equal(logs(h).length - beforeLogs, 1, 'a trip-ending network failure is logged only once');
  });

  await t.test('an interrupted second page replays existing rows on reconnection without overlapping the old trip', async t => {
    const r = rig(t, h), accepted = new Set();
    for (let n = 0; n < 211; n++) insert(h, r.id, `paged-${n}`);
    let release, calls = 0, interrupted = true;
    r.bridge.requestData = async (method, endpoint, body) => {
      calls++;
      if (calls === 2 && interrupted) {
        await new Promise(resolve => { release = resolve; });
        throw Object.assign(new Error('fixture disconnect'), { code: 'disconnected' });
      }
      let imported = 0, duplicate = 0;
      for (const row of body.rows) {
        if (accepted.has(row.entry.messageId)) duplicate++;
        else { accepted.add(row.entry.messageId); imported++; }
      }
      return { imported, duplicate };
    };
    r.bridge.connected = true;
    r.bridge.group.emit('connection', { connected: true });
    while (!release) await Promise.resolve();
    assert.equal(accepted.size, 200);
    const originalTrip = r.worker.running;
    r.bridge.connected = false; r.bridge.group.emit('connection', { connected: false });
    r.bridge.connected = true; r.bridge.group.emit('connection', { connected: true });
    try {
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls, 2, 'reconnection must not overlap the outstanding request after new tasks can run');
    } finally {
      interrupted = false; release();
    }
    await originalTrip;
    await r.worker.running;
    assert.equal(accepted.size, 211);
    assert.equal(rows(h, r.id).length, 0);
  });

  await t.test('a different linked generation after the last acknowledgement retains all original rows and stops further imports', async t => {
    const state = h.link.status();
    assert.equal(state.linked, true, 'the starting association is real and linked');
    t.mock.method(h.link, 'status', () => ({ ...state }));
    const r = rig(t, h);
    for (let n = 0; n < 23; n++) insert(h, r.id, `generation-original-${n}`);
    const original = rows(h, r.id), before = backups(h);
    r.member.windows = function* () {
      yield r.window;
      state.deviceId = 'different-home-device';
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await r.connect();
    assert.equal(r.bridge.calls.length, 1, 'a complete page was acknowledged before the generation changed');
    assert.equal(state.linked, true, 'being linked alone does not identify the same association');
    assert.deepEqual(rows(h, r.id), original, 'a changed generation must retain all original rows');
    assert.deepEqual(backups(h), before);
    assert.equal(logs(h).filter(row => row.text === '这台换过关联的家，重开后台以后才接着搬，本机原件没有动').length, 1);
    t.mock.timers.tick(30 * 60000); await r.worker.running;
    await r.connect();
    assert.equal(r.bridge.calls.length, 1, 'neither a retry timer nor a later connection revives the old generation');
    assert.deepEqual(rows(h, r.id), original);
  });

  for (const change of ['association', 'leave']) await t.test(`an old in-flight acknowledgement after ${change} retains originals and logs the terminal reason once`, async t => {
    const state = h.link.status();
    assert.equal(state.linked, true);
    t.mock.method(h.link, 'status', () => ({ ...state }));
    const beforeLogs = logs(h).length;
    const r = rig(t, h);
    for (let n = 0; n < 23; n++) insert(h, r.id, `in-flight-${change}-${n}`);
    const original = rows(h, r.id), before = backups(h);
    let finish, calls = 0;
    const pending = new Promise(resolve => { finish = resolve; });
    r.bridge.requestData = (method, endpoint, body) => {
      calls++;
      assert.equal(body.rows.length, 23);
      return pending;
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    r.bridge.connected = true;
    r.bridge.group.emit('connection', { connected: true });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls, 1, 'the old page is outstanding before the association changes');
      if (change === 'association') state.deviceId = 'changed-during-import';
      else state.linked = false;
      finish({ imported: 23, duplicate: 0 });
      await r.worker.running;
    } finally {
      finish({ imported: 23, duplicate: 0 });
    }
    assert.deepEqual(rows(h, r.id), original);
    assert.deepEqual(backups(h), before);
    const messages = logs(h).slice(beforeLogs);
    assert.equal(messages.length, 1, 'a trip-ending association change is logged only once');
    assert.equal(messages[0].text, change === 'association'
      ? '这台换过关联的家，重开后台以后才接着搬，本机原件没有动'
      : '这台已经不是关联成员，本机原件没有动');
    t.mock.timers.tick(30 * 60000); await r.worker.running;
    await r.connect();
    assert.equal(calls, 1, 'an obsolete acknowledgement cannot schedule another import');
    assert.equal(logs(h).length - beforeLogs, 1);
    assert.deepEqual(rows(h, r.id), original);
  });

  await t.test('a process started without an association never imports even after a later join', async t => {
    const state = h.link.status();
    assert.equal(state.linked, true, 'the linked status is the positive control');
    state.linked = false;
    t.mock.method(h.link, 'status', () => ({ ...state }));
    const beforeLogs = logs(h).length;
    const r = rig(t, h);
    insert(h, r.id, 'joined-after-process-start');
    const original = rows(h, r.id), before = backups(h);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await r.connect();
    assert.equal(logs(h).length, beforeLogs, 'a process without startup association must write no migration logs');
    state.linked = true;
    await r.connect();
    t.mock.timers.tick(30 * 60000); await r.worker.running;
    assert.equal(r.bridge.calls.length, 0, 'only an association present at process startup may import');
    assert.equal(logs(h).length, beforeLogs);
    assert.equal(r.bridge.group.listenerCount('connection'), 0);
    assert.equal(r.bridge.group.listenerCount('close'), 0);
    assert.deepEqual(rows(h, r.id), original);
    assert.deepEqual(backups(h), before);
  });

  for (const stop of ['disconnect', 'leave']) await t.test(`final commit guard rechecks ${stop} after every network page has finished`, async t => {
    const r = rig(t, h);
    insert(h, r.id, `final-guard-${stop}`);
    const saved = Object.values(h.link.files).map(file => [file, fs.readFileSync(file)]);
    t.after(() => { for (const [file, bytes] of saved) fs.writeFileSync(file, bytes, { mode: 0o600 }); });
    let leaving;
    r.member.windows = function* () {
      yield r.window;
      if (stop === 'disconnect') r.bridge.connected = false;
      else leaving = h.link.leave();
    };
    const before = backups(h).length;
    await r.connect();
    await leaving;
    assert.equal(r.bridge.calls.length, 1, 'all network pages were acknowledged before the state changed');
    assert.equal(rows(h, r.id).length, 1, 'the final commit guard must retain the original');
    assert.equal(backups(h).length, before);
  });

  for (const stop of ['disconnect', 'destroy', 'leave']) await t.test(`rechecks ${stop} after import before moving originals`, async t => {
    const r = rig(t, h);
    insert(h, r.id, `stop-${stop}`);
    const saved = Object.values(h.link.files).map(file => [file, fs.readFileSync(file)]);
    t.after(() => { for (const [file, bytes] of saved) fs.writeFileSync(file, bytes, { mode: 0o600 }); });
    r.bridge.requestData = async () => {
      if (stop === 'disconnect') {
        r.bridge.connected = false;
        r.bridge.group.emit('connection', { connected: false });
      } else if (stop === 'destroy') r.bridge.group.emit('close');
      else await h.link.leave();
      return { imported: 1, duplicate: 0 };
    };
    const before = backups(h).length;
    await r.connect();
    assert.equal(rows(h, r.id).length, 1);
    assert.equal(backups(h).length, before);
  });

  await t.test('a mismatched page acknowledgement keeps the source and its backup unchanged', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'unacknowledged-original');
    r.bridge.requestData = async () => ({ imported: 0, duplicate: 0 });
    const before = backups(h).length;
    await r.connect();
    assert.equal(rows(h, r.id).length, 1);
    assert.equal(backups(h).length, before);
    assert.match(logs(h).find(row => row.agent === r.id).text, /家收下的条数/);
  });

  await t.test('a partial local page cannot move the full manifest even when each sent row was acknowledged', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'first-original'); insert(h, r.id, 'unsent-original');
    const page = r.member.page.bind(r.member);
    r.member.page = (...args) => { const value = page(...args); return { ...value, rows: value.rows.slice(0, 1) }; };
    const before = backups(h).length;
    await r.connect();
    assert.equal(r.bridge.calls[0].body.rows.length, 1);
    assert.equal(rows(h, r.id).length, 2);
    assert.equal(backups(h).length, before);
    assert.match(logs(h).find(row => row.agent === r.id).text, /送出的总条数/);
  });

  await t.test('moveWindow recount and digest prevent same-count edited originals from being moved, then retry succeeds', async t => {
    const r = rig(t, h);
    const id = insert(h, r.id, 'before-edit');
    const send = r.bridge.requestData.bind(r.bridge);
    r.bridge.requestData = async (...args) => {
      h.ctx.store.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('after-edit', id);
      return send(...args);
    };
    const before = backups(h).length;
    await r.connect();
    assert.equal(rows(h, r.id)[0].content, 'after-edit');
    assert.equal(backups(h).length, before);
    assert.match(logs(h).find(row => row.agent === r.id).text, /数量或内容有变化/);
    r.bridge.requestData = send;
    await r.connect();
    assert.equal(rows(h, r.id).length, 0);
  });

  await t.test('import_conflict retains the source and logs the reason', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'import_conflict');
    r.bridge.requestData = async () => { throw refused('import_conflict'); };
    const before = backups(h).length;
    await r.connect();
    assert.equal(rows(h, r.id).length, 1);
    assert.equal(backups(h).length, before);
    assert.equal(logs(h).filter(row => row.agent === r.id).length, 1);
  });
});
