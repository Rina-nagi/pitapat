'use strict';

// test/asks-map-watch-reads.test.js — the ask list in SQL, the map by layer,
// and the reminder list's open/ended split. Removed whole reads return 400;
// supported views retain the same rows and order.

const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, CREW, TOKEN } = require('./routes-helpers.cjs');

function mkThread(store, name, { owner = 'backend', status = 'building', kind = 'main', project = '' } = {}) {
  store.thread.create.run(name, owner, status, 'public', kind, '', '', null, project, '', null, '');
}

function seedProjects(store) {
  const insert = store.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)');
  for (const p of ['proj-a', 'proj-b']) {
    try { insert.run(p, p); } catch { /* exists */ }
  }
}

// asks: created through the real endpoint with a scoped token (the ask door
// is machine-only) so timestamps and ids are real
async function seedAsks(call, ctx, store, count = 8) {
  mkThread(store, 'ask-line', { project: 'proj-a' });
  mkThread(store, 'other-line', { project: 'proj-b' });
  const scoped = ctx.scopedTokens.create('backend');
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const thread = i % 2 === 0 ? 'ask-line' : 'other-line';
    const answer = await call('POST', `/api/threads/${thread}/asks`, { who: 'backend', text: `question ${i}` }, { token: scoped });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    ids.push(answer.body.ask.id);
  }
  return { ids, scoped };
}

test('ask list: SQL filtering matches the legacy rows, paging walks backwards without gaps', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seedProjects(ctx.store);
  const { ids, scoped } = await seedAsks(call, ctx, ctx.store, 8);
  // close every third one through the real door
  for (const i of [2, 5]) {
    const closed = await call('POST', `/api/asks/${ids[i]}/close`, { who: 'backend', decision: 'done asking' }, { token: scoped });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
  }

  const legacy = await call('GET', '/api/asks');
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.asks.length, 6, 'closed asks stay out of the default read');
  const asksOrder = legacy.body.asks.map((a) => a.id);
  assert.deepEqual(asksOrder, [...asksOrder].sort((x, y) => x - y), 'legacy order: asked_at, id ascending');

  for (const [label, query, check] of [
    ['by thread', '/api/asks?thread=ask-line', (a) => a.thread === 'ask-line'],
    ['by project', '/api/asks?project=proj-b', (a) => a.thread === 'other-line'],
    ['closed state', '/api/asks?state=closed&limit=20', (a) => a.state === 'closed'],
  ]) {
    const answer = await call('GET', query);
    assert.equal(answer.status, 200);
    assert.ok(answer.body.asks.length > 0, label);
    assert.ok(answer.body.asks.every(check), label);
  }

  // id=<n>: closed one invisible under the default state, visible when asked for
  const closedId = ids[2];
  const byIdDefault = await call('GET', `/api/asks?id=${closedId}`);
  assert.deepEqual(byIdDefault.body.asks, [], 'a closed ask is empty under the default state');
  const byIdClosed = await call('GET', `/api/asks?id=${closedId}&state=closed`);
  assert.equal(byIdClosed.body.asks.length, 1);
  assert.equal(byIdClosed.body.asks[0].id, closedId);
  const badId = await call('GET', '/api/asks?id=abc');
  assert.equal(badId.status, 400);

  // paging: newest first, walk back to the beginning exactly once
  const seen = new Set();
  let cursor = null;
  let firstShape = null;
  let terminated = false;
  for (let page = 0; page < 20; page += 1) {
    const url = `/api/asks?state=open,replied,closed&${cursor ? `cursor=${encodeURIComponent(cursor)}` : 'limit=3'}`;
    const answer = await call('GET', url);
    assert.equal(answer.status, 200);
    if (!firstShape) firstShape = answer.body;
    assert.ok(Array.isArray(answer.body.asks), 'paged shape carries asks');
    assert.equal(Object.hasOwn(answer.body, 'nextCursor'), true);
    for (const a of answer.body.asks) {
      assert.ok(!seen.has(a.id), `no repeats: ${a.id}`);
      seen.add(a.id);
    }
    if (!answer.body.nextCursor) { terminated = true; break; }
    cursor = answer.body.nextCursor;
  }
  assert.equal(seen.size, 8, 'paging covers every ask exactly once');
  assert.equal(terminated, true, 'paging terminates with nextCursor null');

  const foreignCursor = await call('GET', `/api/asks?state=closed&cursor=${encodeURIComponent(firstShape.nextCursor)}`);
  assert.equal(foreignCursor.status, 400);
  assert.deepEqual(foreignCursor.body, { code: 'invalid_cursor' });
  const idWithLimit = await call('GET', `/api/asks?id=${ids[0]}&limit=2`);
  assert.equal(idWithLimit.status, 400, 'id never mixes with paging');

  const limited = await call('GET', '/api/asks?state=closed&limit=2');
  assert.equal(limited.status, 200);
  assert.equal(limited.body.asks.length, 2);
  assert.deepEqual(limited.body.asks.map((a) => a.id).sort((x, y) => x - y), [ids[2], ids[5]]);

  for (const state of ['closed', 'open,replied,closed']) {
    const query = `space=all&include_archived=1&state=${state}`;
    const whole = await call('GET', `/api/asks?${query}`);
    assert.equal(whole.status, 400);
    assert.equal(whole.body.code, 'list_needs_page');
    const expected = (await Promise.all(ids.map(id => call('GET', `/api/asks?${query}&id=${id}`))))
      .flatMap(answer => answer.body.asks).sort((a, b) => b.id - a.id);
    const collected = [];
    let next = null;
    for (let page = 0; page < 10; page += 1) {
      const answer = await call('GET', `/api/asks?${query}&limit=2${next ? `&cursor=${encodeURIComponent(next)}` : ''}`);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      collected.push(...answer.body.asks);
      next = answer.body.nextCursor;
      if (!next) break;
    }
    assert.equal(next, null);
    assert.deepEqual(collected, expected);
  }
});

