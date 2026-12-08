const { test, assert, fs, path, untilDone } = require('./routes-helpers.cjs');
const { commandHome, commandProcess, commandState, commandKey } = require('./mouse-bodies-fixture.cjs');
const MachineIdentity = require('../src/lib/machine-identity');

test('device commands: killing a real running member backend leaves a checkpoint and restart reports interrupted without repeating', { timeout: 90000 }, async t => {
  const h = await commandHome(t);
  const key = await commandKey(h);
  const m = await commandProcess(t, { mode: 'hold', homeBridge: { kind: 'mousecrew', privateUrl: h.base, publicUrl: h.base }, homeKey: key.key });
  const device = new MachineIdentity({ directory: m.dir }).read();
  assert.equal((await h.push(device, [], key.key)).status, 200);
  const id = h.issue(device, { timeoutMs: 600000, ttlMs: 120000 });
  await m.start();
  await untilDone(() => m.events.includes('entered'), 'real member handler did not start');
  const ledger = path.join(m.dir, 'home-commands.json');
  assert.ok(fs.existsSync(ledger), 'the handler must not run before its durable checkpoint');
  assert.equal(JSON.parse(fs.readFileSync(ledger, 'utf8')).find(row => row.id === id).state, 'running');
  const marker = fs.readFileSync(m.marker, 'utf8');
  assert.equal(marker, 'ran\n');
  assert.equal(m.backend.child.kill('SIGKILL'), true);
  await m.backend.closed;
  await m.start();
  await commandState(h, id, 'interrupted');
  assert.equal(fs.readFileSync(m.marker, 'utf8'), marker, 'the restarted backend must not enter the already-started handler');
});
