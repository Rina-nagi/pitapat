const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ScopedTokenRegistry, createRequireToken, readTokenFile, parseBearer, tokenMatches,
} = require('../src/lib/require-token');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const { createApiV1 } = require('../src/lib/api-v1');
const apiV1 = createApiV1();

function phoneReq(method, route, token) {
  const req = scopedReq(method, route.replace(/^\/api/i, '/api/v1'), token);
  let passed = false;
  apiV1(req, fakeRes(), () => { passed = true; });
  assert.equal(passed, true, `${method} ${route} must be in api v1`);
  return req;
}

// This is the front door. Everything here exists because the failure mode is silent:
// a guard that stops guarding does not throw, it just starts saying yes.

function fakeRes() {
  return {
    statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}
const reqWith = (auth) => ({ headers: auth ? { authorization: auth } : {} });

function scopedReq(method, requestPath, token, { body = {}, agent = 'window-a' } = {}) {
  return {
    method, path: requestPath, originalUrl: requestPath, url: requestPath, body,
    headers: {
      authorization: `Bearer ${token}`,
      ...(agent === null ? {} : { 'x-mousecrew-agent': agent }),
    },
  };
}

test('a correct token is accepted', () => {
  const guard = createRequireToken({ loadToken: () => 'secret-value' });
  const res = fakeRes();
  assert.equal(guard(reqWith('Bearer secret-value'), res, 'test'), true);
  assert.equal(res.statusCode, null, 'nothing was written on the happy path');
});

test('a wrong token is refused with 401', () => {
  const guard = createRequireToken({ loadToken: () => 'secret-value' });
  const res = fakeRes();
  assert.equal(guard(reqWith('Bearer wrong-value'), res, 'test'), false);
  assert.equal(res.statusCode, 401);
});

test('a missing header is refused', () => {
  const guard = createRequireToken({ loadToken: () => 'secret-value' });
  const res = fakeRes();
  assert.equal(guard(reqWith(null), res, 'test'), false);
  assert.equal(res.statusCode, 401);
});

test('an unreadable token file refuses everything — fail CLOSED', () => {
  // The one that matters most, and the one no other test in this package was covering:
  // if this branch ever returns true instead of false, every endpoint opens and the whole
  // suite still passes. Misconfiguration must not open the door.
  const guard = createRequireToken({ loadToken: () => { throw new Error('ENOENT'); } });
  const res = fakeRes();
  assert.equal(guard(reqWith('Bearer anything'), res, 'test'), false);
  assert.equal(res.statusCode, 401);
});

test('an empty configured token refuses everything rather than matching empty input', () => {
  const guard = createRequireToken({ loadToken: () => '' });
  for (const header of ['Bearer ', 'Bearer x', null]) {
    const res = fakeRes();
    assert.equal(guard(reqWith(header), res, 'test'), false);
    assert.equal(res.statusCode, 401);
  }
});

test('the 401 body never echoes the token back', () => {
  const guard = createRequireToken({ loadToken: () => 'secret-value' });
  const res = fakeRes();
  guard(reqWith('Bearer secret-value-but-longer'), res, 'test');
  assert.deepEqual(res.body, { error: 'unauthorized' });
});

test('comparison is length-safe and does not throw on mismatched lengths', () => {
  assert.equal(tokenMatches('short', 'much-longer-token'), false);
  assert.equal(tokenMatches('', 'x'), false);
  assert.equal(tokenMatches(null, 'x'), false);
  assert.equal(tokenMatches('x', null), false);
  assert.equal(tokenMatches('same', 'same'), true);
});

test('the Bearer scheme is parsed, and nothing else is accepted as one', () => {
  assert.equal(parseBearer('Bearer abc'), 'abc');
  assert.equal(parseBearer('bearer abc'), 'abc');
  assert.equal(parseBearer('Basic abc'), null);
  assert.equal(parseBearer(''), null);
  assert.equal(parseBearer(undefined), null);
});

test('a token file with permissions wider than owner-only is rejected', { skip: process.platform === 'win32' ? 'readTokenFile:21用Windows ACL，0644位模拟只适用于POSIX；Windows反例另测' : false }, () => {
  // Already-shared secret. Accepting it would just file the problem away.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-tok-'));
  const file = path.join(dir, 'auth.json');
  fs.writeFileSync(file, JSON.stringify({ token: 'abc' }));
  fs.chmodSync(file, 0o644);
  assert.throws(() => readTokenFile(file), /group\/world accessible/);
  const response = fakeRes();
  assert.equal(createRequireToken({ tokenFile: file })(reqWith('Bearer abc'), response), false);
  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.body, { error: 'unauthorized' });

  fs.chmodSync(file, 0o600);
  assert.equal(readTokenFile(file), 'abc');
});

