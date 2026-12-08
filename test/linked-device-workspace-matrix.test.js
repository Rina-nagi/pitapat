'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { linkedFixture, workspaceRoutes } = require('./linked-device-access-fixture.cjs');

test('workspace route matrix separates phone, linked viewers, main and other scoped windows and device keys', async t => {
  const { home, member, record, phone, device } = await linkedFixture(t);
  const targets = new Map([home, member].map(backend => [backend, t.mock.method(backend.ctx.identity, 'workTargetOf')]));
  const roles = [
    ['server', home, home.token], ['phone', home, phone.token],
    ['member-view', home, record.viewKey], ['linked-main', member, record.memberViewKey],
    ['device', home, device.token],
  ];
  for (const agent of ['main', 'outsider']) {
    const processKey = home.ctx.scopedTokens.create(agent);
    roles.push([`${agent} process`, home, processKey, agent],
      [`${agent} delegation`, home, home.ctx.scopedTokens.delegate(processKey), agent]);
  }
  for (const [role, backend, key, agent] of roles) {
    for (const [method, route, body, scopedAllowed, success, phoneForbidden] of workspaceRoutes) {
      for (const [shape, requestPath] of [['canonical', route], ['uppercase', route.replace('/api/', '/API/')],
        ['slash', `${route}/`]]) {
        await t.test(`${role} ${method} ${requestPath}`, async () => {
          const allowed = role === 'server' || (role === 'phone' && !phoneForbidden)
            || (agent === 'main' && scopedAllowed && shape === 'canonical');
          const target = targets.get(backend), before = target.mock.callCount();
          const targetPath = role === 'phone' && allowed ? requestPath.replace(/^\/api/i, '/api/v1') : requestPath;
          const result = await backend.call(method, targetPath, body, key,
            agent ? { 'X-Mousecrew-Agent': agent } : {});
          assert.equal(result.status, allowed ? success : 403, JSON.stringify(result.value));
          if (method === 'HEAD' && route.endsWith('/fallback')) {
            assert.equal(target.mock.callCount() - before, allowed ? 1 : 0, 'HEAD fallback must follow the authenticated gate');
          }
        });
      }
    }
  }
  const missingIdentity = await home.call('GET', '/api/main-agent/brains', undefined, home.ctx.scopedTokens.create('main'));
  assert.equal(missingIdentity.status, 403);
});
