const { test, assert, fs, path } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState } = require('./mouse-bodies-fixture.cjs');

test('device commands: an SSH-style real device key runs only after its running checkpoint and returns done', async t => {
  const h = await commandHome(t);
  let member;
  const m = await commandMember(t, h, { probe: async params => {
    const ledger = JSON.parse(fs.readFileSync(path.join(member.dir, 'home-commands.json'), 'utf8'));
    assert.equal(ledger.find(row => row.id === id).state, 'running');
    return { echoed: params };
  } });
  member = m;
  const id = h.issue(m.device, {});
  const startedAt = Date.now();
  m.ctx.homeBridge.start();
  const row = await commandState(h, id, 'done');
  assert.ok(row.pulledAt - startedAt <= 2000, 'first pull must be within two seconds of connecting');
  assert.deepEqual(row.result, { echoed: { private: 'command-params-private' } });
});