test('a token file with no token field is an error, not an empty token', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-tok-'));
  const file = path.join(dir, 'auth.json');
  fs.writeFileSync(file, JSON.stringify({ nope: 'abc' }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  assert.throws(() => readTokenFile(file), /no "token" field/);
});

test('a scoped token permits only the contracted method and path matrix', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const token = scopedTokens.create('window-a');
  const authLogs = [];
  const guard = createRequireToken({
    loadToken: () => 'server-token', scopedTokens,
    logbook: { append(entry) { authLogs.push(entry); } },
  });
  const allowed = [
    ...['/mcp/todo', '/mcp/reply-attachment', '/mcp/image', '/mcp/browser', '/mcp/crew', '/mcp/memory']
      .flatMap(path => ['POST', 'GET', 'DELETE'].map(method => [method, path])),
    ['GET', '/api/windows/self'], ['POST', '/api/windows/self/dm-sent'],
    ['GET', '/api/worktree-sweep'], ['POST', '/api/main-agent/worktree-sweep'],
    ['GET', '/api/main-agent/brains'],
    ['PUT', '/api/main-agent/workspaces/frontend/brain'],
    ['POST', '/api/main-agent/side-windows'], ['POST', '/api/main-agent/main-windows'],
    ['POST', '/api/main-agent/reports/report-one/done'],
    ['POST', '/api/side-windows/main-message'],
    ['GET', '/api/orders'], ['GET', '/api/orders/order-one'], ['POST', '/api/orders'],
    ['POST', '/api/orders/restart-done'],
    ['POST', '/api/orders/order-one/transition'], ['POST', '/api/orders/order-one/delivery'],
    ['POST', '/api/orders/order-one/dispatch'],
    ['POST', '/api/orders/order-one/assign'], ['POST', '/api/orders/order-one/accept'],
    ['POST', '/api/orders/order-one/unfreeze'], ['POST', '/api/orders/order-one/pause'],
    ['POST', '/api/orders/order-one/resume'], ['POST', '/api/orders/order-one/logs'],
    ['GET', '/api/threads'], ['GET', '/api/threads/Delivery'], ['POST', '/api/threads'],
    ['GET', '/api/thread-watches'], ['POST', '/api/thread-watches'],
    ['DELETE', '/api/thread-watches/Delivery'],
    ['PATCH', '/api/threads/Delivery'], ['POST', '/api/threads/Delivery/plan'],
    ['POST', '/api/threads/Delivery/promote'], ['POST', '/api/threads/Delivery/demote'],
    ['POST', '/api/threads/Delivery/start'], ['POST', '/api/threads/Delivery/tick'],
    ['POST', '/api/threads/Delivery/close'],
    ['POST', '/api/threads/Delivery/plan/1/uncheck'], ['POST', '/api/threads/Delivery/log'],
    ['POST', '/api/threads/Delivery/finish'], ['POST', '/api/threads/Delivery/archive'],
    ['POST', '/api/threads/Delivery/asks'], ['GET', '/api/asks'],
    ['POST', '/api/asks/ask-one/close'],
    ['GET', '/api/maps/app'], ['POST', '/api/maps'],
    ['PATCH', '/api/maps/map-1'], ['DELETE', '/api/maps/map-1'],
    ['GET', '/api/projects'], ['POST', '/api/projects'],
    ['POST', '/api/projects/app/repos'],
    ['POST', '/api/meeting-requests'], ['POST', '/api/meetings/meeting-1/end'],
    ['GET', '/api/agents/status'],
  ];
  for (const [method, requestPath] of allowed) {
    const req = scopedReq(method, requestPath, token);
    assert.equal(guard(req, fakeRes(), requestPath), true, `${method} ${requestPath}`);
  }
  assert.equal(authLogs.length, 0, 'allowed scoped MCP methods do not emit auth warnings');

  const forbidden = [
    ['POST', '/api/agent/window-a/approval/request-1'],
    ['PATCH', '/api/agents/window-a/settings'],
    ['POST', '/api/group/post'],
    ['POST', '/api/agents/window-a/telegram'],
    ['GET', '/api/files/file'],
    ['GET', '/api/profile'],
    ['GET', '/api/profile/avatar'],
    ['POST', '/api/maps/app/other'],
    ['PATCH', '/api/projects/app'], ['POST', '/api/projects/app/archive'],
    ['DELETE', '/api/projects/app/repos'],
    ['GET', '/api/projects/app'],
    ['PUT', '/mcp/crew'],
    ['POST', '/api/agent/window-a/command'],
    ['GET', '/api/login/state'], ['GET', '/api/login/providers'],
    ['PUT', '/api/main-agent'], ['GET', '/api/window-open-options'],
    ['GET', '/api/user-notifications'],
    ['POST', '/api/worktree-sweep'], ['GET', '/api/main-agent/worktree-sweep'],
    ['GET', '/api/windows/self/dm-sent'], ['PUT', '/api/windows/self/dm-sent'],
    ['PATCH', '/api/windows/self/dm-sent'], ['DELETE', '/api/windows/self/dm-sent'],
    ['POST', '/api/workspaces/frontend/side-windows'],
    ...['GET', 'PUT', 'PATCH', 'DELETE'].map(method => [method, '/api/side-windows/main-message']),
    ['POST', '/api/side-windows/main-message/other'],
    ['POST', '/api/asks/ask-one/reply'],
    ['POST', '/api/meetings/meeting-1/close'],
    ['POST', '/api/meetings/meeting-1/pause'],
    ['GET', '/ws/bridge'],
  ];
  for (const [method, requestPath] of forbidden) {
    const res = fakeRes();
    assert.equal(guard(scopedReq(method, requestPath, token), res, requestPath), false);
    assert.equal(res.statusCode, 403, `${method} ${requestPath}`);
  }

  const delegated = scopedTokens.delegate(token);
  assert.equal(guard(scopedReq('GET', '/api/windows/self', delegated), fakeRes()), true,
    'the endpoint returns its own not_a_window shape for delegated callers');
  for (const requestPath of ['/mcp/todo', '/mcp/reply-attachment', '/mcp/image', '/mcp/browser', '/mcp/crew', '/mcp/memory']) {
    const processOnly = fakeRes();
    assert.equal(guard(scopedReq('GET', requestPath, delegated), processOnly), false, requestPath);
    assert.equal(processOnly.statusCode, 403, requestPath);
  }
});

