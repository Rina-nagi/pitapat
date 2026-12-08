const { test, assert, fs, path, crypto, untilDone } = require('./routes-helpers.cjs');
const { commandHome, commandProcess, commandState, commandKey } = require('./mouse-bodies-fixture.cjs');
const MachineIdentity = require('../src/lib/machine-identity');

test('device commands: the member retains running work but prunes only its oldest settled receipt beyond two thousand', { timeout: 90000 }, async t => {
  const h = await commandHome(t);
  const key = await commandKey(h);
  const m = await commandProcess(t, { mode: 'hold', homeBridge: { kind: 'mousecrew', privateUrl: h.base, publicUrl: h.base }, homeKey: key.key });
  const device = new MachineIdentity({ directory: m.dir }).read();
  assert.equal((await h.push(device, [], key.key)).status, 200);
  const rows = Array.from({ length: 2000 }, (_, index) => ({ id: crypto.randomUUID(), name: 'probe', state: 'settled',
    reply: { status: 'done' }, settledAt: Date.now() - 3000 + index }));
  const ledger = path.join(m.dir, 'home-commands.json');
  fs.writeFileSync(ledger, JSON.stringify(rows), { mode: 0o600 });
  const id = h.issue(device, { timeoutMs: 600000 });
  await m.start();
  await untilDone(() => m.events.includes('entered'), 'real member handler did not start');
  const running = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  assert.equal(running.length, 2001);
  assert.equal(running.find(row => row.id === id).state, 'running');
  assert.ok(running.some(row => row.id === rows[0].id));
  await m.backend.rpc('release', { accepted: true });
  await commandState(h, id, 'done');
  await untilDone(() => JSON.parse(fs.readFileSync(ledger, 'utf8')).find(row => row.id === id)?.state === 'settled', 'receipt was not collected');
  const settled = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  assert.equal(settled.length, 2000);
  assert.equal(settled.some(row => row.id === rows[0].id), false);
  assert.equal(settled.find(row => row.id === id).state, 'settled');
});
