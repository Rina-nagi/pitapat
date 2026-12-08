const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const probeMagpie = require('../desktop/main/probeMagpie');

const signature = 'open the link magpie web printed';

test('magpie availability requires the unauthenticated 401 signature', async t => {
  let respond;
  const received = [];
  const server = http.createServer((request, response) => {
    received.push({ method: request.method, cookie: request.headers.cookie });
    respond(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  const probe = () => probeMagpie((target, options) => {
    assert.equal(target, 'http://127.0.0.1:3430/');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    return fetch(url, options);
  });

  await t.test('accepts the exact prefix across response chunks', async () => {
    respond = response => {
      response.writeHead(401, { 'Content-Type': 'text/plain' });
      response.write('open the link ');
      setImmediate(() => response.end('magpie web printed when it started.'));
    };
    assert.equal(await probe(), true);
    assert.deepEqual(received.at(-1), { method: 'GET', cookie: undefined });
  });
  await t.test('does not accept a different status even with the signature', async () => {
    respond = response => { response.writeHead(200); response.end(signature); };
    assert.equal(await probe(), false);
  });
  await t.test('does not follow a redirect to the signature', async () => {
    respond = response => { response.writeHead(302, { Location: url }); response.end(signature); };
    const before = received.length;
    assert.equal(await probe(), false);
    assert.equal(received.length - before, 1);
  });
  await t.test('does not accept another 401 body or an incomplete prefix', async () => {
    for (const body of ['another application', 'open the link magpie web', ' ' + signature]) {
      respond = response => { response.writeHead(401); response.end(body); };
      assert.equal(await probe(), false);
    }
  });
  await t.test('times out a server that does not answer', async () => {
    respond = () => {};
    assert.equal(await probe(), false);
  });
  await t.test('treats a closed local port as absent', async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.equal(await probe(), false);
  });
});

test('magpie opens from the first compact action of the marked local key row', async t => {
  const { mounted, nodes, text, flush } = await import('../desktop/renderer/test/board-test-harness.mjs');
  const opened = [], probes = [];
  const providers = [
    { id: 'automatic', name: 'Automatic', custom: true, loggedIn: true, authTypes: ['api_key'], magpie: true },
    { id: 'magpie', name: 'magpie', custom: true, loggedIn: true, authTypes: ['api_key'], baseUrl: 'http://127.0.0.1:3430/' },
    { id: 'truthy', name: 'Other', custom: true, loggedIn: true, authTypes: ['api_key'], magpie: 'true' },
  ];
  const client = {
    deviceId: 'local', device: () => ({ id: 'local', kind: 'local', state: 'ready' }), revision: () => 0, subscribe: () => () => {},
    bridge: { getMagpieAvailable: async () => { probes.push(true); return true; } },
    health: async () => ({ capabilities: ['login-key-only', 'login-custom-providers'] }),
    api: async route => route === '/api/login/providers' ? { pi: { available: true }, providers } : { models: [] },
  };
  const props = { client, active: true, agents: {}, workspaces: [], onOpenLink: url => opened.push(url) };
  const page = mounted('DevicePage.jsx', props, 'default', { performance }); t.after(page.close);
  page.render(); await flush();
  const pageNodes = nodes(page.render()), keysNode = pageNodes.find(node => node.type?.name === 'DeviceKeys');
  assert.equal(pageNodes.some(node => node.type?.name === 'DeviceMagpie'), false, 'no separate backend action');
  const keys = mounted('DeviceKeys.jsx', keysNode.props); t.after(keys.close);
  keys.render(); await flush();
  const rows = nodes(keys.render()).filter(node => node.props?.className === 'device-keys-row');
  const actionNodes = nodes(rows[0]).filter(node => node.type?.name === 'DeviceMagpie' || node.type === 'button');
  assert.equal(actionNodes[0].type.name, 'DeviceMagpie');
  assert.equal(text(actionNodes[1]), '换钥匙');
  for (const row of rows.slice(1)) assert.equal(nodes(row).some(node => node.type?.name === 'DeviceMagpie'), false, 'neither names, URLs nor truthy flags identify magpie');
  const magpie = mounted('DeviceMagpie.jsx', actionNodes[0].props); t.after(magpie.close);
  magpie.render(); await flush();
  const button = nodes(magpie.render()).find(node => node.type === 'button');
  assert.equal(text(button), '打开');
  assert.equal(button.props['data-size'], 'compact');
  button.props.onClick();
  assert.deepEqual(opened, ['http://127.0.0.1:3430/']);
  magpie.render(); await flush(); assert.equal(probes.length, 1);
  magpie.render({ bridge: { getMagpieAvailable: async () => false } }); await flush();
  assert.equal(magpie.render(), null, 'a marked provider without the running service has no button');

  for (const patch of [{ active: false }, { visible: false }, { mobileView: 'device' }, { client: { ...client, device: () => ({ id: 'remote', kind: 'ssh', state: 'ready' }) } }]) {
    const guarded = mounted('DevicePage.jsx', { ...props, ...patch }, 'default', { performance }); t.after(guarded.close);
    guarded.render(); await flush();
    const target = nodes(guarded.render()).find(node => node.type?.name === 'DeviceKeys');
    if (!target) continue;
    assert.equal(target.props.magpieVisible, false);
    const block = mounted('DeviceKeys.jsx', target.props); t.after(block.close);
    block.render(); await flush();
    assert.equal(nodes(block.render()).some(node => node.type?.name === 'DeviceMagpie'), false);
  }
});
