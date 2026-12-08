const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { open } = require('../src/db');
const { UserReports, FILE } = require('../src/lib/user-reports');
const { createSideWindowsRouter } = require('../src/routes/side-windows');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const MoveTableArchive = require('../src/lib/MoveTableArchive');

async function fixture(t) {
  const { root } = temporaryRoot(t);
  const store = open(path.join(root, 'store.db'));
  const windows = new Map(), statuses = new Map(), queried = [];
  const manager = {
    list: () => [...windows.values()], get: id => windows.get(id),
    status(ids = [...windows.keys()]) {
      queried.push([...ids]);
      return Object.fromEntries(ids.map(id => [id, statuses.get(id) || {}]));
    },
  };
  let time = Date.UTC(2026, 0, 1), sequence = 0;
  const reports = new UserReports({ dataDir: root, manager,
    mainAgent: { resolve: () => ({ problem: 'missing' }) },
    now: () => time, randomUUID: () => String(++sequence),
  });
  const app = express();
  app.use(createSideWindowsRouter({ manager, store, userReports: reports }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const read = async () => {
    const response = await fetch(`${base}/api/user-notifications`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(Object.keys(data), ['notifications']);
    return data.notifications;
  };
  const add = (id, side) => windows.set(id, { id, displayName: id, side });
  return { root, store, windows, statuses, queried, manager, reports, read, add, base,
    tick() { time += 1000; return new Date(time).toISOString(); } };
}

test('notification status reads stay at the uncollected window count with 10, 100 or 1000 collected sides', async t => {
  const h = await fixture(t);
  h.add('main'); h.add('side', { collected: false }); h.add('legacy-side', {});
  let previous = 0;
  for (const count of [10, 100, 1000]) {
    for (let index = previous; index < count; index++) h.add(`collected${index}`, { collected: true });
    previous = count;
    h.queried.length = 0;
    await h.read();
    assert.deepEqual(h.queried, [['main', 'side', 'legacy-side']]);
  }
  t.diagnostic('collected windows 10/100/1000: status asks 3/3/3 window ids');
});

async function readIndexedNotifications(h, t) {
  const prepare = h.store.db.prepare.bind(h.store.db), queries = [];
  h.store.db.prepare = sql => { queries.push(sql); return prepare(sql); };
  let notifications;
  try { notifications = await h.read(); } finally { h.store.db.prepare = prepare; }
  assert.equal(queries.length, 1);
  assert.doesNotMatch(queries[0], /SELECT\s+\*/i);
  assert.doesNotMatch(queries[0], /LIMIT/i);
  const plan = prepare(`EXPLAIN QUERY PLAN ${queries[0]}`).all('submitted', 'auditing');
  const statusIndexes = prepare("SELECT name FROM pragma_index_list('work_orders')").all()
    .filter(index => prepare('SELECT name FROM pragma_index_info(?) WHERE seqno = 0').get(index.name)?.name === 'status');
  const usedIndexes = plan.map(row => /SEARCH work_orders USING (?:COVERING )?INDEX (.+?) \(status=\?\)/.exec(row.detail)?.[1]);
  assert.ok(statusIndexes.some(index => usedIndexes.includes(index.name)), JSON.stringify(plan));
  for (const row of plan) t.diagnostic(row.detail);
  return notifications;
}

function flow(who) {
  return JSON.stringify({ review: { who, workspace: who === 'user' ? null : 'auditor' },
    merge: { who: 'main', workspace: 'main' }, after_merge: { who: 'none', workspace: null } });
}

test('notification response keeps the latest 25 approvals and 25 user reviews, plus at most 50 recent notices', async t => {
  const h = await fixture(t);
  for (let index = 0; index < 30; index++) {
    const id = `window${index}`;
    h.add(id); h.tick();
    h.reports.approvalOpened(id, { requestId: id, title: id });
  }
  h.tick();
  h.reports.approvalOpened('window0', { requestId: 'second', title: 'updated first' });
  const approvalsOnly = await h.read();
  assert.deepEqual(approvalsOnly.map(item => item.windowId), ['window0', ...Array.from({ length: 24 }, (_, i) => `window${29 - i}`)]);
  for (let index = 0; index < 60; index++) {
    h.tick();
    h.reports.beginFailure({ agent: null, windowId: null, caller: `report${index}`, eventName: `event${index}` });
  }
  const insert = h.store.db.prepare(`INSERT INTO work_orders
    (id, title, status, audit_revision, delivery_flow, updated_at) VALUES (?, ?, ?, ?, ?, ?)`);
  for (const who of ['user', 'workspace']) {
    for (let index = 0; index < 30; index++) insert.run(`${who}-${index}`, `Title ${index}`,
      index % 2 ? 'submitted' : 'auditing', 3, flow(who), h.tick());
  }
  const updated = h.tick();
  h.store.db.prepare('UPDATE work_orders SET updated_at = ? WHERE id = ?').run(updated, 'user-0');
  const notifications = await readIndexedNotifications(h, t);
  assert.equal(notifications.length, 100);
  const approvals = notifications.filter(item => item.windowId !== null);
  assert.deepEqual(approvals, approvalsOnly);
  assert.equal(notifications.filter(item => item.kind === 'report').length, 50);
  const reviews = notifications.filter(item => item.orderId);
  const expected = [0, ...Array.from({ length: 24 }, (_, i) => 29 - i)];
  assert.deepEqual(reviews, expected.map(index => ({
    title: `user-${index} 等你验收`, body: `Title ${index}`,
    id: `order-review-user-${index}-${index % 2 ? 4 : 3}`,
    kind: 'approval', orderId: `user-${index}`, windowId: null, closed: false, revision: 1,
  })));
  assert.deepEqual(Object.keys(approvals[0]).sort(), ['id', 'kind', 'windowId', 'title', 'body', 'closed', 'revision', 'createdAt', 'updatedAt'].sort());
});

test('review notifications use the active status index before and after home tables are archived', async t => {
  const h = await fixture(t);
  const insert = id => h.store.db.prepare(`INSERT INTO work_orders
    (id, title, status, audit_revision, delivery_flow) VALUES (?, ?, 'submitted', 0, ?)`)
    .run(id, id, flow('user'));
  insert('before-move');
  assert.deepEqual((await readIndexedNotifications(h, t)).map(row => row.orderId), ['before-move']);
  h.store.transaction(() => new MoveTableArchive(h.store).replace(['work_orders']))();
  assert.deepEqual(await readIndexedNotifications(h, t), []);
  insert('after-move');
  assert.deepEqual((await readIndexedNotifications(h, t)).map(row => row.orderId), ['after-move']);
});

test('collecting an approval window closes its persisted record and the real desktop notification consumer closes it', async t => {
  const h = await fixture(t);
  h.add('side', { collected: false });
  const { default: startNotifications } = await import('../desktop/renderer/src/userReportNotifications.js');
  const shown = [], errors = [], listeners = new Set();
  let completed = 0;
  const stop = startNotifications({
    client: { device: () => ({ kind: 'local', state: 'ready' }),
      api: async () => { const notifications = await h.read(); completed++; return { notifications }; },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } },
    getAgents: () => Object.fromEntries(h.windows), onOpen() {}, onOpenOrder() {}, onError: value => errors.push(value),
    createNotification(title, options) {
      const item = { title, ...options, close() { item.closed = true; } };
      shown.push(item); return item;
    },
  });
  t.after(stop);
  await waitFor(() => completed === 1);
  await new Promise(resolve => setImmediate(resolve));
  h.reports.approvalOpened('side', { requestId: 'request', title: 'read a file' });
  for (const listener of listeners) listener();
  await waitFor(() => shown.length === 1);
  const opened = (await h.read())[0];
  h.windows.get('side').side.collected = true;
  h.queried.length = 0;
  for (const listener of listeners) listener();
  await waitFor(() => shown[0].closed);
  assert.deepEqual(h.queried, [[]]);
  const persisted = JSON.parse(fs.readFileSync(path.join(h.root, FILE), 'utf8')).notifications.find(item => item.id === opened.id);
  assert.equal(persisted.closed, true);
  assert.equal(persisted.revision, opened.revision + 1);
  const reopened = new UserReports({ dataDir: h.root, manager: h.manager });
  assert.equal(reopened.list().find(item => item.id === opened.id).closed, true);
  assert.deepEqual(errors, []);
});

async function waitFor(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('notification did not settle');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
