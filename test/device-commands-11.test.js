const { test, assert, bootMember, untilDone } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: a non-mousecrew home never attempts either command request', async t => {
  const h = await commandHome(t);
  const m = await bootMember(t, { homeUrl: h.base, kind: null, homeKey: h.a.key, commandHandlers: {} });
  const bridge = m.ctx.homeBridge;
  let attempts = 0;
  const get = bridge.connection.get.bind(bridge.connection);
  bridge.connection.get = (...args) => { if (args[1].startsWith('/api/device-commands/')) attempts++; return get(...args); };
  await assert.rejects(() => bridge.connection.get(h.base, '/api/device-commands/next', new AbortController().signal), { code: 'unsupported_endpoint' });
  assert.equal(attempts, 1, 'the exact attempted-command witness fires for a known attempted request');
  attempts = 0;
  const id = h.issue('device-a', {});
  bridge.start();
  await untilDone(() => bridge.status().connected, 'non-mousecrew bridge did not connect');
  await bridge._poll(bridge.controller);
  assert.equal(attempts, 0);
  assert.equal(h.ctx.deviceCommands.read(id).status, 'waiting');
});