test('map layers: root, parent and item answer the same facts as the whole tree', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seedProjects(ctx.store);
  const add = async (body) => {
    const answer = await call('POST', '/api/maps', body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body.data.id;
  };
  const root1 = await add({ project: 'proj-a', text: 'root one' });
  const child1 = await add({ project: 'proj-a', text: 'child one', parent_id: root1 });
  const leaf1 = await add({ project: 'proj-a', text: 'leaf under child', parent_id: child1 });
  const root2 = await add({ project: 'proj-a', text: 'root two' });
  await add({ project: 'proj-b', text: 'other project item' });
  mkThread(ctx.store, 'map-line', { project: 'proj-a' });
  await call('PATCH', '/api/threads/map-line', { field: 'map_item', value: String(leaf1) });
  mkThread(ctx.store, 'other-project-line', { project: 'proj-b' });

  const whole = await call('GET', '/api/maps/proj-a');
  assert.equal(whole.status, 400);
  assert.equal(whole.body.code, 'map_needs_view');

  const root = await call('GET', '/api/maps/proj-a?root=1');
  assert.equal(root.status, 200);
  assert.deepEqual(Object.keys(root.body).sort(), ['has_items', 'progress', 'project']);
  assert.deepEqual(root.body.progress, { done: 0, total: 2 }, 'the two leaves contribute to project progress');
  assert.equal(root.body.has_items, true);

  const rootLevel = await call('GET', '/api/maps/proj-a?parent=');
  assert.equal(rootLevel.status, 200);
  assert.equal(rootLevel.body.item, null, 'root level carries no item');
  assert.deepEqual(rootLevel.body.items.map((x) => x.id).sort(), [root1, root2].sort());
  const summary1 = rootLevel.body.items.find((x) => x.id === root1);
  assert.equal(summary1.children_count, 1);
  assert.equal(summary1.children_done, 0);
  assert.equal(summary1.thread_count, 1, 'the subtree thread count reaches down to the leaf');
  assert.deepEqual(summary1.leaf_progress, { done: 0, total: 1 });
  const summary2 = rootLevel.body.items.find((x) => x.id === root2);
  assert.equal(summary2.thread_count, 0);
  assert.deepEqual(summary2.leaf_progress, { done: 0, total: 1 }, 'a bare root is itself a leaf');

  const childLevel = await call('GET', `/api/maps/proj-a?parent=${child1}`);
  assert.equal(childLevel.body.item.id, child1);
  assert.equal(childLevel.body.threads.length, 0, 'nothing hangs on the middle item');
  const leafLevel = await call('GET', `/api/maps/proj-a?parent=${leaf1}`);
  assert.equal(leafLevel.body.threads.length, 1);
  const card = leafLevel.body.threads[0];
  assert.deepEqual(Object.keys(card).sort(), ['blocked_by', 'holder', 'kind', 'name', 'next', 'progress', 'status']);
  assert.equal(card.name, 'map-line');
  assert.equal(card.kind, 'main');

  const item = await call('GET', `/api/maps/proj-a?item=${leaf1}`);
  assert.deepEqual(item.body.item, { id: leaf1, parent_id: child1, text: 'leaf under child', done: false });

  // a mainline of ANOTHER project never enters this project's tree even if
  // somehow pointed at it — the join goes through this project's items only
  const leafNames = JSON.stringify([rootLevel.body, childLevel.body, leafLevel.body]);
  assert.ok(leafNames.includes('map-line'));
  assert.ok(!leafNames.includes('other project item'));
  assert.ok(!leafNames.includes('other-project-line'));

  for (const [label, url, status] of [
    ['two modes', `/api/maps/proj-a?root=1&parent=${root1}`, 400],
    ['bad root', '/api/maps/proj-a?root=2', 400],
    ['bad id', '/api/maps/proj-a?parent=abc', 400],
    ['foreign item', '/api/maps/proj-a?parent=99999', 404],
  ]) {
    const answer = await call('GET', url);
    assert.equal(answer.status, status, `${label}: ${JSON.stringify(answer.body)}`);
  }
  const otherProjectItem = (await call('GET', '/api/maps/proj-b?parent=')).body.items[0];
  const crossProject = await call('GET', `/api/maps/proj-a?item=${otherProjectItem.id}`);
  assert.equal(crossProject.status, 404, 'an item of another project is not found here');
});

