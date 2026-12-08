'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDeliveryFlow, parseOrderFlow } = require('../src/lib/delivery-flow');

const WORKSPACES = [
  { id: 'auditor', displayName: '审计窗' },
  { id: 'backend', displayName: '后端窗' },
  { id: 'frontend', displayName: '前端窗', canMerge: true },
];

function fixture(t, { main = 'main-seat', workspaces = WORKSPACES, writes = [], fileSystem } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-delivery-flow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flow = createDeliveryFlow({
    dataDir: dir,
    mainAgent: { resolve: () => (main ? { workspace: main } : { problem: 'missing' }) },
    store: { order: { setDeliveryFlow: { run: (raw, id) => writes.push({ raw, id }) } } },
    workspaces: () => workspaces,
    fileSystem,
  });
  return { dir, flow, writes };
}

function fileOf(dir) {
  return path.join(dir, 'delivery-flow.json');
}

test('no file means nothing is set, and reading it never creates one', (t) => {
  const { dir, flow } = fixture(t);
  assert.deepEqual(flow.read(), { default: null, projects: {} });
  assert.equal(flow.effective(null), null);
  assert.equal(flow.effective('proj'), null);
  assert.equal(fs.existsSync(fileOf(dir)), false);
});

test('a saved default is read back on the next read, and a project overrides it', (t) => {
  const { dir, flow } = fixture(t);
  assert.deepEqual(flow.save({ review: 'auditor', merge: 'auditor', after_merge: 'main', setBy: 'user' }).saved, 'default');
  assert.deepEqual(flow.effective(null), {
    cells: { review: 'auditor', merge: 'auditor', after_merge: 'main', set_by: 'user', set_at: flow.read().default.set_at },
    source: 'default',
  });
  assert.deepEqual(flow.save({ review: 'user', merge: 'frontend', after_merge: 'none', project: 'proj' }).saved, 'project');
  assert.equal(flow.effective('proj').source, 'project');
  assert.equal(flow.effective('proj').cells.review, 'user');
  assert.equal(flow.effective('other').source, 'default');
  assert.deepEqual(flow.save({ project: 'proj', clear: true }).saved, 'project_cleared');
  assert.equal(flow.effective('proj').source, 'default');
  assert.deepEqual(fs.readdirSync(dir), ['delivery-flow.json'], 'one file, nothing else left behind');
});

test('a workspace can be named by id or display name, and the file keeps the id', (t) => {
  const { dir, flow } = fixture(t);
  const saved = flow.save({ review: '审计窗', merge: '前端窗', after_merge: 'merger', project: 'proj' });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.flow, {
    review: 'auditor', merge: 'frontend', after_merge: 'merger',
    set_by: null, set_at: saved.flow.set_at,
  });
  assert.equal(JSON.parse(fs.readFileSync(fileOf(dir), 'utf8')).projects.proj.review, 'auditor');
});

test('a cell that names no workspace is refused and the reply lists what can be filled', (t) => {
  const { dir, flow } = fixture(t);
  const saved = flow.save({ review: 'nobody', merge: 'main', after_merge: 'none' });
  assert.equal(saved.ok, false);
  assert.equal(saved.status, 400);
  assert.match(saved.body.error, /review「nobody」/);
  assert.deepEqual(saved.body.workspaces, [
    { id: 'auditor', name: '审计窗' }, { id: 'backend', name: '后端窗' }, { id: 'frontend', name: '前端窗' },
  ]);
  assert.ok(saved.body.can_fill.review);
  assert.equal(fs.existsSync(fileOf(dir)), false, 'nothing is written when a cell cannot be read');
  assert.equal(flow.save({ review: 'user', merge: 'auditor', after_merge: 'later' }).ok, false, 'after_merge only knows main / merger / none');
});

test('a broken file counts as nothing set, and is not overwritten on read', (t) => {
  const { dir, flow } = fixture(t);
  fs.writeFileSync(fileOf(dir), '{ not json');
  assert.deepEqual(flow.read(), { default: null, projects: {} });
  assert.equal(flow.effective(null), null);
  assert.equal(fs.readFileSync(fileOf(dir), 'utf8'), '{ not json');
  fs.writeFileSync(fileOf(dir), JSON.stringify({
    default: { review: 'auditor' },
    projects: { good: { review: 'user', merge: 'auditor', after_merge: 'none' }, bad: 'nope' },
  }));
  assert.equal(flow.read().default, null, 'a default missing cells is treated as not set');
  assert.equal(flow.read().projects.good.review, 'user');
  assert.equal(flow.read().projects.bad, undefined);
});

