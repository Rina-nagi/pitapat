const test = require('node:test');
const assert = require('node:assert/strict');
const DevicePairing = require('../src/lib/device-pairing');

for (const state of ['expired', 'used', 'replaced', 'restarted']) {
  for (const input of ['valid name', 'invalid name', 'concurrent']) {
    test(`${state} code with ${input} is rejected without issuance`, async () => {
      let now = 0, issued = 0;
      const keys = { issue() { issued++; return { id: 'device', key: 'key' }; } };
      let pairing = new DevicePairing({ deviceKeys: keys, now: () => now });
      const code = pairing.createCode().code;
      if (state === 'expired') now = 24 * 60 * 60 * 1000;
      if (state === 'used') await pairing.pair(code, 'first');
      if (state === 'replaced') pairing.createCode();
      if (state === 'restarted') pairing = new DevicePairing({ deviceKeys: keys, now: () => now });
      const before = issued;
      const results = await Promise.allSettled(input === 'concurrent'
        ? [pairing.pair(code, 'one'), pairing.pair(code, 'two')]
        : [pairing.pair(code, input === 'invalid name' ? '' : 'member')]);
      assert.ok(results.every(r => r.status === 'rejected' && r.reason.code === 'invalid_pairing_code'));
      assert.equal(issued, before);
    });
  }
  test(`creating a new code after ${state} makes the new code usable`, async () => {
    let now = 0;
    const keys = { issue() { return { id: 'device', key: 'key' }; } };
    let pairing = new DevicePairing({ deviceKeys: keys, now: () => now });
    const old = pairing.createCode().code;
    if (state === 'expired') now = 24 * 60 * 60 * 1000;
    if (state === 'used') await pairing.pair(old, 'first');
    if (state === 'replaced') pairing.createCode();
    if (state === 'restarted') pairing = new DevicePairing({ deviceKeys: keys, now: () => now });
    assert.equal((await pairing.pair(pairing.createCode().code, 'member')).device.id, 'device');
  });
}

test('new code replaces a live code and remains usable', async () => {
  const pairing = new DevicePairing({ deviceKeys: { issue: () => ({ id: 'device' }) } });
  const old = pairing.createCode().code, next = pairing.createCode().code;
  await assert.rejects(pairing.pair(old, 'member'), { code: 'invalid_pairing_code' });
  assert.equal((await pairing.pair(next, 'member')).device.id, 'device');
});