test('crew delegation inherits the active process token and is removed with it', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const parent = scopedTokens.create('window-a', { active: false });
  assert.equal(scopedTokens.delegate(parent), null);

  scopedTokens.activate(parent);
  const delegated = scopedTokens.delegate(parent);
  assert.deepEqual(scopedTokens.authenticate(delegated), {
    agent: 'window-a', scope: 'crew-delegation',
  });

  scopedTokens.revoke(parent);
  assert.equal(scopedTokens.authenticate(parent), null);
  assert.equal(scopedTokens.authenticate(delegated), null);
  assert.equal(scopedTokens.tokens.size, 0);
  assert.equal(scopedTokens.delegate(parent), null);
});

test('delegated credentials retain the originating process window as read-only identity', () => {
  const parents = new Map([['side-a', 'main-a']]);
  const scopedTokens = new ScopedTokenRegistry({ parentOf: id => parents.get(id) || null });
  const side = scopedTokens.create('side-a');
  const main = scopedTokens.create('main-a');
  assert.equal(scopedTokens.originatingAgent(side), 'side-a');
  assert.equal(scopedTokens.originatingAgent(scopedTokens.delegateToParent(side)), 'side-a');
  assert.equal(scopedTokens.originatingAgent(scopedTokens.delegate(main)), 'main-a');
  assert.equal(scopedTokens.originatingAgent(
    scopedTokens.create('main-a', { scope: 'crew-delegation' }),
  ), null, 'a delegation without a process parent is not a window caller');
  scopedTokens.revoke(side);
  assert.equal(scopedTokens.originatingAgent(side), null);
});

