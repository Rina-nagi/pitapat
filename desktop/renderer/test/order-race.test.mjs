import test from 'node:test';
import assert from 'node:assert/strict';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const card = (id, status) => ({ id, status });
const listRead = '?open=1&brief=1', cardRead = /^\?ids=([^&]+)&brief=1$/;

// The real hook on the real device client; order reads stay open until the test answers them, so the completion order is the test's.
async function harness(t) {
  const requests = [];
  const reply = ({ route, url }) => {
    if (route === '/api/agents/status') return Response.json({});
    if (route !== '/api/orders') return;
    const one = cardRead.exec(url.search), held = Promise.withResolvers();
    requests.push({ route: url.search === listRead ? '/api/orders' : one ? `/api/orders/${one[1]}` : route + url.search, ...held });
    return held.promise.then(data => Response.json(data));
  };
  const h = await crewHarness(t, { reply });
  const find = (route, occurrence) => { const request = requests.filter(item => item.route === route)[occurrence]; assert.ok(request, `Request exists: ${route} #${occurrence}`); return request; };
  return {
    requests,
    reply(route, data, occurrence = 0) { const request = find(route, occurrence); return h.run(() => request.resolve(data)); },
    fail(route, error, occurrence = 0) { const request = find(route, occurrence); return h.run(() => request.reject(error)); },
    event: (id, type = 'order_update') => h.groupEvent({ type, order_id: id }),
    orders: () => h.crew().orders,
    latest: () => h.crew().orderRows,
    ready: () => h.crew().ordersReady,
    refresh: () => h.run(() => { h.crew().refreshOrders(); }),
    remount: () => h.replaceClient(),
  };
}

for (const initialLoad of [true, false]) {
  test(`${initialLoad ? 'initial' : 'manual'} old list cannot revert an SSE-updated card`, async t => {
    const h = await harness(t);
    if (!initialLoad) { await h.reply('/api/orders', [card('WO-001', 'draft')]); await h.refresh(); }
    await h.event('WO-001');
    await h.reply('/api/orders/WO-001', [card('WO-001', 'closed')]);
    assert.equal(h.orders().some(item => item.id === 'WO-001'), false, 'a closed card leaves the resident copy');
    assert.equal(h.latest()['WO-001'].status, 'closed', 'the newest row is still known');
    await h.reply('/api/orders', [card('WO-001', 'draft'), card('WO-002', 'assigned')], initialLoad ? 0 : 1);
    assert.equal(h.orders().some(item => item.id === 'WO-001'), false, 'an old list cannot bring the closed card back');
    assert.equal(h.latest()['WO-001'].status, 'closed');
    assert.equal(h.orders().find(item => item.id === 'WO-002').status, 'assigned');
    assert.equal(h.requests.filter(item => item.route === '/api/orders/WO-001').length, 1);
    assert.equal(h.requests.filter(item => item.route === '/api/orders').length, initialLoad ? 1 : 2);
  });
}

test('a late list cannot erase a newly created card absent from its snapshot', async t => {
  const h = await harness(t);
  await h.event('WO-002', 'order_card');
  await h.reply('/api/orders/WO-002', [card('WO-002', 'assigned')]);
  await h.reply('/api/orders', [card('WO-001', 'draft')]);
  assert.equal(h.orders().length, 2);
  assert.equal(h.orders().find(item => item.id === 'WO-002').status, 'assigned');
});

test('a newer event card still applies when the older list finishes first', async t => {
  const h = await harness(t);
  await h.event('WO-001');
  await h.reply('/api/orders', [card('WO-001', 'draft')]);
  await h.reply('/api/orders/WO-001', [card('WO-001', 'closed')]);
  assert.equal(h.orders().length, 0);
  assert.equal(h.latest()['WO-001'].status, 'closed');
});

test('an older card response cannot undo a newer list snapshot', async t => {
  const h = await harness(t);
  await h.reply('/api/orders', [card('WO-001', 'draft')]);
  await h.event('WO-001'); await h.refresh();
  await h.reply('/api/orders', [card('WO-001', 'closed')], 1);
  await h.reply('/api/orders/WO-001', [card('WO-001', 'assigned')]);
  assert.equal(h.orders()[0].status, 'closed');
  // A later authoritative list can still remove an item; stale overlays are not permanent.
  await h.refresh(); await h.reply('/api/orders', [], 2);
  assert.equal(h.orders().length, 0);
});

