const { test, assert, fs, path } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: invalid names JSON size and durations reject invalid_command without changing disk', async t => {
  const h = await commandHome(t);
  h.issue('device-a', {});
  const file = path.join(h.dir, 'device-commands.json');
  const before = fs.readFileSync(file, 'utf8');
  h.issue('device-b', {});
  assert.notEqual(fs.readFileSync(file, 'utf8'), before);
  const established = fs.readFileSync(file, 'utf8');
  for (const changes of [{ name: '' }, { name: 'Bad' }, { name: 'a'.repeat(65) },
    { params: 'x'.repeat(64 * 1024) }, { ttlMs: 999 }, { ttlMs: 86400001 },
    { timeoutMs: 999 }, { timeoutMs: 600001 }]) {
    assert.throws(() => h.issue('device-a', changes), { code: 'invalid_command' });
    assert.equal(fs.readFileSync(file, 'utf8'), established);
  }
});

test('device commands: the 101st unfinished command is queue_full and leaves the original queue unchanged', async t => {
  const h = await commandHome(t);
  for (let i = 0; i < 100; i++) h.issue('device-a', { params: i });
  const file = path.join(h.dir, 'device-commands.json');
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => h.issue('device-a', {}), { code: 'queue_full' });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal((await h.next(h.a.key)).body.command.params, 0);
});
