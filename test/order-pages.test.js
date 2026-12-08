'use strict';


const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, normalizeAgent } = require('./routes-helpers.cjs');

async function home(t) {
  const { call, ctx } = await boot(t, [normalizeAgent({
    id: 'mouse', transport: 'local', runner: 'pi', workDir: '/tmp/order-pages-agent',
  })]);
  return { call, ctx };
}

const LINES = Array.from({ length: 50 }, (_, at) => ({
  status: 'draft', ts: `2026-01-01T00:00:${String(at).padStart(2, '0')}Z`, comment: 't'.repeat(200),
}));

function bulk(ctx, count, { status = () => 'draft' } = {}) {
  const ids = [];
  for (let index = 1; index <= count; index += 1) {
    const id = `ORD-${2000 + index}`;
    ctx.store.order.create.run({
      id, project_id: null, title: `单 ${index}`, description: 'd'.repeat(20000),
      status: status(index), assignee: 'mouse', repo: 'r', created_by: 'human', timeline: JSON.stringify(LINES),
    });
    ctx.store.db.prepare('UPDATE work_orders SET created_at = ? WHERE id = ?')
      .run(`2026-01-01 00:00:${String(index % 60).padStart(2, '0')}`, id);
    ids.push(id);
  }
  return ids;
}

const walk = async (call, path) => {
  const seen = [], cursors = [];
  let cursor = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const answer = await call('GET', `${path}${cursor ? `${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}` : ''}`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.ok(Array.isArray(answer.body.orders), 'a page answers { orders, nextCursor }');
    seen.push(...answer.body.orders);
    cursor = answer.body.nextCursor;
    if (cursor) cursors.push(cursor);
    if (!cursor) return { rows: seen, pages: guard + 1, cursors };
  }
  throw new Error('the walk never ended');
};

test('a page is fifty light rows, newest first; the cursor walks the whole set with no line twice or missing', async (t) => {
  const { call, ctx } = await home(t);
  const ids = bulk(ctx, 1000);
  assert.equal(ids.length, 1000);
  const { idsScanSql } = require('../src/lib/order-page-sql');
  for (const presence of [{}, { open: true }, { thread: true }, { thread: true, assignees: true }, { status: true, q: true }]) {
    const sql = idsScanSql(presence, { terminalSql: "status NOT IN ('closed')" });
    assert.doesNotMatch(sql, /description|timeline/i, `cutting a page never selects a heavy column (${JSON.stringify(presence)})`);
  }

  const first = await call('GET', '/api/orders?limit=50');
  assert.equal(first.status, 200);
  assert.equal(first.body.orders.length, 50);
  assert.equal(typeof first.body.nextCursor, 'string');
  assert.ok(first.body.orders.every(row => !('description' in row) && !('timeline' in row)), 'no description, no timeline');
  assert.ok(first.body.orders.every(row => row.id && row.title && row.status && row.assignee), 'the card still has what it draws');
  assert.ok(JSON.stringify(first.body).length < 100000, 'fifty light rows stay small next to a thousand heavy ones');
  const expected = ctx.store.db.prepare('SELECT id FROM work_orders ORDER BY created_at DESC, id DESC LIMIT 50').all().map(row => row.id);
  assert.deepEqual(first.body.orders.map(row => row.id), expected, 'created_at descending, ties by id descending');

  const walked = await walk(call, '/api/orders?limit=50');
  assert.equal(walked.rows.length, 1000, 'every order comes back exactly once');
  assert.equal(new Set(walked.rows.map(row => row.id)).size, 1000, 'no line twice');
  const sorted = [...walked.rows].sort((a, b) => (a.created_at === b.created_at
    ? (a.id < b.id ? 1 : -1) : (a.created_at < b.created_at ? 1 : -1)));
  assert.deepEqual(walked.rows.map(row => row.id), sorted.map(row => row.id), 'created_at then id, both descending');

  const tail = await call('GET', `/api/orders?limit=50&cursor=${encodeURIComponent(walked.cursors.at(-1))}`);
  assert.equal(tail.body.nextCursor, null, 'the last page says there is nothing older');
});

