const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { createSideWindowsRouter } = require('../src/routes/side-windows');
const { createWorkspaceFallbackRouter } = require('../src/routes/workspace-fallback');
const { fixture, linkedFixture, workspaceRoutes } = require('./linked-device-access-fixture.cjs');

test('linked UI rules agree with the real phone, member-view and linked-main HTTP gates', async t => {
  const { default: access } = await import('../desktop/renderer/src/linkedDeviceAccess.mjs');
  const { home, member, record, phone } = await linkedFixture(t);
  assert.notEqual(access.web, access.link);
  assert.deepEqual(Object.keys(access.web).filter(key => access.web[key] !== access.link[key]), ['documents', 'fallback']);
  for (const [role, backend, key, rules] of [
    ['phone', home, phone.token, access.web], ['member-view', home, record.viewKey, access.link],
    ['linked-main', member, record.memberViewKey, access.link],
  ]) {
    assert.equal(typeof key, 'string', role);
    assert.equal((await backend.call('GET', role === 'phone' ? '/api/v1/agents/status' : '/api/agents/status', undefined, key)).status, 200, role);
    for (const [entry, rule] of Object.entries(rules)) for (const [method, pattern] of rule.http) {
      const route = pattern.replace(':agent', 'missing-window').replace(':workspace', 'missing-workspace');
      const target = role === 'phone' && rule.allowed ? route.replace('/api/', '/api/v1/') : route;
      const result = await backend.call(method, target, method === 'GET' ? undefined : { model: 'sonnet', limit: 0 }, key);
      const label = `${role} ${entry} ${method} ${route}`;
      if (!rule.allowed) assert.equal(result.status, 403, label);
      else {
        assert.notEqual(result.status, 403, label);
        assert.notEqual(result.status, 401, label);
        assert.ok(result.status < 500, `${label}: ${result.status}`);
      }
    }
  }
});

test('phone workspace settings match server writes and read back documents, history and fallback without a main agent', async t => {
  const home = await fixture(t);
  const phone = home.ctx.phoneKeys.pair(home.ctx.phoneKeys.createCode().code, 'Workspace phone').token;
  const doc = '/api/v1/workspaces/desk/docs/system';
  fs.writeFileSync(path.join(home.dir, 'SYSTEM.md'), 'before phone save');
  assert.equal((await home.call('PUT', doc, { content: 'after phone save' }, phone)).status, 200);
  assert.equal(fs.readFileSync(path.join(home.dir, 'SYSTEM.md'), 'utf8'), 'after phone save');
  assert.equal((await home.call('GET', doc, undefined, phone)).value.content, 'after phone save');
  const history = path.join(home.dir, '.mousecrew', 'doc-history');
  assert.ok(fs.readdirSync(history).some(file => fs.readFileSync(path.join(history, file), 'utf8') === 'before phone save'));
  assert.equal((await home.call('DELETE', doc, undefined, phone)).status, 200);
  assert.equal((await home.call('GET', doc, undefined, phone)).status, 404);
  assert.equal((await home.call('GET', '/api/v1/workspaces/desk/docs', undefined, phone)).value.docs.system.state, 'missing');
  assert.ok(fs.readdirSync(history).some(file => fs.readFileSync(path.join(history, file), 'utf8') === 'after phone save'));
  for (const state of ['configured', 'missing', 'invalid']) {
    if (state !== 'configured') fs.writeFileSync(path.join(home.dir, 'main-agent.json'), state === 'missing' ? '{"workspace":null}' : '{bad');
    assert.equal((await home.call('GET', '/api/main-agent')).value.problem, state === 'configured' ? null : state);
    for (const [method, route, body, , status, forbidden] of workspaceRoutes) {
      if (forbidden) continue;
      const server = await home.call(method, route, body);
      const result = await home.call(method, route.replace('/api/', '/api/v1/'), body, phone);
      assert.equal(server.status, status, `${state} ${method} ${route}`);
      assert.equal(result.status, server.status, `${state} ${method} ${route}`);
      if (method === 'GET') assert.deepEqual(result.value, server.value, `${state} ${route}`);
    }
  }
  const fallback = '/api/v1/main-agent/workspaces/desk/fallback';
  const brain = { runner: 'claude', provider: 'claude', model: 'sonnet' };
  assert.equal((await home.call('PUT', fallback, { brain, at: 80, allow_metered: true }, phone)).status, 200);
  assert.deepEqual((await home.call('GET', fallback, undefined, phone)).value.fallback, { brain, at: 80 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home.dir, 'agents.json'), 'utf8')).workspaces[0].fallback, { brain, at: 80 });
});

test('phone workspace settings retain the already-open settings routes', async t => {
  const home = await fixture(t);
  const phone = home.ctx.phoneKeys.pair(home.ctx.phoneKeys.createCode().code, 'Settings phone').token;
  for (const [method, route, body] of [
    ['GET', '/api/main-agent'], ['PUT', '/api/main-agent', { workspace: 'desk' }],
    ['GET', '/api/workspace-archives'], ['POST', '/api/workspace-archives/missing/restore', {}],
    ['PATCH', '/api/workspaces/desk', { displayName: 'Desk renamed' }],
    ['PUT', '/api/workspaces/desk/side-limit', { limit: 2 }],
    ['POST', '/api/workspaces/desk/archive', {}], ['GET', '/api/side-windows'],
    ['GET', '/api/workspaces/desk/docs'], ['GET', '/api/workspaces/desk/docs/system'],
    ['GET', '/api/workspaces/desk/docs-sync'], ['PUT', '/api/agents/missing/avatar', {}],
  ]) {
    await t.test(`${method} ${route}`, async () => {
      const result = await home.call(method, route.replace('/api/', '/api/v1/'), body, phone);
      assert.notEqual(result.status, 401);
      assert.notEqual(result.status, 403);
      assert.ok(result.status < 500, JSON.stringify(result.value));
    });
  }
});

test('route-only workspace settings reject absent and unknown auth instead of treating it as a phone', async t => {
  const manager = { get: () => null };
  const mainAgent = { resolve: () => ({ workspace: 'desk', problem: null }) };
  let calls = 0;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const kind = req.get('X-Fixture-Auth');
    if (kind) req.mousecrewAuth = { kind };
    next();
  });
  app.use(createSideWindowsRouter({ manager, mainAgent, workspaceBrain: {
    async list() { calls++; return { ok: true, status: 200, providers: [] }; },
  } }));
  app.use(createWorkspaceFallbackRouter({ manager, mainAgent,
    identity: { workTargetOf: () => ({ workspaceId: 'desk' }) },
    fallback: { read() { calls++; return null; }, write() { calls++; return { status: 200 }; } },
    swaps: { read: () => ({ swaps: [] }) },
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  for (const kind of ['server', 'phone', undefined, 'unrecognized']) {
    for (const [method, route, body] of [
      ['GET', '/api/main-agent/brains'], ['GET', '/api/main-agent/workspaces/desk/fallback'],
      ['PUT', '/api/main-agent/workspaces/desk/fallback', { clear: true }],
    ]) {
      const before = calls;
      const result = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method,
        headers: { 'Content-Type': 'application/json', ...(kind ? { 'X-Fixture-Auth': kind } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(result.status, ['server', 'phone'].includes(kind) ? 200 : 403, `${kind} ${method} ${route}`);
      assert.equal(calls - before, ['server', 'phone'].includes(kind) ? 1 : 0);
    }
  }
});
