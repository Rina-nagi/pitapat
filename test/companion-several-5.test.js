'use strict';

const { test, assert, rig } = require('./fixtures/companion-several-rig.cjs');

test('several 13: a non-boolean companion PATCH is rejected with an understandable 400', async t => {
  const h = await rig(t);
  const result = await h.call('PATCH', '/api/workspaces/C', { companion: 'yes' });
  assert.equal(result.status, 400);
  assert.equal(result.body.error, '「companion」要是 true 或 false。');
  assert.equal((await h.listed()).C.companion, false);
});

test('several 14: new main defaults are mixed in A and work in C without changing existing explicit modes', async t => {
  const h = await rig(t);
  assert.equal((await h.call('POST', '/api/agents/c1/archive', {})).status, 200);
  const body = { runner: 'pi', pi: { provider: 'fixture', model: 'fixture' } };
  const a = await h.call('POST', '/api/workspaces/A/windows', { ...body, displayName: 'A-new' });
  const c = await h.call('POST', '/api/workspaces/C/windows', { ...body, displayName: 'C-new' });
  assert.equal(a.status, 201);
  assert.equal(c.status, 201);
  const roster = h.stored().agents;
  assert.equal(roster.find(row => row.id === a.body.id).compactKind, 'work-companion');
  assert.equal(roster.find(row => row.id === c.body.id).compactKind, 'work');
  assert.equal(roster.find(row => row.id === 'a1').compactKind, 'companion');
});

test('several 15: the main-agent side opening defaults to work instead of copying its companion parent', async t => {
  const h = await rig(t);
  assert.equal(h.manager.get('a1').compactKind, 'companion');
  assert.equal((await h.call('PUT', '/api/main-agent', { workspace: 'A' })).status, 200);
  const opened = await h.call('POST', '/api/main-agent/side-windows', { workspace: 'A', thread: 'Assigned-side' },
    { token: h.ctx.scopedTokens.create('a1'), agent: 'a1' });
  assert.equal(opened.status, 201);
  const row = h.stored().agents.find(window => window.id === opened.body.id);
  assert.equal(row.side.parent, 'a1');
  assert.equal(row.compactKind, 'work');
  assert.equal(h.stored().agents.find(window => window.id === 'a1').compactKind, 'companion');
});
