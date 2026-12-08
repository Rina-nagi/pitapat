'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequestBudget, countQuery } = require('../src/lib/request-budget');

function scene() {
  const reports = [], logs = [];
  const budget = createRequestBudget({ sourceRun: true, sender: () => 'main',
    report: (_who, text) => reports.push(text), logbook: { append: line => logs.push(line) } });
  const call = (path, query, work = () => {}) => {
    const req = { method: 'GET', path, query };
    const res = new EventEmitter();
    Object.assign(res, { getHeader: () => undefined, json() {}, writableFinished: true, statusCode: 200 });
    budget.middleware(req, res, () => { work(); res.json({ entries: [] }); res.emit('finish'); });
  };
  return { reports, logs, call };
}

test('frozen two seconds: first pages and other cursors report once, two export continuations never report', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const paths = ['/api/workspaces/desk/conversation-export', '/api/agents/one/sessions/session-one/conversation-export'];
  for (const path of paths) {
    const first = scene();
    for (let i = 0; i < 31; i++) first.call(path, { limit: '200' });
    assert.equal(first.reports.length, 1); assert.match(first.reports[0], /同一条路由|在 2 秒里来了 31 次/);
  }
  const other = scene();
  for (let i = 0; i < 31; i++) other.call('/api/group/history', { cursor: 'more' });
  assert.equal(other.reports.length, 1); assert.match(other.reports[0], /GET \/api\/group\/history 在 2 秒里来了 31 次/);
  for (const path of paths) {
    const continuation = scene();
    for (let i = 0; i < 200; i++) continuation.call(path, { cursor: `page-${i}`, limit: '200' });
    assert.deepEqual(continuation.reports, [], '200 export continuations do not report');
  }
});

test('an export continuation still reports query totals and records slow requests', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const h = scene();
  h.call('/api/workspaces/desk/conversation-export', { cursor: 'more' }, () => {
    for (let i = 0; i < 21; i++) countQuery();
    t.mock.timers.tick(1000);
  });
  assert.equal(h.reports.length, 1); assert.match(h.reports[0], /这一次查库 21 次/);
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].kind, 'slow-request');
  assert.match(h.logs[0].text, /用了 1000 毫秒.*查库 21 次/);
});
