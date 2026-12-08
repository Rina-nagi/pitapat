const { test, assert, crypto } = require('./routes-helpers.cjs');
const { commandProcess } = require('./mouse-bodies-fixture.cjs');

test('device commands: a real home backend restart preserves waiting pulled and recently settled commands', { timeout: 90000 }, async t => {
  const h = await commandProcess(t, { mode: 'none' });
  await h.start();
  const key = (await h.call('POST', '/api/device-keys', { name: '重启成员', issueId: crypto.randomUUID() })).body.key;
  assert.equal((await h.call('POST', '/api/group/roster', { device: 'restart-member', entries: [] }, key)).status, 200);
  const issue = () => h.backend.rpc('issue', { device: 'restart-member', name: 'probe', params: { durable: true }, ttlMs: 86400000, timeoutMs: 600000 });
  const done = await issue();
  assert.equal((await h.call('GET', '/api/device-commands/next', undefined, key)).body.command.id, done);
  assert.equal((await h.call('POST', `/api/device-commands/${done}/result`, { status: 'done', result: ['persisted'], reason: 'kept' }, key)).status, 200);
  const pulled = await issue();
  assert.equal((await h.call('GET', '/api/device-commands/next', undefined, key)).body.command.id, pulled);
  const waiting = await issue();
  const before = await Promise.all([done, pulled, waiting].map(id => h.backend.rpc('read', id)));
  assert.deepEqual(before.map(row => row.status), ['done', 'pulled', 'waiting']);
  const prior = h.backend;
  await prior.stop();
  assert.ok(prior.child.exitCode !== null || prior.child.signalCode !== null, 'the old real backend has actually exited');
  await h.start();
  const after = await Promise.all([done, pulled, waiting].map(id => h.backend.rpc('read', id)));
  assert.deepEqual(after, before);
  assert.equal((await h.call('GET', '/api/device-commands/next', undefined, key)).body.command.id, pulled);
});