test('copying resolves the roles at that moment: main becomes the main agent workspace, merger the merge one', (t) => {
  const { flow } = fixture(t, { main: 'main-seat' });
  flow.save({ review: 'main', merge: 'frontend', after_merge: 'merger' });
  const copied = flow.copyFor('proj');
  assert.equal(copied.ok, true);
  assert.deepEqual(copied.flow.review, { who: 'main', workspace: 'main-seat' });
  assert.deepEqual(copied.flow.merge, { who: 'frontend', workspace: 'frontend' });
  assert.deepEqual(copied.flow.after_merge, { who: 'merger', workspace: 'frontend' });
  assert.equal(copied.flow.source, 'default');
  flow.save({ review: 'user', merge: 'auditor', after_merge: 'none' });
  assert.deepEqual(flow.copyFor(null).flow.review, { who: 'user', workspace: null });
  assert.deepEqual(flow.copyFor(null).flow.after_merge, { who: 'none', workspace: null });
});

test('wanting main with no main agent is its own refusal, not a silently empty cell', (t) => {
  const { flow } = fixture(t, { main: null });
  flow.save({ review: 'user', merge: 'main', after_merge: 'main' });
  const copied = flow.copyFor(null);
  assert.equal(copied.ok, false);
  assert.equal(copied.status, 409);
  assert.deepEqual(copied.body, { error: 'main_agent_unset' });
});

test('a saved cell whose workspace is gone is refused with the list of workspaces that are here', (t) => {
  const { dir, flow } = fixture(t);
  fs.writeFileSync(fileOf(dir), JSON.stringify({
    default: { review: 'gone', merge: 'auditor', after_merge: 'none' }, projects: {},
  }));
  const copied = flow.copyFor(null);
  assert.equal(copied.ok, false);
  assert.equal(copied.status, 409);
  assert.equal(copied.body.error, 'delivery_flow_unset');
  assert.deepEqual(copied.body.broken, ['review「gone」']);
  assert.deepEqual(copied.body.workspaces.map((workspace) => workspace.id), ['auditor', 'backend', 'frontend']);
  const view = flow.view(null);
  assert.equal(view.effective.review, 'gone', 'the stored role is shown as stored');
  assert.equal(view.ready.error.error, 'delivery_flow_unset');
});

test('stamping writes the copied cells onto that order and nothing else', (t) => {
  const { flow, writes } = fixture(t, { main: 'main-seat' });
  flow.save({ review: 'auditor', merge: 'auditor', after_merge: 'main' });
  const stamped = flow.stamp({ id: 'WO-1', project_id: 'proj' });
  assert.equal(stamped.ok, true);
  assert.equal(stamped.flow.source, 'default');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, 'WO-1');
  assert.deepEqual(parseOrderFlow(writes[0].raw), stamped.flow);
});

test('saving over a broken file keeps the broken one aside instead of overwriting it', (t) => {
  const { dir, flow } = fixture(t);
  fs.writeFileSync(fileOf(dir), '{"default": {"review": "auditor", "merge": "audit');
  const saved = flow.save({ review: 'user', merge: 'auditor', after_merge: 'none' });
  assert.equal(saved.ok, true);
  assert.equal(saved.saved, 'default');
  assert.match(saved.notice, /原来那份文件坏了，留在 /);
  assert.equal(fs.existsSync(saved.backup), true, 'the broken file is kept, not overwritten');
  assert.equal(fs.readFileSync(saved.backup, 'utf8').startsWith('{"default"'), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['delivery-flow.json', path.basename(saved.backup)].sort());
  assert.deepEqual(flow.read().default.merge, 'auditor');
});

test('a save that never saw a broken file leaves no copy behind', (t) => {
  const { dir, flow } = fixture(t);
  const saved = flow.save({ review: 'auditor', merge: 'auditor', after_merge: 'none' });
  assert.equal(saved.backup, undefined);
  assert.deepEqual(fs.readdirSync(dir), ['delivery-flow.json']);
});