test('scoped identity comes from the token and revoked or inactive tokens get 401', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const token = scopedTokens.create('window-a', { active: false });
  const guard = createRequireToken({ loadToken: () => 'server-token', scopedTokens });
  let res = fakeRes();
  assert.equal(guard(scopedReq('POST', '/api/orders/order-one/accept', token), res), false);
  assert.equal(res.statusCode, 401);

  scopedTokens.activate(token);
  const filled = scopedReq('POST', '/api/orders/order-one/accept', token, { body: {}, agent: null });
  assert.equal(guard(filled, fakeRes()), true);
  assert.equal(filled.body.actor, 'window-a');
  const restart = scopedReq('POST', '/api/orders/restart-done', token, { body: {}, agent: null });
  assert.equal(guard(restart, fakeRes()), true);
  assert.equal(restart.body.actor, 'window-a');
  const watch = scopedReq('POST', '/api/thread-watches', token, { body: {}, agent: null });
  assert.equal(guard(watch, fakeRes()), true);
  assert.equal(watch.body.owner, 'window-a');

  for (const req of [
    scopedReq('POST', '/mcp/crew', token, { agent: 'window-b' }),
    scopedReq('POST', '/api/orders/order-one/accept', token, { body: { actor: 'window-b' }, agent: null }),
    scopedReq('POST', '/api/orders/restart-done', token, { body: { actor: 'window-b' }, agent: null }),
    scopedReq('POST', '/api/threads/Delivery/promote', token, {
      body: { who: 'window-b' }, agent: null,
    }),
    scopedReq('POST', '/api/thread-watches', token, {
      body: { owner: 'window-b' }, agent: null,
    }),
    scopedReq('PATCH', '/api/threads/Delivery', token, {
      body: { field: 'owner', value: 'window-b' }, agent: null,
    }),
  ]) {
    res = fakeRes();
    assert.equal(guard(req, res), false);
    assert.equal(res.statusCode, 403);
  }

  const mcp = scopedReq('POST', '/mcp/crew', token);
  assert.equal(guard(mcp, fakeRes()), true);
  assert.equal(mcp.mousecrewAgent, 'window-a');

  scopedTokens.revoke(token);
  res = fakeRes();
  assert.equal(guard(scopedReq('GET', '/api/orders', token), res), false);
  assert.equal(res.statusCode, 401);
});

test('the full server token still permits routes outside the scoped list unchanged', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const guard = createRequireToken({ loadToken: () => 'server-token', scopedTokens });
  const req = scopedReq('PATCH', '/api/agents/window-a/settings', 'server-token', {
    body: { permissions: 'never' }, agent: 'someone-else',
  });
  assert.equal(guard(req, fakeRes()), true);
  assert.deepEqual(req.body, { permissions: 'never' });
  assert.equal(req.headers['x-mousecrew-agent'], 'someone-else');
});

test('decision replies remain desktop and phone routes while scoped windows cannot reply', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window-a');
  const phoneKeys = {
    authenticate(token) { return token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null; },
    trackConnection() {},
  };
  const guard = createRequireToken({ loadToken: () => 'server-token', scopedTokens, phoneKeys });
  for (const token of ['server-token', 'phone-token']) {
    const req = token === 'phone-token' ? phoneReq('POST', '/api/asks/ask-one/reply', token)
      : scopedReq('POST', '/api/asks/ask-one/reply', token);
    assert.equal(guard(req, fakeRes()), true, token);
  }
  const response = fakeRes();
  assert.equal(guard(scopedReq('POST', '/api/asks/ask-one/reply', scoped), response), false);
  assert.equal(response.statusCode, 403);
});

