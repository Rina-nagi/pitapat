'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { fakeHome, boot, LOCAL_TOKEN } = require('./home-data-fixture.cjs');
const { mapValue } = require('../src/lib/home-data-shape');

function dataset(kind) {
  return Array.from({ length: 72 }, (_, index) => {
    const row = { name: `line-${index}`, owner: index % 3 === 0 ? 'other' : 'fixture-mouse',
      space: index % 2 ? 'private' : 'public', status: index % 5 ? (index % 2 ? 'doing' : 'building') : 'done',
      kind: index % 2 ? '' : 'main', project: 'app', archived_at: null };
    return kind === 'mousecrew' ? row : { ...row, thread: row.name,
      space: mapValue('space', row.space, 'home'), status: mapValue('status', row.status, 'home'), kind: mapValue('kind', row.kind, 'home') };
  });
}

function threadAnswer(url, rows) {
  const query = url.searchParams;
  let selected = rows.filter(row => !row.archived_at);
  if (query.get('space') !== 'all') selected = selected.filter(row => row.space === (query.get('space') || (row.thread ? '公共' : 'public')));
  for (const key of ['owner', 'status', 'kind']) {
    const values = query.getAll(key).flatMap(value => value.split(','));
    if (values.length) selected = selected.filter(row => values.includes(row[key]));
  }
  if (query.has('counts')) return { counts: [{ project: 'app', lines: selected.length }] };
  if (query.has('thread')) return { threads: selected.filter(row => query.getAll('thread').includes(row.name || row.thread)) };
  if (!query.has('limit') && !query.has('cursor')) return rows[0].thread ? { threads: selected, generated_at: 'now' } : selected;
  const offset = Number(query.get('cursor') || 0);
  const limit = Number(query.get('limit') || 50);
  return { threads: selected.slice(offset, offset + limit),
    nextCursor: offset + limit < selected.length ? String(offset + limit) : null, generated_at: 'now' };
}

