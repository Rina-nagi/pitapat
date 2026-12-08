const test = require('node:test');
const assert = require('node:assert/strict');
const { threadWriteReceipt } = require('../src/lib/thread-write-receipt');
const { toLocalThread, toLocalWrite } = require('../src/lib/home-data-shape');

function thread(overrides = {}) {
  return {
    name: 'Main', status: 'building', owner: 'mouse-a', next: 'ship', goal: 'long goal', blocked_by: '', archived: false,
    progress: { done: 1, total: 2, current_idx: 2 },
    plan: [
      { idx: 1, text: 'one', done: true, order: 'APP-1', order_id: 'APP-1' },
      { idx: 2, text: 'two', done: false, order: '' },
    ],
    log: [{ id: 7, at: '2026-11-29 23:00:00', who: 'a', what: 'older', phase: 'building' },
      { id: 8, at: '2026-11-29 23:01:00', who: 'a', what: 'newest', phase: 'building' }],
    log_count: 2, orders: [{ id: 'APP-1' }], branches: [], asks: [],
    ...overrides,
  };
}

const answered = (data, extra = {}) => ({ ok: true, data: { ok: true, data, hint: null, ...extra } });

test('a log write answers with the thread head and the newest line only', () => {
  const result = threadWriteReceipt('thread_log', { name: 'Main', what: 'newest' }, answered(thread(), { hint: 'h' }));
  assert.deepEqual(result, { ok: true, data: { ok: true, hint: 'h', data: {
    name: 'Main', status: 'building', owner: 'mouse-a', next: 'ship', progress: { done: 1, total: 2, current_idx: 2 }, log_count: 2,
    last_log: { id: 8, at: '2026-11-29 23:01:00', who: 'a', what: 'newest' }, more: '全文用 thread_show',
  } } });
});

test('writes that replace the plan carry the new plan, one-item writes carry that item', () => {
  for (const [name, args] of [['thread_plan', { text: 'one\ntwo' }], ['thread_log', { plan: 'one\ntwo' }],
    ['thread_promote', { plan_items: ['one', 'two'] }]]) {
    assert.deepEqual(threadWriteReceipt(name, args, answered(thread())).data.data.plan,
      [{ n: 1, done: true, text: 'one', order: 'APP-1' }, { n: 2, done: false, text: 'two' }], name);
  }
  assert.deepEqual(threadWriteReceipt('thread_log', { check: 1 }, answered(thread())).data.data.plan_item,
    { n: 1, done: true, text: 'one', order: 'APP-1' });
  assert.deepEqual(threadWriteReceipt('thread_uncheck', { n: 2 }, answered(thread())).data.data.plan_item,
    { n: 2, done: false, text: 'two' });
  assert.equal(threadWriteReceipt('thread_promote', {}, answered(thread())).data.data.plan, undefined);
});

test('a set write shows the field it just set', () => {
  const data = threadWriteReceipt('thread_set', { field: 'goal', value: 'long goal' }, answered(thread())).data.data;
  assert.equal(data.goal, 'long goal');
  assert.equal(threadWriteReceipt('thread_log', {}, answered(thread())).data.data.goal, undefined);
});

test('blocked and archived show only when set; top-level fields stay', () => {
  const result = threadWriteReceipt('thread_finish', { snapshot: 's' },
    answered(thread({ blocked_by: '等她', archived: true, log: [] }), { open_plan_items: 1 }));
  assert.equal(result.data.open_plan_items, 1);
  assert.equal(result.data.data.blocked_by, '等她');
  assert.equal(result.data.data.archived, true);
  assert.equal(result.data.data.last_log, null);
});

test('anything that is not a successful thread write passes through untouched', () => {
  const refused = { ok: false, data: { error: 'evidence_required', detail: '勾项要带 evidence' } };
  const notThread = { ok: true, data: { ok: true, data: { name: 'Main', log: [] } } };
  const shown = { ok: true, data: thread() };
  assert.equal(threadWriteReceipt('thread_log', {}, refused), refused);
  assert.equal(threadWriteReceipt('thread_log', {}, notThread), notThread);
  assert.equal(threadWriteReceipt('thread_show', {}, shown), shown);
  assert.equal(threadWriteReceipt('thread_ask', {}, answered(thread())).data.data.plan.length, 2);
});

test('a write through the server home answers with the same receipt keys', () => {
  const row = {
    thread: 'Main', status: '施工中', owner: 'mouse-a', updated: '2026-11-30', goal: 'long goal', next: 'ship',
    blocked: '', space: '公共', archived_at: null, kind: '主线', progress: { done: 1, total: 2, current_idx: 2 },
    plan: [{ idx: 1, done: true, text: 'one', order: 'APP-1' }, { idx: 2, done: false, text: 'two', order: '' }],
    log: [{ date: '2026-11-29 23:00', who: 'a', what: 'older' }, { date: '2026-11-30 00:10', who: 'a', what: 'newest' }],
    discussion_log_count: 0, asks: [], branches: [], orders: [{ id: 'APP-1' }],
  };
  const fromServer = (payload) => ({ ok: true, data: toLocalWrite(payload, (thread) => toLocalThread(thread, 'pending_owner')) });
  const checked = threadWriteReceipt('thread_log', { what: 'newest', check: 1, evidence: 'e' },
    fromServer({ ok: true, data: row, hint: null, plan_idx: 1 }));
  assert.deepEqual(checked, { ok: true, data: { ok: true, hint: null, plan_idx: 1, data: {
    name: 'Main', status: 'building', owner: 'mouse-a', next: 'ship', progress: { done: 1, total: 2, current_idx: 2 }, log_count: 2,
    last_log: { id: null, at: '2026-11-30 00:10', who: 'a', what: 'newest' },
    plan_item: { n: 1, done: true, text: 'one', order: 'APP-1' }, more: '全文用 thread_show',
  } } });
  const local = threadWriteReceipt('thread_log', { what: 'newest' }, answered(thread())).data.data;
  const server = threadWriteReceipt('thread_log', { what: 'newest' }, fromServer({ ok: true, data: row, hint: null, plan_idx: null })).data.data;
  assert.deepEqual(Object.keys(server), Object.keys(local));
  assert.deepEqual(Object.keys(server.last_log), Object.keys(local.last_log));
});
