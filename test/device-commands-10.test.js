const { test, assert, untilDone } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandProxy } = require('./mouse-bodies-fixture.cjs');

test('device commands: an old real home returning commands 404 stays connected and receives group messages for thirty seconds', { timeout: 90000 }, async t => {
  const h = await commandHome(t);
  let pulls = 0;
  const proxy = await commandProxy(t, h, (req, res) => {
    if (!req.url.startsWith('/api/device-commands/')) return false;
    if (req.method === 'GET') pulls++;
    req.resume();
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"old_home"}');
    return true;
  });
  const m = await commandMember(t, { ...h, base: proxy }, {});
  const bridge = m.ctx.homeBridge;
  const messages = [];
  const observe = bridge.inbox.observe;
  bridge.inbox.observe = (record, acknowledge) => { messages.push(record.message?.content); return observe(record, acknowledge); };
  bridge.start();
  await untilDone(() => bridge.status().connected && pulls > 0, 'old home did not connect and receive its first command request');
  const controller = bridge.controller;
  const begin = Date.now();
  let postedMidpoint = false;
  assert.equal((await h.call('POST', '/api/group/chat', { message: 'old-home-group-first' })).status, 200);
  while (Date.now() - begin < 30000) {
    assert.equal(bridge.status().connected, true, 'command 404 must not disconnect the group/DM bridge');
    assert.equal(bridge.controller, controller, 'command 404 must not reconnect either stream');
    if (!postedMidpoint && Date.now() - begin >= 15000) {
      assert.equal((await h.call('POST', '/api/group/chat', { message: 'old-home-group-midpoint' })).status, 200);
      postedMidpoint = true;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(pulls >= 2, 'later command pulls must follow the existing poll');
  assert.ok(messages.includes('old-home-group-first'));
  assert.ok(messages.includes('old-home-group-midpoint'));
  assert.equal(bridge.status().connected, true);
  const warns = m.ctx.logbook.query({}).entries.filter(row => row.text === 'device-command pull_http_404');
  assert.equal(warns.length, 1, 'one unchanged pull failure warns once in this connection');
});