for (const kind of ['external', 'mousecrew']) {
  test(`${kind}: page and name forwarding filter at home for human, scoped and device credentials`, async t => {
    const home = await fakeHome(t);
    home.kind = kind;
    const rows = dataset(kind);
    home.read = url => url.pathname === '/api/threads' ? threadAnswer(url, rows) : undefined;
    const { call, ctx } = await boot(t, { home });
    const scoped = ctx.scopedTokens.create('one');
    const issued = await call('POST', '/api/device-keys', { name: 'demand fixture', issueId: randomUUID() });
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    const device = issued.body.key;
    for (const [token, space] of [[LOCAL_TOKEN, 'all'], [scoped, 'public'], [scoped, 'private'], [device, 'all']]) {
      const wanted = new URLSearchParams({ owner: 'one', space });
      const legacy = await call('GET', `/api/threads?${wanted}`, undefined, 'one', token);
      assert.equal(legacy.status, 400);
      assert.equal(legacy.body.code, 'list_needs_page');
      const selectedSpace = token === device ? 'public' : space;
      const expected = rows.filter(row => row.owner === 'fixture-mouse'
        && (selectedSpace === 'all' || mapValue('space', row.space, 'local') === selectedSpace));
      const names = [];
      let cursor;
      do {
        const query = new URLSearchParams(wanted);
        query.set('limit', '2');
        if (cursor) query.set('cursor', cursor);
        const page = await call('GET', `/api/threads?${query}`, undefined, 'one', token);
        assert.equal(page.status, 200, JSON.stringify(page.body));
        assert.equal(Object.hasOwn(page.body, 'generated_at'), false);
        assert.ok(page.body.threads.length || !page.body.nextCursor);
        names.push(...page.body.threads.map(row => row.name));
        cursor = page.body.nextCursor;
        const forwarded = new URL(home.requests.at(-1).path, home.url);
        assert.ok(forwarded.searchParams.getAll('owner').includes('fixture-mouse'));
        if (token === device) assert.equal(forwarded.searchParams.get('space'), kind === 'mousecrew' ? 'public' : '公共');
      } while (cursor);
      assert.deepEqual(names.sort(), expected.map(row => row.name).sort());
      const query = new URLSearchParams(wanted);
      for (const name of ['line-1', 'line-2', 'line-3', 'line-4']) query.append('thread', name);
      const named = await call('GET', `/api/threads?${query}`, undefined, 'one', token);
      assert.equal(named.status, 200);
      assert.deepEqual(named.body.threads.map(row => row.name).sort(),
        expected.filter(row => ['line-1', 'line-2', 'line-3', 'line-4'].includes(row.name)).map(row => row.name).sort());
    }
    for (const token of [scoped, device]) {
      for (const suffix of ['limit=2', 'thread=line-1', 'counts=project']) {
        const before = home.requests.length;
        const result = await call('GET', `/api/threads?space=private&${suffix}`, undefined, 'one', token);
        assert.equal(result.status, 200);
        if (token === device || suffix === 'counts=project') {
          assert.deepEqual(result.body, suffix === 'counts=project' ? { counts: [] }
            : suffix.startsWith('thread') ? { threads: [] } : { threads: [], nextCursor: null });
          assert.equal(home.requests.length, before);
        } else assert.ok(result.body.threads.every(row => row.owner === 'fixture-mouse'));
      }
      for (const space of ['all', 'public']) {
        const result = await call('GET', `/api/threads?counts=project&space=${space}`, undefined, 'one', token);
        assert.equal(result.status, 200);
        assert.ok(result.body.counts[0].lines > 0, 'known public rows establish the nonempty control');
        const sent = new URL(home.requests.at(-1).path, home.url).searchParams;
        assert.equal(sent.get('space'), kind === 'mousecrew' ? 'public' : '公共');
        assert.equal(sent.has('owner'), false);
      }
    }
    const denied = await call('GET', '/api/threads?space=private&limit=2&owner=other', undefined, 'one', scoped);
    assert.deepEqual(denied.body, { threads: [], nextCursor: null });
    const human = await call('GET', '/api/threads?counts=project&space=private');
    assert.ok(human.body.counts[0].lines > 0, 'human private counts remain available');
    for (const spaces of [['私有'], ['private', 'public']]) {
      for (const suffix of ['limit=2', 'thread=line-1', 'counts=project']) {
        const query = new URLSearchParams(suffix);
        for (const space of spaces) query.append('space', space);
        const before = home.requests.length;
        const result = await call('GET', `/api/threads?${query}`, undefined, 'one', device);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, suffix === 'counts=project' ? { counts: [] }
          : suffix.startsWith('thread') ? { threads: [] } : { threads: [], nextCursor: null });
        assert.equal(home.requests.length, before, 'device private spellings never reach home');
      }
    }
  });

  test(`${kind}: every forwarded query parameter crosses the real member whitelist`, async t => {
    const home = await fakeHome(t);
    home.kind = kind;
    home.read = url => {
      if (url.pathname === '/api/threads') {
        if (url.searchParams.has('counts')) return { counts: [] };
        if (['limit', 'cursor', 'thread'].some(key => url.searchParams.has(key))) return { threads: [], nextCursor: null };
        return kind === 'mousecrew' ? [] : { threads: [] };
      }
      if (url.pathname.startsWith('/api/threads/')) return url.searchParams.has('part')
        ? { name: 'line', thread: 'line', plan: [], progress: { done: 0, total: 0 } }
        : { name: 'line', thread: 'line', owner: 'fixture-mouse', space: 'public', status: 'building', log: [] };
      return { asks: [], items: [] };
    };
    const { call, ctx } = await boot(t, { home });
    const scoped = ctx.scopedTokens.create('one');
    for (const [key, value] of Object.entries({ archived: 'all', space: 'public', owner: 'one', project: 'app', kind: 'main', parent: 'root', limit: '2', cursor: 'cursor', status: 'discussing,building', mapped: '1', unassigned: '1', thread: 'line', counts: 'project' })) {
      const query = new URLSearchParams({ [key]: value });
      if (!['limit', 'cursor', 'thread', 'counts'].includes(key)) query.set('limit', '2');
      const result = await call('GET', `/api/threads?${query}`);
      assert.equal(result.status, 200, `${key}: ${JSON.stringify(result.body)}`);
      const target = key === 'archived' && kind === 'external' ? 'include_archived' : key;
      if (key !== 'owner') assert.ok(new URL(home.requests.at(-1).path, home.url).searchParams.has(target), key);
    }
    for (const query of ['part=plan', 'paged=1', 'discussion=1', 'paged=1&log_cursor=old', 'discussion=1&paged=1&discussion_cursor=old']) {
      assert.equal((await call('GET', `/api/threads/line?${query}`, undefined, 'one', scoped)).status, 200, query);
      const sent = new URL(home.requests.at(-1).path, home.url);
      for (const key of new URLSearchParams(query).keys()) assert.ok(sent.searchParams.has(key), key);
      if (query === 'part=plan') assert.equal(sent.searchParams.has('paged'), false);
    }
    for (const [key, value] of Object.entries({ state: 'open', project: 'app', thread: 'line', space: 'public', include_archived: '1', id: 'ask-1', limit: '2', cursor: 'old' })) {
      assert.equal((await call('GET', `/api/asks?${new URLSearchParams({ [key]: value })}`)).status, 200, key);
      assert.ok(new URL(home.requests.at(-1).path, home.url).searchParams.has(key), key);
    }
    for (const query of ['root=1', 'parent=', 'parent=7', 'item=7']) {
      assert.equal((await call('GET', `/api/maps/app?${query}`)).status, 200, query);
      const sent = new URL(home.requests.at(-1).path, home.url);
      assert.equal(sent.pathname, kind === 'mousecrew' ? '/api/maps/app' : '/api/map-items');
      for (const key of new URLSearchParams(query).keys()) assert.ok(sent.searchParams.has(key), key);
    }
  });
}

test('server detail reads use paged logs, preserve cursors and ids, and authorize plan before projection', async t => {
  const home = await fakeHome(t);
  home.read = url => {
    if (!url.pathname.startsWith('/api/threads/')) return undefined;
    if (url.searchParams.has('part')) {
      assert.deepEqual([...url.searchParams.keys()], ['part']);
      return { thread: 'line', plan: [{ idx: 1, text: 'one' }], progress: { done: 0, total: 1 } };
    }
    assert.equal(url.searchParams.get('paged'), '1');
    return { thread: 'line', owner: 'fixture-mouse', space: '公共', status: '施工中',
      log: url.searchParams.has('log_cursor') ? [{ id: 1, what: 'old' }] : [{ id: 2, what: 'new' }],
      log_cursor: url.searchParams.has('log_cursor') ? null : 'old', log_count: 2, discussion_cursor: 'discussion' };
  };
  const { call } = await boot(t, { home });
  const first = await call('GET', '/api/threads/line');
  const second = await call('GET', `/api/threads/line?log_cursor=${first.body.log_cursor}`);
  assert.deepEqual([...second.body.log, ...first.body.log].map(row => row.id), [1, 2]);
  assert.equal(first.body.log_count, 2);
  assert.equal(first.body.discussion_cursor, 'discussion');
  const plan = await call('GET', '/api/threads/line?part=plan');
  assert.deepEqual(plan.body, { name: 'line', plan: [{ idx: 1, text: 'one' }], progress: { done: 0, total: 1 } });
});
