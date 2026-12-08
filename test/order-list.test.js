'use strict';

// GET /api/orders on a mousecrew home: the filters, ?ids and ?brief=title (order-list.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, normalizeAgent } = require('./routes-helpers.cjs');
const { TERMINAL_STATES } = require('../src/lib/order-state-machine');

async function homeWithOrders(t) {
  const crew = [normalizeAgent({
    id: 'mouse', transport: 'local', runner: 'pi', workDir: '/tmp/order-list-agent',
  })];
  const { call, ctx } = await boot(t, crew);
  const ids = [];
  for (const title of ['一', '二', '三']) {
    const made = await call('POST', '/api/orders', { title, assignee: 'mouse', actor: 'human' });
    ids.push(made.body?.data?.id || made.body?.id);
  }
  assert.ok(ids.every(id => /^[A-Z]+-\d+$/.test(id)), JSON.stringify(ids));
  return { call, ctx, ids };
}

test('ids picks only those orders in full; brief=title keeps id and title only', async (t) => {
  const { call, ids } = await homeWithOrders(t);
  const [one, two, three] = ids;
  const picked = await call('GET', `/api/orders?ids=${one},${three},${one},ZZ-999`);
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  assert.deepEqual(picked.body.map(row => row.id).sort(), [one, three].sort());
  assert.ok(picked.body.every(row => 'status' in row && 'timeline' in row), 'without brief the rows stay whole');

  const titles = await call('GET', `/api/orders?ids=${two},${three}&brief=title`);
  assert.deepEqual(titles.body.sort((a, b) => a.id.localeCompare(b.id)),
    [{ id: two, title: '二' }, { id: three, title: '三' }]);

  const allTitles = await call('GET', '/api/orders?open=1&brief=title');
  assert.deepEqual(allTitles.body.map(row => Object.keys(row)), ids.map(() => ['id', 'title']));
});

test('reads without ids answer the rows they did before when bounded by open=1, and unbounded ones answer 400', async (t) => {
  const { call, ids } = await homeWithOrders(t);
  const { status } = (await call('GET', `/api/orders/${ids[0]}`)).body;
  for (const route of ['/api/orders', '/api/orders?assignee=mouse', `/api/orders?status=${status}`, '/api/orders?brief=1', '/api/orders?project_id=app']) {
    const answer = await call('GET', route);
    assert.equal(answer.status, 400, route);
    assert.equal(answer.body.code, 'list_needs_page', route);
  }
  for (const route of ['/api/orders?open=1', `/api/orders?open=1&assignee=mouse`, `/api/orders?open=1&status=${status}`]) {
    const answer = await call('GET', route);
    assert.equal(answer.status, 200, route);
    assert.deepEqual(answer.body.map(row => row.id).sort(), [...ids].sort(), route);
    assert.ok(answer.body.every(row => 'timeline' in row && 'description' in row), route);
  }
  const light = await call('GET', '/api/orders?open=1&brief=1');
  assert.equal(light.status, 200);
  assert.deepEqual(light.body.map(row => row.id).sort(), [...ids].sort());
  assert.ok(light.body.every(row => !('timeline' in row) && !('description' in row)));
  assert.ok(light.body.every(row => row.title && row.status), 'the list still has what a card shows');
});

test('ids that are not one list of order ids, too many, or mixed with other filters answer 400', async (t) => {
  const { call, ids } = await homeWithOrders(t);
  const many = Array.from({ length: 201 }, (_, index) => `APP-${index + 1}`).join(',');
  for (const query of [
    `ids=${ids[0]}&ids=${ids[1]}`,
    'ids=',
    `ids=${ids[0]},,${ids[1]}`,
    'ids=app-1',
    `ids=${many}`,
    `ids=${ids[0]}&status=assigned`,
    `ids=${ids[0]}&project_id=app`,
    `ids=${ids[0]}&assignee=mouse`,
    `ids=${ids[0]}&status=`,
    `ids=${ids[0]}&project_id=`,
    `ids=${ids[0]}&assignee=`,
    `ids=${ids[0]}&thread=main`,
    `ids=${ids[0]}&thread=`,
    `ids=${ids[0]}&open=1`,
  ]) {
    const answer = await call('GET', `/api/orders?${query}`);
    assert.equal(answer.status, 400, query.slice(0, 60));
    assert.equal(typeof answer.body.error, 'string', query.slice(0, 60));
  }
  const exactlyEnough = Array.from({ length: 200 }, (_, index) => `APP-${index + 1}`).join(',');
  assert.equal((await call('GET', `/api/orders?ids=${exactlyEnough}`)).status, 200);
});

test('the only terminal order state is the one the transition table gives no way out of', () => {
  assert.deepEqual(TERMINAL_STATES, ['closed']);
});

test('thread and open narrow the list, and every given filter applies together', async (t) => {
  const { call, ctx, ids } = await homeWithOrders(t);
  const [one, two, three] = ids;
  const place = ctx.store.db.prepare('UPDATE work_orders SET thread=?, status=COALESCE(?, status) WHERE id=?');
  place.run('主线 · 甲', null, one);
  place.run('主线 · 甲', 'closed', two);
  place.run('主线 · 乙', null, three);
  const { status } = (await call('GET', `/api/orders/${one}`)).body;
  assert.notEqual(status, 'closed');
  const thread = encodeURIComponent('主线 · 甲');
  for (const [query, expected] of [
    [`thread=${thread}`, [one, two]],
    ['open=1', [one, three]],
    [`thread=${thread}&open=1`, [one]],
    [`thread=${thread}&open=1&status=${status}`, [one]],
    [`thread=${thread}&open=1&status=closed`, []],
    [`thread=${encodeURIComponent('主线 · 乙')}&assignee=mouse&open=1`, [three]],
    [`thread=${thread}&brief=title`, [one, two]],
    ['thread=nowhere', []],
  ]) {
    const answer = await call('GET', `/api/orders?${query}`);
    assert.equal(answer.status, 200, query);
    assert.deepEqual(answer.body.map(row => row.id).sort(), [...expected].sort(), query);
  }
});

test('open answers 400 for anything but 1 instead of falling back to every order', async (t) => {
  const { call } = await homeWithOrders(t);
  for (const query of ['open=2', 'open=', 'open=true', 'open=1&open=1', 'open=0&thread=main']) {
    const answer = await call('GET', `/api/orders?${query}`);
    assert.equal(answer.status, 400, query);
    assert.match(answer.body.error, /open 只认 1/, query);
  }
});
