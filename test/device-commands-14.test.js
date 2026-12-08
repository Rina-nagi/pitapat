const { test, assert, fs, path } = require('./routes-helpers.cjs');
const { commandHome, commandProcess, commandState } = require('./mouse-bodies-fixture.cjs');
const MachineIdentity = require('../src/lib/machine-identity');

test('device commands: a genuine device-link join is read from disk after restart and runs through the same member channel', { timeout: 90000 }, async t => {
  const h = await commandHome(t);
  const m = await commandProcess(t, { mode: 'echo' });
  await m.start();
  const code = await h.call('POST', '/api/device-pair/codes', { address: h.base });
  assert.equal(code.status, 200);
  assert.equal((await m.call('POST', '/api/device-link/join', { linkCode: code.body.linkCode, name: '命令关联成员' })).status, 200);
  const key = JSON.parse(fs.readFileSync(path.join(m.dir, 'hub-device-key.json'), 'utf8')).token;
  const device = new MachineIdentity({ directory: m.dir }).read();
  assert.equal((await h.push(device, [], key)).status, 200);
  const id = h.issue(device, { params: { linked: true }, ttlMs: 120000 });
  await m.backend.stop();
  await m.start();
  const row = await commandState(h, id, 'done');
  assert.deepEqual(row.result, { linked: true });
  assert.equal(fs.readFileSync(m.marker, 'utf8'), 'ran\n');
});
