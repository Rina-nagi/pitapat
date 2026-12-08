const { test, assert, bootMember, fs, path } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: the linked-main member credential is recognized but forbidden on both command doors', async t => {
  const h = await commandHome(t);
  const member = await bootMember(t);
  const code = await h.call('POST', '/api/device-pair/codes', { address: h.base });
  assert.equal((await member.call('POST', '/api/device-link/join', { linkCode: code.body.linkCode, name: '关联成员' })).status, 200);
  const record = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8'));
  const token = record.memberViewKey;
  assert.equal((await member.call('GET', '/api/agents/status', undefined, { token })).status, 200);
  assert.equal((await member.call('GET', '/api/device-commands/next', undefined, { token })).status, 403);
  assert.equal((await member.call('POST', `/api/device-commands/${record.deviceId}/result`, { status: 'done' }, { token })).status, 403);
});

test('device commands: an atomic rename failure propagates and leaves neither a disk nor an in-memory command', async t => {
  const h = await commandHome(t);
  const known = h.issue('device-a', {});
  const file = path.join(h.dir, 'device-commands.json');
  const before = fs.readFileSync(file, 'utf8');
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === file) throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
    return rename(source, target);
  });
  assert.throws(() => h.issue('device-a', {}), { code: 'EIO' });
  mock.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal((await h.next(h.a.key)).body.command.id, known);
  assert.equal((await h.result(h.a.key, known, { status: 'done' })).status, 200);
  assert.deepEqual((await h.next(h.a.key)).body, { command: null });
});
