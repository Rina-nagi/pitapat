const { test, assert, fs, path } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');
const MachineIdentity = require('../src/lib/machine-identity');

test('device commands: a bound member gets an id and durable waiting state', async t => {
  const h = await commandHome(t);
  const id = h.issue('device-a', {});
  const row = h.ctx.deviceCommands.read(id);
  assert.equal(row.id, id);
  assert.equal(row.status, 'waiting');
  assert.equal(row.pulledAt, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'device-commands.json'), 'utf8'))[0].id, id);
});

test('device commands: unbound devices including the home reject not_member without writing', async t => {
  const h = await commandHome(t);
  const file = path.join(h.dir, 'device-commands.json');
  h.issue('device-a', {});
  const before = fs.readFileSync(file, 'utf8');
  h.issue('device-b', {});
  assert.notEqual(fs.readFileSync(file, 'utf8'), before);
  const established = fs.readFileSync(file, 'utf8');
  const homeId = new MachineIdentity({ directory: h.dir }).read();
  for (const device of ['never-bound', homeId, undefined]) {
    assert.throws(() => h.issue(device, {}), { code: 'not_member' });
    assert.equal(fs.readFileSync(file, 'utf8'), established);
  }
});