test('thread-watches: open=1 answers only live ones, ended=1 pages backwards', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seedProjects(ctx.store);
  for (const name of ['w1', 'w2', 'w3', 'w4', 'w5']) mkThread(ctx.store, name, { project: 'proj-a' });
  const { createThreadWatchStore } = require('../src/lib/thread-watch-store');
  const watches = createThreadWatchStore({ store: ctx.store });
  const make = (thread, owner = 'backend') => {
    ctx.store.db.prepare(`INSERT INTO thread_watches (thread, owner, waiting_for, fire_at, state, created_at)
      VALUES (?, ?, 'x', '2026-12-05T00:00:00.000Z', 'active', '2026-12-01T00:00:00.000Z')`).run(thread, owner);
  };
  make('w1'); make('w2'); make('w3'); make('w4'); make('w5');
  // end three of them with distinct ended_at
  const end = (thread, at, why = 'unwatched') => {
    ctx.store.db.prepare(`UPDATE thread_watches SET state = 'stopped', ended_at = ?, ended_why = ? WHERE thread = ?`).run(at, why, thread);
  };
  end('w3', '2026-12-01T01:00:00.000Z');
  end('w4', '2026-12-01T02:00:00.000Z');
  end('w5', '2026-12-01T03:00:00.000Z');

  const legacy = await call('GET', '/api/thread-watches');
  assert.equal(legacy.status, 400);
  assert.equal(legacy.body.code, 'watches_needs_view');

  const open = await call('GET', '/api/thread-watches?open=1');
  assert.equal(open.status, 200);
  assert.ok(Array.isArray(open.body), 'open=1 answers the bare array');
  assert.deepEqual(new Set(open.body.map((w) => w.thread)), new Set(['w1', 'w2']));

  const ended1 = await call('GET', '/api/thread-watches?ended=1&limit=2');
  assert.equal(ended1.status, 200);
  assert.equal(ended1.body.watches.length, 2);
  assert.equal(ended1.body.watches[0].thread, 'w5', 'newest ended first');
  assert.ok(ended1.body.nextCursor);
  const ended2 = await call('GET', `/api/thread-watches?ended=1&cursor=${encodeURIComponent(ended1.body.nextCursor)}`);
  assert.equal(ended2.body.watches.length, 1);
  assert.equal(ended2.body.watches[0].thread, 'w3');
  assert.equal(ended2.body.nextCursor, null);
  assert.deepEqual(new Set([...open.body, ...ended1.body.watches, ...ended2.body.watches].map(watch => watch.thread)), new Set(['w1', 'w2', 'w3', 'w4', 'w5']));

  for (const [label, url, status] of [
    ['open and ended together', '/api/thread-watches?open=1&ended=1', 400],
    ['ended without paging', '/api/thread-watches?ended=1', 400],
    ['limit without ended', '/api/thread-watches?limit=3', 400],
    ['open with limit', '/api/thread-watches?open=1&limit=3', 400],
    ['bad open', '/api/thread-watches?open=2', 400],
  ]) {
    assert.equal((await call('GET', url)).status, status, label);
  }
  const badCursor = await call('GET', '/api/thread-watches?ended=1&cursor=zzz');
  assert.equal(badCursor.status, 400);
  assert.deepEqual(badCursor.body, { code: 'invalid_cursor' });
});