test('repeated card events coalesce, and the follow-up read survives a list interleaving', async t => {
  const h = await harness(t);
  await h.reply('/api/orders', [card('WO-001', 'draft')]);
  await h.event('WO-001'); await h.event('WO-001'); await h.refresh();
  await h.reply('/api/orders', [card('WO-001', 'auditing')], 1);
  await h.reply('/api/orders/WO-001', [card('WO-001', 'assigned')]);
  assert.equal(h.orders()[0].status, 'auditing');
  await h.reply('/api/orders/WO-001', [card('WO-001', 'closed')], 1);
  assert.equal(h.orders().length, 0);
  assert.equal(h.latest()['WO-001'].status, 'closed');
  assert.equal(h.requests.filter(item => item.route === '/api/orders/WO-001').length, 2);
});

test('orders become ready after a complete empty list and remain ready across refresh and effect replacement', async t => {
  const h = await harness(t);
  assert.equal(h.ready(), false);
  await h.reply('/api/orders', []); assert.equal(h.ready(), true); assert.equal(h.orders().length, 0);
  await h.refresh(); assert.equal(h.ready(), true);
  await h.remount(); assert.equal(h.ready(), true);
});

test('failed lists and single-card replies do not claim a complete list was read', async t => {
  const h = await harness(t);
  await h.fail('/api/orders', new Error('Not connected'));
  assert.equal(h.ready(), false);
  await h.event('WO-001'); await h.reply('/api/orders/WO-001', [card('WO-001', 'draft')]);
  assert.equal(h.orders().length, 1); assert.equal(h.ready(), false);
  await h.refresh(); await h.reply('/api/orders', [], 1); assert.equal(h.ready(), true);
});

test('a disposed initial list cannot mark the replacement effect ready', async t => {
  const h = await harness(t);
  await h.remount(); await h.reply('/api/orders', []); assert.equal(h.ready(), false);
  await h.reply('/api/orders', [], 1); assert.equal(h.ready(), true);
});

test('effect replacement retains ordering and ignores requests from the disposed effect', async t => {
  const h = await harness(t);
  await h.event('WO-001'); await h.reply('/api/orders/WO-001', [card('WO-001', 'assigned')]);
  await h.remount();
  await h.reply('/api/orders', [card('WO-001', 'closed')], 1);
  await h.reply('/api/orders', [card('WO-001', 'draft')], 0);
  assert.equal(h.orders()[0].status, 'closed');
});

test('a newer list replaces an existing single-card overlay even when the timestamp is unchanged', async t => {
  const h = await harness(t);
  const previous = { ...card('WO-001', 'submitted'), updated_at: '2026-01-01', delivery_flow: { source: 'default', after_merge: { who: 'main' } } };
  const current = { ...previous, delivery_flow: { source: 'this_order', after_merge: { who: 'merger' } } };
  await h.reply('/api/orders', [previous]);
  await h.event('WO-001'); await h.reply('/api/orders/WO-001', [previous]);
  assert.deepEqual(h.latest()['WO-001'], previous);
  await h.refresh(); await h.reply('/api/orders', [current], 1);
  assert.deepEqual(h.orders()[0], current);
  assert.deepEqual(h.latest()['WO-001'], current);
});

test('a later single-card read stays protected when an earlier list finishes afterwards', async t => {
  const h = await harness(t);
  const previous = { ...card('WO-001', 'submitted'), updated_at: '2026-01-01', delivery_flow: { source: 'default', after_merge: { who: 'main' } } };
  const current = { ...previous, delivery_flow: { source: 'this_order', after_merge: { who: 'merger' } } };
  await h.reply('/api/orders', [previous]);
  await h.refresh(); await h.event('WO-001'); await h.reply('/api/orders/WO-001', [current]);
  await h.reply('/api/orders', [previous], 1);
  assert.deepEqual(h.orders()[0], current);
  assert.deepEqual(h.latest()['WO-001'], current);
});