test('meeting close and pause stay desktop and phone controls while scoped windows retain only initiator end', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window-a');
  const phoneKeys = {
    authenticate(token) { return token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null; },
    trackConnection() {},
  };
  const guard = createRequireToken({ loadToken: () => 'server-token', scopedTokens, phoneKeys });
  for (const requestPath of ['/api/meetings/meeting-1/close', '/api/meetings/meeting-1/pause']) {
    for (const token of ['server-token', 'phone-token']) {
      const req = token === 'phone-token' ? phoneReq('POST', requestPath, token) : scopedReq('POST', requestPath, token);
      assert.equal(guard(req, fakeRes()), true, `${token} ${requestPath}`);
    }
    const response = fakeRes();
    assert.equal(guard(scopedReq('POST', requestPath, scoped), response), false, requestPath);
    assert.equal(response.statusCode, 403, requestPath);
  }
  const end = scopedReq('POST', '/api/meetings/meeting-1/end', scoped, { body: {}, agent: null });
  assert.equal(guard(end, fakeRes()), true);
  assert.equal(end.body.sender, 'window-a');
});

test('home-group settings stay desktop-only outside api v1 and closed to scoped windows', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window-a');
  const phoneKeys = {
    authenticate(token) { return token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null; },
    trackConnection() {},
  };
  const guard = createRequireToken({ loadToken: () => 'server-token', scopedTokens, phoneKeys });
  for (const method of ['GET', 'PUT']) {
    assert.equal(guard(scopedReq(method, '/api/home-group/settings', 'server-token'), fakeRes()), true);
  }
  const phoneRead = fakeRes();
  assert.equal(guard(scopedReq('GET', '/api/home-group/settings', 'phone-token'), phoneRead), false);
  assert.equal(phoneRead.statusCode, 403);
  const phoneWrite = fakeRes();
  assert.equal(guard(scopedReq('PUT', '/api/home-group/settings', 'phone-token'), phoneWrite), false);
  assert.equal(phoneWrite.statusCode, 403);
  for (const method of ['GET', 'PUT']) {
    const response = fakeRes();
    assert.equal(guard(scopedReq(method, '/api/home-group/settings', scoped), response), false);
    assert.equal(response.statusCode, 403);
  }
});

test('Codex reset credit is main-token only, including Express case and trailing-slash aliases', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window-a');
  const guard = createRequireToken({ loadToken: () => 'server-token', scopedTokens,
    phoneKeys: { authenticate: token => token === 'phone-token' ? { id: 'phone-a' } : null, trackConnection() {} } });
  for (const requestPath of ['/api/quota/codex/reset-credit', '/API/Quota/codex/reset-credit/']) {
    assert.equal(guard(scopedReq('POST', requestPath, 'server-token'), fakeRes()), true);
    for (const [token, status] of [['phone-token', 403], [scoped, 403], [null, 401]]) {
      const response = fakeRes();
      const req = scopedReq('POST', requestPath, token);
      if (!token) req.headers = {};
      assert.equal(guard(req, response), false);
      assert.equal(response.statusCode, status);
    }
  }
});

test('a phone edits one order as the user and stays out of the defaults and the other main-agent routes', () => {
  const guard = createRequireToken({ loadToken: () => 'server-token',
    phoneKeys: { authenticate: token => token === 'phone-token' ? { id: 'phone-a' } : null, trackConnection() {} } });
  assert.equal(guard(phoneReq('GET', '/api/main-agent/brains', 'phone-token'), fakeRes()), true);
  for (const requestPath of ['/api/main-agent/orders/order-one/flow', '/API/Main-Agent/Orders/order-one/flow/']) {
    assert.equal(guard(phoneReq('PUT', requestPath, 'phone-token'), fakeRes()), true, requestPath);
  }
  for (const [method, requestPath] of [
    ['PUT', '/api/main-agent/delivery-flow'], ['PUT', '/API/Main-Agent/Delivery-Flow/'],
    ['PUT', '/api/main-agent/workspaces/frontend/brain'],
    ['POST', '/api/main-agent/side-windows'], ['POST', '/api/main-agent/main-windows'],
    ['POST', '/api/main-agent/reports/report-one/done'], ['POST', '/api/main-agent/worktree-sweep'],
    ['GET', '/api/user-notifications'],
  ]) {
    const response = fakeRes();
    assert.equal(guard(scopedReq(method, requestPath, 'phone-token'), response), false, `${method} ${requestPath}`);
    assert.equal(response.statusCode, 403, `${method} ${requestPath}`);
  }
});

