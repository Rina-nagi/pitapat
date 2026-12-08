const test = require('node:test');
const assert = require('node:assert');
const { makeWakeFreshness, ownerOf, orderNoticeRecipient } = require('../src/lib/wake-freshness');
const { buildIdentity } = require('../src/lib/identity');
const { normalizeAgent } = require('../src/config');

const { stubFlow } = require('./delivery-flow-stub.cjs');
const copied = stubFlow({ review: 'reviewer', merge: 'merger', after_merge: 'none' });

function storeWith(status, fields = {}) {
  const order = status === null ? undefined : {
    id: 'WO-001', status, assignee: 'worker', timeline: '[]', delivery_flow: copied, ...fields,
  };
  return { order: { getById: { get: () => order } } };
}

function freshness(status, recipient, fields = {}, enqueuedStatus = status) {
  return makeWakeFreshness(storeWith(status, fields), 'WO-001', {
    enqueuedStatus,
    recipient,
  })();
}

test('a wake-up for work that has moved on is dropped', () => {
  for (const current of ['submitted', 'auditing', 'pending_restart', 'closed', 'accepted', 'paused']) {
    const v = freshness(current, 'worker', {}, 'in_progress');
    assert.equal(v.skip, true, `${current} should be dropped`);
    assert.match(v.reason, new RegExp(current));
  }
});

test('submitted and auditing work stays fresh for the reviewer and accepted for the merger', () => {
  assert.equal(freshness('submitted', 'reviewer').skip, false);
  assert.equal(freshness('auditing', 'reviewer').skip, false);
  assert.equal(freshness('accepted', 'reviewer').skip, true);
  assert.equal(freshness('accepted', 'merger').skip, false);
});

test('a wake-up addressed to someone other than the current owner is dropped', () => {
  const v = freshness('submitted', 'worker');
  assert.equal(v.skip, true);
  assert.match(v.reason, /owned by reviewer, not worker/);
});

test('a user review does not owe any agent an action', () => {
  const delivery_flow = stubFlow({ review: 'user', merge: 'merger', after_merge: 'none' });
  assert.equal(ownerOf({ status: 'submitted', delivery_flow }), 'user');
  assert.equal(freshness('submitted', 'reviewer', { delivery_flow }).skip, true);
});

test('paused review work keeps a dependency notice fresh for the reviewer', () => {
  const timeline = JSON.stringify([{ from: 'auditing', status: 'paused' }]);
  assert.equal(freshness('paused', 'reviewer', { timeline }).skip, false);
});

test('in_progress and rejected work stays fresh for its assignee', () => {
  assert.equal(freshness('in_progress', 'worker').skip, false);
  assert.equal(freshness('rejected', 'worker').skip, false);
});

test('an order that cannot be found is delivered anyway — fail open', () => {
  const f = makeWakeFreshness(storeWith(null), 'WO-001', {
    enqueuedStatus: 'in_progress', recipient: 'worker',
  });
  assert.equal(f().skip, false);
});

test('a thrown query is delivered anyway, and says so', () => {
  const broken = { order: { getById: { get: () => { throw new Error('database is locked'); } } } };
  const v = makeWakeFreshness(broken, 'WO-001', {
    enqueuedStatus: 'in_progress', recipient: 'worker',
  })();
  assert.equal(v.skip, false);
  assert.equal(v.error, 'database is locked');
});

test('an unrecognised status is delivered anyway', () => {
  assert.equal(freshness('some_new_state', 'worker').skip, false);
});

test('order notices retarget only the exact current assignee target away from a cross-line side', () => {
  const workspaces = [
    { id: 'seat', displayName: '梅位' },
    { id: 'other-seat', displayName: '竹位' },
  ];
  const identity = buildIdentity([
    normalizeAgent({ id: 'right', workspace: 'seat', displayName: '梅副窗 · 主线',
      side: { parentThread: '主线', branch: '主线实现' } }, workspaces),
    normalizeAgent({ id: 'wrong', workspace: 'seat', displayName: '梅副窗 · 别线',
      side: { parentThread: '别线', branch: '别线实现' } }, workspaces),
    normalizeAgent({ id: 'named', workspace: 'other-seat', displayName: '竹副窗 · 别线',
      side: { parentThread: '别线', branch: '别线实现' } }, workspaces),
  ], workspaces);
  const workspaceOrder = { id: 'WO-001', assignee: 'seat', thread: '主线' };

  assert.equal(orderNoticeRecipient(workspaceOrder, 'right', identity), 'right');
  assert.equal(orderNoticeRecipient(workspaceOrder, 'wrong', identity), 'wrong');
  assert.equal(orderNoticeRecipient(workspaceOrder, 'seat', identity), 'seat');
  assert.equal(orderNoticeRecipient(workspaceOrder, 'named', identity), 'named');
  assert.equal(orderNoticeRecipient({ ...workspaceOrder, assignee: 'wrong' }, 'wrong', identity), 'seat');
});

test('a cross-line collected assignee with a main retargets to that main before dispatch', () => {
  const workspaces = [{ id: 'seat', displayName: '梅位' }];
  const identity = buildIdentity([
    normalizeAgent({ id: 'main', workspace: 'seat', displayName: '梅主窗' }, workspaces),
    normalizeAgent({ id: 'right', workspace: 'seat', displayName: '梅副窗 · 主线',
      side: { parentThread: '主线', branch: '主线实现', collected: false } }, workspaces),
    normalizeAgent({ id: 'wrong', workspace: 'seat', displayName: '梅副窗 · 别线',
      side: { parentThread: '别线', branch: '别线实现', collected: true } }, workspaces),
  ], workspaces);
  const order = { id: 'WO-001', assignee: 'wrong', thread: '主线' };

  assert.equal(orderNoticeRecipient(order, 'wrong', identity), 'main');
});

test('a retargeted same-mouse notice stays fresh after its main window opens, but not after reassignment', () => {
  const workspaces = [
    { id: 'seat', displayName: '梅位' },
    { id: 'other-seat', displayName: '竹位' },
  ];
  const side = normalizeAgent({
    id: 'side', workspace: 'seat', displayName: '梅副窗',
    side: { parentThread: '别线', branch: '别线实现', collected: false },
  }, workspaces);
  const current = { id: 'WO-001', status: 'in_progress', assignee: 'side', timeline: '[]' };
  const store = { order: { getById: { get: () => current } } };
  const identity = buildIdentity([side], workspaces);
  const check = makeWakeFreshness(store, current.id, {
    enqueuedStatus: 'in_progress', recipient: 'seat', identity,
  });

  identity.replace([
    normalizeAgent({ id: 'main', workspace: 'seat', displayName: '梅主窗' }, workspaces),
    side,
  ]);
  assert.equal(check().skip, false);
  current.assignee = 'other-seat';
  assert.equal(check().skip, true);
});

test('the reason names both states, so the log explains itself', () => {
  const v = freshness('closed', 'worker', {}, 'in_progress');
  assert.match(v.reason, /WO-001/);
  assert.match(v.reason, /in_progress/);
  assert.match(v.reason, /closed/);
});
