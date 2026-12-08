const { test, assert, untilDone } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState, commandProxy } = require('./mouse-bodies-fixture.cjs');

test('device commands: parameters results and failure reasons never enter either real backend log', async t => {
  const h = await commandHome(t);
  const privateParam = 'private-command-param-6d937e';
  const privateResult = 'private-command-result-73bc0a';
  const privateReason = 'private-command-reason-5f12aa';
  let rejected = false;
  const proxy = await commandProxy(t, h, (req, res) => {
    if (rejected || req.method !== 'POST' || !req.url.endsWith('/result')) return false;
    rejected = true;
    req.resume();
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{"error":"result_temporarily_unavailable"}');
    return true;
  });
  const m = await commandMember(t, { ...h, base: proxy }, { probe: async value => {
    if (value === 'reason') throw new Error(privateReason);
    return { value: privateResult };
  } });
  const done = h.issue(m.device, { params: { value: privateParam } });
  const failed = h.issue(m.device, { params: 'reason' });
  m.ctx.homeBridge.start();
  await untilDone(() => m.ctx.logbook.query({}).entries.some(row => row.text.includes('result_http_503')), 'real receipt failure did not produce the warning positive control');
  await m.ctx.homeBridge._poll(m.ctx.homeBridge.controller);
  assert.deepEqual((await commandState(h, done, 'done')).result, { value: privateResult });
  assert.equal((await commandState(h, failed, 'failed')).reason, privateReason);
  const logs = JSON.stringify([h.ctx.logbook.query({}), m.ctx.logbook.query({})]);
  assert.ok(logs.includes(done), 'the command warning witness must include its real id');
  for (const value of [privateParam, privateResult, privateReason]) assert.equal(logs.includes(value), false);
});