test('a phone board reads order states and the main agent, opens a side window and forwards to the main window', () => {
  const guard = createRequireToken({ loadToken: () => 'server-token',
    phoneKeys: { authenticate: token => token === 'phone-token' ? { id: 'phone-a' } : null, trackConnection() {} } });
  for (const [method, requestPath] of [
    ['GET', '/api/orders/meta/states'], ['GET', '/api/main-agent'],
    ['POST', '/api/board/thread/side-window'], ['POST', '/api/board/thread/forward'],
  ]) {
    assert.equal(guard(phoneReq(method, requestPath, 'phone-token'), fakeRes()), true, `${method} ${requestPath}`);
  }
});

test('a phone renames a window and uploads its avatar as the user', () => {
  const guard = createRequireToken({ loadToken: () => 'server-token',
    phoneKeys: { authenticate: token => token === 'phone-token' ? { id: 'phone-a' } : null, trackConnection() {} } });
  for (const [method, requestPath] of [
    ['PATCH', '/api/agents/window-one'], ['PATCH', '/API/Agents/window-one/'],
    ['PUT', '/api/agents/window-one/avatar'], ['PUT', '/API/Agents/window-one/Avatar/'],
  ]) {
    assert.equal(guard(phoneReq(method, requestPath, 'phone-token'), fakeRes()), true, `${method} ${requestPath}`);
  }
});

test('profile write endpoints admit server and phone keys while scoped windows and device keys stay out', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window-a');
  const phoneKeys = {
    authenticate(token) { return token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null; },
    trackConnection() {},
  };
  const deviceKeys = {
    authenticate(token) { return token === 'device-token' ? { id: 'device-a', name: 'Fixture Device' } : null; },
    trackConnection() {},
  };
  const guard = createRequireToken({ loadToken: () => 'server-token', scopedTokens, phoneKeys, deviceKeys });
  for (const path of ['/api/profile/name', '/api/profile/avatar', '/API/Profile/Name/']) {
    for (const token of ['server-token', 'phone-token']) {
      const req = token === 'phone-token' ? phoneReq('PUT', path, token) : scopedReq('PUT', path, token);
      assert.equal(guard(req, fakeRes()), true, `${token} ${path}`);
    }
    for (const token of [scoped, 'device-token']) {
      const response = fakeRes();
      assert.equal(guard(scopedReq('PUT', path, token), response), false, `${path}`);
      assert.equal(response.statusCode, 403, `${path}`);
    }
  }
});

test('tailnet proxy loopback and identity headers never replace a missing token', () => {
  const guard = createRequireToken({ loadToken: () => 'server-token' });
  const req = {
    method: 'POST', url: '/api/group/chat', originalUrl: '/api/group/chat',
    socket: { remoteAddress: '127.0.0.1' }, ip: '127.0.0.1',
    headers: { 'tailscale-user-login': 'untrusted@example.invalid', 'x-forwarded-for': '192.0.2.2' },
  };
  const response = fakeRes();
  assert.equal(guard(req, response), false);
  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.body, { error: 'unauthorized' });
});

test('tailnet proxy headers do not open a phone-forbidden write outside the device list', () => {
  const phoneKeys = {
    authenticate: token => token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null,
    trackConnection() {},
  };
  const guard = createRequireToken({ loadToken: () => 'server-token', phoneKeys });
  const req = scopedReq('POST', '/api/services/local-model-proxy/restart', 'phone-token');
  req.socket = { remoteAddress: '127.0.0.1' };
  req.ip = '127.0.0.1';
  Object.assign(req.headers, {
    'tailscale-user-login': 'untrusted@example.invalid', 'x-forwarded-for': '192.0.2.2',
  });
  const response = fakeRes();
  assert.equal(guard(req, response), false);
  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.body, { error: 'forbidden' });
});