test('status and q cut the pages too, and a cursor only works with the filters it was cut by', async (t) => {
  const { call, ctx } = await home(t);
  bulk(ctx, 30, { status: index => (index % 3 === 0 ? 'closed' : 'draft') });

  const closed = await walk(call, '/api/orders?limit=10&status=closed');
  assert.equal(closed.rows.length, 10);
  assert.ok(closed.rows.every(row => row.status === 'closed'));
  const drafts = await walk(call, '/api/orders?limit=10&status=draft');
  assert.equal(drafts.rows.length, 20);

  const searched = await call('GET', '/api/orders?limit=5&q=单%202');
  assert.equal(searched.status, 200);
  assert.ok(searched.body.orders.length > 0);
  assert.ok(searched.body.orders.every(row => row.title.includes('单 2')), JSON.stringify(searched.body.orders.map(row => row.title)));

  const byId = await call('GET', '/api/orders?limit=5&q=ord-202');
  assert.equal(byId.status, 200);
  assert.equal(byId.body.orders.length, 5, 'q folds ASCII case and matches id fragments');

  const cursor = searched.body.nextCursor ?? (await call('GET', '/api/orders?limit=5&q=单')).body.nextCursor;
  const reused = await call('GET', `/api/orders?limit=5&q=单%203&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(reused.status, 400, JSON.stringify(reused.body));
  assert.equal(reused.body.code, 'invalid_cursor', 'a cursor from another search is refused');
  const garbage = await call('GET', '/api/orders?limit=5&cursor=not-a-cursor');
  assert.equal(garbage.status, 400);
  assert.equal(garbage.body.code, 'invalid_cursor');
  const open = await call('GET', '/api/orders?cursor=');
  assert.equal(open.status, 400, 'an empty cursor is a bad cursor, not the first page');
});

test('log pages walk by (ts, id), so a line whose timestamp is out of id order is still reachable', async (t) => {
  const { call, ctx } = await home(t);
  const made = await call('POST', '/api/orders', { title: 'skew', assignee: 'mouse', actor: 'human' });
  const id = made.body?.data?.id || made.body?.id;
  for (let index = 1; index <= 120; index += 1) ctx.store.log.insert.run(id, 'backend', 'comment', `l${index}`);
  const rows = ctx.store.db.prepare('SELECT id FROM agent_logs WHERE work_order_id = ? ORDER BY id').all(id);
  ctx.store.db.prepare('UPDATE agent_logs SET ts = ? WHERE id = ?').run('2000-01-01T00:00:00Z', rows[50].id);

  const plain = (await call('GET', `/api/orders/${id}`)).body;
  assert.deepEqual(plain.logs.map(entry => entry.detail), Array.from({ length: 50 }, (_, at) => `l${71 + at}`),
    'the newest fifty by timestamp, the moved line opens the order');
  assert.equal(plain.logs_count, 120);

  const walked = [];
  let cursor = plain.logs_cursor, pages = 0;
  for (; cursor && pages < 20; pages += 1) {
    const page = await call('GET', `/api/orders/${id}?logs_cursor=${encodeURIComponent(cursor)}`);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.ok(page.body.logs.length > 0, `page ${pages} is not empty`);
    walked.unshift(...page.body.logs.map(entry => entry.detail));
    cursor = page.body.logs_cursor;
  }
  assert.equal(walked.length, 70, 'the older pages hold the rest');
  assert.equal(new Set(walked).size, 70, 'no line twice');
  assert.equal(walked[0], 'l51', 'the line whose timestamp is oldest comes last');
  assert.deepEqual(walked.slice(1),
    [...Array.from({ length: 50 }, (_, at) => `l${at + 1}`), ...Array.from({ length: 19 }, (_, at) => `l${at + 52}`)],
    'every line is reachable, in timestamp order');
});

test('brief=1 answers light rows, open=1 keeps only what is not closed', async (t) => {
  const { call, ctx } = await home(t);
  const ids = bulk(ctx, 12, { status: index => (index % 4 === 0 ? 'closed' : 'draft') });

  const unbounded = await call('GET', '/api/orders?brief=1');
  assert.equal(unbounded.status, 400, JSON.stringify(unbounded.body));
  assert.equal(unbounded.body.code, 'list_needs_page');
  const brief = await call('GET', '/api/orders?open=1&brief=1');
  assert.equal(brief.status, 200, JSON.stringify(brief.body));
  assert.equal(brief.body.length, 9);
  assert.ok(brief.body.every(row => !('description' in row) && !('timeline' in row)));
  assert.ok(brief.body.every(row => row.id && row.title && row.status && row.assignee && row.created_at), 'a light row keeps the card fields');

  const open = await call('GET', '/api/orders?open=1&brief=1');
  assert.equal(open.status, 200);
  assert.deepEqual(open.body.map(row => row.status), Array(9).fill('draft'));
  assert.ok(JSON.stringify(brief.body).length < 20000, 'twelve rows with 20KB descriptions still answer small');

  const picked = await call('GET', `/api/orders?ids=${ids[0]},${ids[4]}&brief=1`);
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  assert.deepEqual(picked.body.map(row => row.id).sort(), [ids[0], ids[4]].sort());
  assert.ok(picked.body.every(row => !('description' in row) && !('timeline' in row)));
});

test('order detail answers the newest fifty logs and timeline lines, and the cursors walk the rest', async (t) => {
  const { call, ctx } = await home(t);
  const made = await call('POST', '/api/orders', { title: '一', assignee: 'mouse', actor: 'human' });
  const id = made.body?.data?.id || made.body?.id;
  const other = await call('POST', '/api/orders', { title: '二', assignee: 'mouse', actor: 'human' });
  const otherId = other.body?.data?.id || other.body?.id;
  const timeline = Array.from({ length: 90 }, (_, at) => ({ status: 'draft', ts: '2026-01-01T00:00:00Z', comment: `e${at + 1}` }));
  ctx.store.db.prepare('UPDATE work_orders SET timeline = ? WHERE id = ?').run(JSON.stringify(timeline), id);
  for (let index = 1; index <= 200; index += 1) ctx.store.log.insert.run(id, 'backend', 'comment', `l${index}`);

  const plain = (await call('GET', `/api/orders/${id}`)).body;
  assert.deepEqual(plain.logs.map(entry => entry.detail), Array.from({ length: 50 }, (_, at) => `l${151 + at}`), 'the newest fifty, oldest first');
  assert.equal(plain.logs_count, 200);
  assert.equal(typeof plain.logs_cursor, 'string');
  assert.deepEqual(plain.timeline.map(entry => entry.comment), Array.from({ length: 50 }, (_, at) => `e${41 + at}`));
  assert.equal(plain.timeline_count, 90);
  assert.equal(typeof plain.timeline_cursor, 'string');

  const logs = [];
  let cursor = plain.logs_cursor;
  for (let guard = 0; cursor && guard < 20; guard += 1) {
    const page = await call('GET', `/api/orders/${id}?logs_cursor=${encodeURIComponent(cursor)}`);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    logs.unshift(...page.body.logs.map(entry => entry.detail));
    assert.equal(page.body.logs_count, 200, 'the count stays the whole order');
    cursor = page.body.logs_cursor;
  }
  assert.equal(logs.length, 150, 'the older pages hold the rest');
  assert.equal(new Set(logs).size, 150, 'no line twice');
  assert.deepEqual(logs, Array.from({ length: 150 }, (_, at) => `l${at + 1}`));

  const lines = [];
  cursor = plain.timeline_cursor;
  for (let guard = 0; cursor && guard < 20; guard += 1) {
    const page = await call('GET', `/api/orders/${id}?timeline_cursor=${encodeURIComponent(cursor)}`);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    lines.unshift(...page.body.timeline.map(entry => entry.comment));
    assert.equal(page.body.timeline_count, 90);
    cursor = page.body.timeline_cursor;
  }
  assert.equal(lines.length, 40);
  assert.deepEqual(lines, Array.from({ length: 40 }, (_, at) => `e${at + 1}`), 'walked all the way to the first line');

  const fresh = (await call('GET', `/api/orders/${id}?since=150`)).body;
  assert.deepEqual(fresh.logs.map(entry => entry.detail), Array.from({ length: 50 }, (_, at) => `l${151 + at}`));
  assert.equal(fresh.logs_cursor, null, 'since still answers every newer line and offers no cursor');
  assert.equal((await call('GET', `/api/orders/${id}?since=150&logs_cursor=${encodeURIComponent(plain.logs_cursor)}`)).status, 400, 'since and a cursor do not mix');
  assert.equal((await call('GET', `/api/orders/${id}?logs_cursor=garbage`)).body.code, 'invalid_cursor');
  assert.equal((await call('GET', `/api/orders/${otherId}?logs_cursor=${encodeURIComponent(plain.logs_cursor)}`)).body.code, 'invalid_cursor',
    'another order cursor is refused');
  assert.equal((await call('GET', `/api/orders/${id}?timeline_cursor=${encodeURIComponent(plain.logs_cursor)}`)).body.code, 'invalid_cursor',
    'the timeline will not take the logs cursor');
});