test('a refused save leaves the old file exactly as it was, even with one broken project in it', (t) => {
  const { dir, flow } = fixture(t);
  const original = JSON.stringify({
    default: { review: 'auditor', merge: 'auditor', after_merge: 'none', set_by: 'user', set_at: '2026-11-01T00:00:00.000Z' },
    projects: { 'proj-bad': { review: 42, merge: 'auditor', after_merge: 'none' } },
  });
  fs.writeFileSync(fileOf(dir), original);
  const refused = flow.save({ review: 'nobody', merge: 'auditor', after_merge: 'none' });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 400);
  assert.equal(fs.readFileSync(fileOf(dir), 'utf8'), original, 'the file on disk is untouched');
  assert.deepEqual(fs.readdirSync(dir), ['delivery-flow.json'], 'no copy is set aside for a save that never happened');
  assert.equal(flow.read().default.merge, 'auditor', 'the readable default is still readable');
});

test('saving a good set over a file with one broken project keeps the broken copy and the default usable', (t) => {
  const { dir, flow } = fixture(t);
  fs.writeFileSync(fileOf(dir), JSON.stringify({
    default: { review: 'auditor', merge: 'auditor', after_merge: 'none', set_by: 'user', set_at: '2026-11-01T00:00:00.000Z' },
    projects: { 'proj-bad': { review: 42, merge: 'auditor', after_merge: 'none' } },
  }));
  const saved = flow.save({ review: 'backend', merge: 'auditor', after_merge: 'none' });
  assert.equal(saved.ok, true);
  assert.equal(saved.saved, 'default');
  assert.match(saved.notice, /原来那份文件坏了，留在 /);
  assert.equal(fs.existsSync(saved.backup), true, 'the broken copy is kept');
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.backup, 'utf8')).projects['proj-bad'], { review: 42, merge: 'auditor', after_merge: 'none' });
  assert.equal(flow.read().default.review, 'backend', 'the new default is on the live file');
  assert.equal(flow.copyFor('proj-bad').ok, true, 'the broken project follows the default again');
});

test('a write that fails leaves the file it was replacing exactly where it was and still readable', (t) => {
  const { dir, flow } = fixture(t, {
    fileSystem: {
      ...fs,
      writeFileSync: () => { const error = new Error('ENOSPC: no space left on device'); error.code = 'ENOSPC'; throw error; },
    },
  });
  const original = JSON.stringify({
    default: { review: 'auditor', merge: 'auditor', after_merge: 'none', set_by: 'user', set_at: '2026-11-01T00:00:00.000Z' },
    projects: { 'proj-bad': { review: 42, merge: 'auditor', after_merge: 'none' } },
  });
  fs.writeFileSync(fileOf(dir), original);
  assert.throws(() => flow.save({ review: 'backend', merge: 'auditor', after_merge: 'none' }), /ENOSPC/);
  assert.equal(fs.readFileSync(fileOf(dir), 'utf8'), original, 'the live file was not moved away or half-written');
  assert.equal(flow.read().default.merge, 'auditor', 'the default that was readable is still readable');
});