test('tailnet proxy headers do not open a device-key route outside its allowlist', () => {
  const deviceKeys = {
    authenticate: token => token === 'device-token' ? { id: 'device-a', name: 'Fixture Device' } : null,
    trackConnection() {},
  };
  const guard = createRequireToken({ loadToken: () => 'server-token', deviceKeys });
  const req = scopedReq('POST', '/api/services/local-model-proxy/restart', 'device-token');
  req.socket = { remoteAddress: '127.0.0.1' };
  req.ip = '127.0.0.1';
  Object.assign(req.headers, {
    'tailscale-user-login': 'untrusted@example.invalid', 'x-forwarded-for': '192.0.2.2',
  });
  const response = fakeRes();
  assert.equal(guard(req, response), false);
  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.body, { error: 'forbidden' });
});

test('resident service routes accept only the full desktop token', () => {
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window-a');
  const phoneKeys = {
    authenticate(token) { return token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null; },
    trackConnection() {},
  };
  const guard = createRequireToken({ loadToken: () => 'server-token', scopedTokens, phoneKeys });
  for (const [method, requestPath] of [
    ['GET', '/api/services'],
    ['GET', '/api/services/local-model-proxy/logs'],
    ['POST', '/api/services/local-model-proxy/restart'],
  ]) {
    assert.equal(guard(scopedReq(method, requestPath, 'server-token'), fakeRes()), true);
    for (const token of ['phone-token', scoped]) {
      const response = fakeRes();
      assert.equal(guard(scopedReq(method, requestPath, token), response), false);
      assert.equal(response.statusCode, 403);
    }
  }
});

test('a group-readable 0640 token is refused by the reader and request guard', { skip: process.platform === 'win32' ? 'readTokenFile:21走Windows ACL；0640权限位仅POSIX' : false }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-group-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'auth.json');
  fs.writeFileSync(file, JSON.stringify({ token: 'group-fixture' }), { mode: 0o640 });
  const response = fakeRes();
  const allowed = createRequireToken({ tokenFile: file })(reqWith('Bearer group-fixture'), response);
  assert.equal(response.statusCode, 401);
  assert.equal(allowed, false);
  assert.deepEqual(response.body, { error: 'unauthorized' });
  assert.throws(() => readTokenFile(file), /group\/world accessible/);
});

const windowsAclOnly = process.platform === 'win32' ? false : 'src/lib/require-token.js:21 readTokenFile只在win32读ACL；POSIX仍用mode & 0o077';
function windowsToken(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-acl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'auth.json');
  const key = 'permission-fixture-key';
  fs.writeFileSync(file, JSON.stringify({ token: key }), { mode: 0o600 });
  const logs = [];
  const guard = createRequireToken({ tokenFile: file, logbook: { append: entry => logs.push(entry) } });
  return { file, key, logs, guard };
}
for (const [name, sid] of [['Users', 'S-1-5-32-545'], ['Everyone', 'S-1-1-0']]) {
  test(`Windows request refuses a token granted to ${name} without leaking it`, { skip: windowsAclOnly }, t => {
    const value = windowsToken(t);
    new WindowsAclFixture().grantRead(value.file, sid);
    const response = fakeRes();
    assert.equal(value.guard(reqWith(`Bearer ${value.key}`), response), false);
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.body, { error: 'unauthorized' });
    assert.ok(value.logs.length > 0);
    const text = JSON.stringify(value.logs);
    assert.match(text, /别的普通用户/);
    assert.equal(text.includes(value.key), false);
  });
}

test('Windows request rechecks a formerly safe token after Users changes its ACL', { skip: windowsAclOnly }, t => {
  const value = windowsToken(t);
  assert.equal(value.guard(reqWith(`Bearer ${value.key}`), fakeRes()), true);
  new WindowsAclFixture().grantRead(value.file, 'S-1-5-32-545');
  const response = fakeRes();
  assert.equal(value.guard(reqWith(`Bearer ${value.key}`), response), false);
  assert.equal(response.statusCode, 401);
});

