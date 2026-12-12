const test = require('node:test');
const assert = require('node:assert/strict');
const { TOKEN } = require('./routes-helpers.cjs');
const { callScene, handshake, piWindow } = require('./call-fixture.cjs');

const twoWindows = root => [piWindow('local', root), piWindow('other', root)];
const callRoute = (window, ticket) => `/ws/call/${window}${ticket === undefined ? '' : `?ticket=${ticket}`}`;

async function freshTicket(scene, window = 'local') {
  const issued = await scene.ticket(window);
  assert.equal(issued.status, 200);
  return issued.body.ticket;
}

function refused(result, label) {
  assert.equal(result.status, 401, label);
  assert.equal(result.upgraded, false, `${label}：连接从没升级成功`);
}

test('握手：好票连上；没票、乱票、A 窗口的票连 B、网址里只带主令牌，一律 401 且从没升级', async t => {
  const scene = await callScene(t, { raw: twoWindows });
  refused(await handshake(scene.base, callRoute('local')), '没票');
  refused(await handshake(scene.base, callRoute('local', 'not-a-ticket')), '乱票');
  refused(await handshake(scene.base, `/ws/call/local?token=${TOKEN}`), '只带主令牌');
  refused(await handshake(scene.base, callRoute('other', await freshTicket(scene, 'local'))), 'A 的票连 B');

  const good = await handshake(scene.base, callRoute('local', await freshTicket(scene)));
  assert.equal(good.upgraded, true);
  t.after(() => good.client.ws.terminate());
});

test('握手：一张票只能用一次，第二次 401', async t => {
  const scene = await callScene(t);
  const ticket = await freshTicket(scene);
  const first = await handshake(scene.base, callRoute('local', ticket));
  assert.equal(first.upgraded, true);
  first.client.send({ type: 'hangup' });
  await first.client.whenClosed();
  refused(await handshake(scene.base, callRoute('local', ticket)), '用过一次');
});

test('握手：票拨过 30 秒就作废', async t => {
  const scene = await callScene(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const stale = await freshTicket(scene);
  const fresh = await freshTicket(scene);
  t.mock.timers.tick(30_001);
  refused(await handshake(scene.base, callRoute('local', stale)), '过期');
  const late = await freshTicket(scene);
  t.mock.timers.tick(29_999);
  const inTime = await handshake(scene.base, callRoute('local', late));
  assert.equal(inTime.upgraded, true, '30 秒以内照样连上');
  t.after(() => inTime.client.ws.terminate());
  assert.notEqual(fresh, late);
});

test('分发：远程桥没开时电话照样进，别的路径断开', async t => {
  const scene = await callScene(t);
  const other = await handshake(scene.base, '/ws/elsewhere');
  assert.equal(other.upgraded, false);
  assert.equal(other.status, undefined);
  assert.ok(other.error, '别的路径直接断开、不回状态行');
  const bridge = await handshake(scene.base, `/ws/bridge?token=${TOKEN}`);
  assert.equal(bridge.upgraded, false, '桥没开，/ws/bridge 也断开');
  const call = await handshake(scene.base, callRoute('local', await freshTicket(scene)));
  assert.equal(call.upgraded, true);
  t.after(() => call.client.ws.terminate());
});

test('分发：远程桥开着时 /ws/bridge 照旧进桥、认网址里的令牌，电话也进得来', async t => {
  const scene = await callScene(t, { config: { remoteBridge: { enabled: true } } });
  refused(await handshake(scene.base, '/ws/bridge?token=wrong'), '桥认的是主令牌');
  const bridge = await handshake(scene.base, `/ws/bridge?token=${TOKEN}`);
  assert.equal(bridge.upgraded, true);
  const call = await handshake(scene.base, callRoute('local', await freshTicket(scene)));
  assert.equal(call.upgraded, true);
  t.after(() => call.client.ws.terminate());
  const other = await handshake(scene.base, '/ws/elsewhere');
  assert.equal(other.upgraded, false);
  assert.ok(other.error);
  bridge.client.ws.terminate();
  await bridge.client.whenClosed();
});

test('一扇窗口一通：通话中换票拒「这扇窗口正在通话」，先换好的票握手那一刻也拒；挂了再打就成', async t => {
  const scene = await callScene(t);
  const early = await freshTicket(scene);
  const first = await scene.dial();
  assert.deepEqual(await scene.ticket('local'), {
    status: 409, body: { error: '这扇窗口正在通话', code: 'call_busy' },
  });
  const second = await handshake(scene.base, callRoute('local', early));
  assert.equal(second.status, 409);
  assert.equal(second.upgraded, false);

  first.send({ type: 'hangup' });
  await first.whenClosed();
  const again = await handshake(scene.base, callRoute('local', await freshTicket(scene)));
  assert.equal(again.upgraded, true);
  t.after(() => again.client.ws.terminate());
});
