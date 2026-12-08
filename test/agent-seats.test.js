const { BRIDGED_PUSH, assert, boot, normalizeAgent, test } = require('./routes-helpers.cjs');
const { encodeCursor } = require('../src/lib/list-page');

test('the plain seats read answers every window that is not a collected side, each equal to asking it alone', async (t) => {
  const rows = [
    { id: 'local-exec', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp/mousecrew-seats-local' },
    { id: 'terminal-one', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'collected-side', transport: 'terminal', terminal: { adapter: 'none' },
      side: { parent: 'local-exec', parentThread: '主线', branch: '分支', collected: true } },
  ];
  const workspaces = [{ id: 'w1', workDir: '/tmp/mousecrew-seats' }];
  for (const row of rows) row.workspace = 'w1';
  const { ctx, call } = await boot(t, rows.map(row => normalizeAgent(row, workspaces)), {}, { agents: rows, workspaces });
  assert.equal((await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH })).status, 200);

  const all = await call('GET', '/api/agents/seats');
  assert.equal(all.status, 200);
  assert.deepEqual(Object.keys(all.body).sort(), ['local-exec', 'mouseb', 'mouseb-s1234abc', 'terminal-one']);
  assert.deepEqual(Object.keys(all.body).sort(), Object.keys((await call('GET', '/api/agents/status')).body).sort());
  for (const id of Object.keys(all.body)) {
    const one = await call('GET', `/api/agents/${id}/seat`);
    assert.equal(one.status, 200);
    assert.deepEqual(all.body[id], one.body);
  }
  assert.equal(all.body['mouseb-s1234abc'].homeIdentity.id, 'mouseb');
  assert.equal(all.body['mouseb-s1234abc'].displayName, 'B鼠 · 实验线');
  assert.ok(all.body['local-exec'].capabilities);
  assert.equal(all.body['terminal-one'].capabilities, undefined);

  assert.equal((await call('GET', '/api/agents/seats', undefined, { token: null })).status, 401);
  assert.equal((await call('GET', '/api/agents/seats', undefined, { token: ctx.scopedTokens.create('local-exec') })).status, 403);
});

test('a seat reports the model window Claude keeps, pi reads from its table, and null elsewhere', async (t) => {
  const rows = [
    { id: 'local-claude', transport: 'local', runner: 'claude', contextLimit: 123_456, workDir: '/tmp/mousecrew-seats-claude' },
    { id: 'local-pi', transport: 'local', runner: 'pi', pi: { provider: 'fake', model: 'known' }, workDir: '/tmp/mousecrew-seats-pi' },
    { id: 'unknown-pi', transport: 'local', runner: 'pi', pi: { provider: 'fake', model: 'unknown' }, workDir: '/tmp/mousecrew-seats-unknown' },
    { id: 'exec-one', transport: 'local', runner: 'exec', exec: { command: '/bin/true' } },
  ];
  const workspaces = [{ id: 'w1', workDir: '/tmp/mousecrew-seats' }];
  for (const row of rows) row.workspace = 'w1';
  const lookups = [];
  const pi = {
    async modelContextWindow(provider, model) {
      lookups.push([provider, model]);
      return provider === 'fake' && model === 'known' ? 98_765 : null;
    },
  };
  const { call } = await boot(t, rows.map(row => normalizeAgent(row, workspaces)), {}, { agents: rows, workspaces }, { pi });

  const all = await call('GET', '/api/agents/seats');
  assert.deepEqual(lookups, [['fake', 'known'], ['fake', 'unknown']]);
  assert.equal(all.body['local-claude'].contextWindow, 123_456);
  assert.equal(all.body['local-pi'].contextWindow, 98_765);
  assert.equal(all.body['unknown-pi'].contextWindow, null);
  assert.equal(all.body['exec-one'].contextWindow, null);
  assert.equal((await call('GET', '/api/agents/local-pi/seat')).body.contextWindow, 98_765);
});

function pagedRig(t) {
  const workspaces = [{ id: 'w1', workDir: '/tmp/mousecrew-seats' }];
  const rows = Array.from({ length: 7 }, (_, at) => ({
    id: `pi-${at}`, transport: 'local', runner: 'pi', pi: { provider: 'fake', model: `m${at}` },
    workspace: 'w1', workDir: `/tmp/mousecrew-seats-${at}`,
    ...(at ? { side: { parent: 'pi-0', parentThread: '主线', branch: `分支-${at}`, collected: at % 2 === 0 } } : {}),
  })).reverse();
  const lookups = [];
  const pi = { async modelContextWindow(_provider, model) { lookups.push(model); return null; } };
  return boot(t, rows.map(row => normalizeAgent(row, workspaces)), {}, { agents: rows, workspaces }, { pi })
    .then(h => ({ ...h, rows, lookups }));
}

test('seats by page walk every window once in id order, collected sides included; a page builds only its own seats', async (t) => {
  const { ctx, call, lookups } = await pagedRig(t);
  assert.deepEqual(Object.keys((await call('GET', '/api/agents/seats')).body).sort(), ['pi-0', 'pi-1', 'pi-3', 'pi-5']);
  const seen = [];
  let cursor = null;
  for (let round = 0; round < 10; round += 1) {
    lookups.length = 0;
    const page = await call('GET', `/api/agents/seats?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(page.status, 200);
    assert.deepEqual(Object.keys(page.body).sort(), ['nextCursor', 'seats']);
    assert.ok(page.body.seats.length <= 2 && lookups.length === page.body.seats.length, 'seats are built for this page only');
    seen.push(...page.body.seats.map(seat => seat.id));
    if (round === 0) {
      ctx.manager.registry.delete('pi-0');
      const later = ctx.manager.registry.get('pi-4');
      ctx.manager.registry.set('pi-4', { ...later, side: { ...later.side, collected: false } });
    }
    cursor = page.body.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(seen, ['pi-0', 'pi-1', 'pi-2', 'pi-3', 'pi-4', 'pi-5', 'pi-6'],
    'deleting a window already read and resuming a later one between pages neither skips nor repeats');
});

test('a seats cursor that does not decode or is not ours answers 400 invalid_cursor', async (t) => {
  const { call } = await pagedRig(t);
  for (const cursor of ['@@', 'e30', encodeCursor({ v: 2, after: 'pi-1' }), encodeCursor({ v: 1, after: 3 })]) {
    const read = await call('GET', `/api/agents/seats?cursor=${encodeURIComponent(cursor)}`);
    assert.deepEqual(read, { status: 400, body: { code: 'invalid_cursor' } }, cursor);
  }
});