test('Windows missing SystemRoot tool is unknown and the request stays opaque', { skip: windowsAclOnly }, t => {
  const value = windowsToken(t);
  const original = process.env.SystemRoot;
  process.env.SystemRoot = path.join(path.dirname(value.file), 'missing-system-root');
  try {
    const response = fakeRes();
    assert.equal(value.guard(reqWith(`Bearer ${value.key}`), response), false);
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.body, { error: 'unauthorized' });
    assert.match(JSON.stringify(value.logs), /判不出来/);
    assert.equal(JSON.stringify(value.logs).includes(value.key), false);
  } finally {
    if (original === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = original;
  }
});

test('Windows malformed token content does not enter the refusal log', { skip: windowsAclOnly }, t => {
  const value = windowsToken(t);
  fs.writeFileSync(value.file, `{"token":"${value.key}", broken`);
  const response = fakeRes();
  assert.equal(value.guard(reqWith(`Bearer ${value.key}`), response), false);
  assert.equal(response.statusCode, 401);
  assert.ok(value.logs.length > 0);
  assert.equal(JSON.stringify(value.logs).includes(value.key), false);
});

const workspaceGateCases = [
  ['PUT', '/api/profile/name', false],
  ['PUT', '/api/profile/avatar', false],
  ['PUT', '/api/workspaces/desk/docs/system', false],
  ['DELETE', '/api/workspaces/desk/docs/system', false],
  ['GET', '/api/main-agent/brains', true],
  ['HEAD', '/api/main-agent/brains', false, true],
  ['HEAD', '/api/main-agent/workspaces/desk/fallback', false, true],
  ['HEAD', '/api/agents/main/env', false, true],
  ['GET', '/api/main-agent/workspaces/desk/fallback', false],
  ['PUT', '/api/main-agent/workspaces/desk/fallback', false],
  ['POST', '/api/workspaces/desk/docs-sync/resolve', false, true],
  ['GET', '/api/agents/main/env', false, true],
  ['PUT', '/api/agents/main/env', false, true],
  ['PUT', '/api/main-agent/workspaces/desk/brain', true, true],
];

for (const role of ['server', 'phone', 'member-view', 'linked-main', 'agent-process', 'crew-delegation', 'device']) {
  for (const [method, requestPath, scopedAllowed, phoneForbidden] of workspaceGateCases) {
    for (const [shape, route] of [['canonical', requestPath], ['uppercase', requestPath.replace('/api/', '/API/')],
      ['slash', `${requestPath}/`]]) {
      test(`workspace gate ${role} ${method} ${route} (${shape})`, () => {
        const scopedTokens = new ScopedTokenRegistry();
        const processKey = scopedTokens.create('window-a');
        const scoped = role === 'crew-delegation' ? scopedTokens.delegate(processKey) : processKey;
        const token = ['agent-process', 'crew-delegation'].includes(role) ? scoped : `${role}-fixture`;
        const guard = createRequireToken({ loadToken: () => 'server-fixture', scopedTokens,
          phoneKeys: { authenticate: key => key === 'phone-fixture' ? { id: 'phone' } : null, trackConnection() {} },
          deviceKeys: {
            authenticate: key => key === 'device-fixture' ? { id: 'device' } : null,
            authenticateView: key => key === 'member-view-fixture' ? { id: 'member' } : null,
            trackConnection() {},
          },
          link: { authenticateMember: key => key === 'linked-main-fixture', trackConnection() {} },
        });
        const allowed = role === 'server' || (role === 'phone' && !phoneForbidden)
          || (['agent-process', 'crew-delegation'].includes(role) && scopedAllowed && shape === 'canonical');
        const response = fakeRes();
        const req = role === 'phone' && allowed ? phoneReq(method, route, token) : scopedReq(method, route, token);
        assert.equal(guard(req, response), allowed);
        assert.equal(response.statusCode, allowed ? null : 403);
      });
    }
  }
}

test('workspace settings refuse unrecognized keys and an unreadable server key with 401', () => {
  for (const loadToken of [() => 'server-fixture', () => { throw new Error('unreadable fixture'); }]) {
    const guard = createRequireToken({ loadToken });
    for (const [method, route] of workspaceGateCases) {
      const response = fakeRes();
      assert.equal(guard(scopedReq(method, route, 'unrecognized-fixture'), response), false);
      assert.equal(response.statusCode, 401);
    }
  }
});
