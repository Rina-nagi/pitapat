const { test, assert, untilDone, fs, path } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState, commandProxy } = require('./mouse-bodies-fixture.cjs');

test('device commands: a disconnected result is durably retried unchanged without repeating the handler', async t => {
  const h = await commandHome(t);
  let calls = 0;
  let cut = true;
  let resultRequests = 0;
  let pulls = 0;
  const proxy = await commandProxy(t, h, (req, res) => {
    if (req.method === 'GET' && req.url === '/api/device-commands/next') pulls++;
    if (req.method !== 'POST' || !req.url.endsWith('/result')) return false;
    resultRequests++;
    if (!cut) return false;
    req.resume();
    res.destroy();
    return true;
  });
  const m = await commandMember(t, { ...h, base: proxy }, { probe: async () => { calls++; return { private: 'same-result-private' }; } });
  const id = h.issue(m.device, {});
  m.ctx.homeBridge.start();
  await untilDone(() => resultRequests > 0, 'the result request was not actually cut');
  const file = path.join(m.dir, 'home-commands.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).find(row => row.id === id).state, 'ready');
  assert.equal(h.ctx.deviceCommands.read(id).status, 'pulled');
  assert.equal(m.ctx.homeBridge.status().connected, true);
  const before = pulls;
  await m.ctx.homeBridge.commands.poll(m.ctx.homeBridge.controller);
  await untilDone(() => pulls > before, 'a failed result must not suppress the next poll command request');
  cut = false;
  await m.ctx.homeBridge._poll(m.ctx.homeBridge.controller);
  await commandState(h, id, 'done');
  assert.equal(calls, 1);
  await untilDone(() => JSON.parse(fs.readFileSync(file, 'utf8')).find(row => row.id === id)?.state === 'settled',
    'receipt was not durably collected');
  assert.deepEqual(h.ctx.deviceCommands.read(id).result, { private: 'same-result-private' });
});