test('swapping the global main agent does not move the reviewer an order already copied', (t) => {
  const rows = new Map([
    ['WO-1', {
      id: 'WO-1', status: 'auditing', created_at: '2026-11-01 00:00:00',
      delivery_flow: JSON.stringify({
        review: { who: 'main', workspace: 'main-seat' },
        merge: { who: 'auditor', workspace: 'auditor' },
        after_merge: { who: 'main', workspace: 'main-seat' },
        source: 'default', at: '2026-11-01T00:00:00.000Z',
      }),
    }],
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-delivery-flow-swap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flow = createDeliveryFlow({
    dataDir: dir,
    mainAgent: { resolve: () => ({ workspace: 'new-main' }) },
    store: {
      order: {
        getById: { get: (id) => rows.get(id) || null },
        setDeliveryFlow: { run: (raw, id) => { rows.get(id).delivery_flow = raw; } },
      },
      log: { insert: { run: () => {} } },
    },
    workspaces: () => WORKSPACES.concat([{ id: 'main-seat', displayName: '主窗' }, { id: 'new-main', displayName: '新主窗' }]),
  });
  const changed = flow.setOrderFlow({ id: 'WO-1', review: 'main', merge: 'auditor', after_merge: 'main', actor: 'architect' });
  assert.equal(changed.ok, true, changed.body?.error);
  assert.deepEqual(changed.flow.review, { who: 'main', workspace: 'main-seat' },
    'the reviewer this order copied stays who it was; moving it needs a withdraw and a fresh pick');
  assert.deepEqual(changed.flow.after_merge, { who: 'main', workspace: 'new-main' },
    'the other cells are resolved at this moment, as before');
});

test('an order already in review with no copied flow refuses any change until it is withdrawn', (t) => {
  const rows = new Map([['WO-1', { id: 'WO-1', status: 'auditing', created_at: '2026-11-01 00:00:00', delivery_flow: null }]]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-delivery-flow-empty-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flow = createDeliveryFlow({
    dataDir: dir,
    mainAgent: { resolve: () => ({ workspace: 'main-seat' }) },
    store: {
      order: {
        getById: { get: (id) => rows.get(id) || null },
        setDeliveryFlow: { run: (raw, id) => { rows.get(id).delivery_flow = raw; } },
      },
      log: { insert: { run: () => {} } },
    },
    workspaces: () => WORKSPACES.concat([{ id: 'main-seat', displayName: '主窗' }]),
  });
  const refused = flow.setOrderFlow({ id: 'WO-1', review: 'auditor', merge: 'auditor', after_merge: 'none' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'review_frozen');
  assert.equal(rows.get('WO-1').delivery_flow, null, 'nothing is written onto the order');
});

test('changing one order keeps the archive out of it, and freezes the reviewer while auditing', (t) => {
  const rows = new Map([
    ['WO-1', {
      id: 'WO-1', status: 'assigned', created_at: '2026-11-01 00:00:00',
      delivery_flow: JSON.stringify({
        review: { who: 'auditor', workspace: 'auditor' },
        merge: { who: 'auditor', workspace: 'auditor' },
        after_merge: { who: 'main', workspace: 'main-seat' },
        source: 'default', at: '2026-11-01T00:00:00.000Z',
      }),
    }],
  ]);
  const logged = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-delivery-flow-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flow = createDeliveryFlow({
    dataDir: dir,
    mainAgent: { resolve: () => ({ workspace: 'main-seat' }) },
    store: {
      order: {
        getById: { get: (id) => rows.get(id) || null },
        setDeliveryFlow: { run: (raw, id) => { rows.get(id).delivery_flow = raw; } },
      },
      log: { insert: { run: (...args) => logged.push(args) } },
    },
    workspaces: () => WORKSPACES,
  });

  const changed = flow.setOrderFlow({ id: 'WO-1', review: 'user', merge: 'frontend', after_merge: 'none', actor: 'architect' });
  assert.equal(changed.ok, true);
  assert.equal(changed.flow.source, 'this_order');
  assert.deepEqual(changed.flow.review, { who: 'user', workspace: null });
  assert.equal(logged.length, 1);
  assert.equal(logged[0][2], 'flow_changed');
  assert.equal(fs.existsSync(fileOf(dir)), false, 'the archive is untouched');

  rows.get('WO-1').status = 'auditing';
  const frozen = flow.setOrderFlow({ id: 'WO-1', review: 'auditor', merge: 'frontend', after_merge: 'none', actor: 'architect' });
  assert.equal(frozen.ok, false);
  assert.equal(frozen.status, 409);
  assert.equal(frozen.body.code, 'review_frozen');
  const keptReviewer = flow.setOrderFlow({ id: 'WO-1', review: 'user', merge: 'auditor', after_merge: 'none', actor: 'architect' });
  assert.equal(keptReviewer.ok, true, 'the merge cell can still change while the reviewer stays');

  for (const status of ['pending_restart', 'closed']) {
    rows.get('WO-1').status = status;
    const refused = flow.setOrderFlow({ id: 'WO-1', review: 'user', merge: 'auditor', after_merge: 'none' });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, new RegExp(status));
  }
  assert.equal(flow.setOrderFlow({ id: 'WO-404', review: 'user', merge: 'auditor', after_merge: 'none' }).status, 404);
});