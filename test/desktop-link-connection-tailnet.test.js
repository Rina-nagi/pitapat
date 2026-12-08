const test = require('node:test');
const assert = require('node:assert/strict');
const LinkConnection = require('../desktop/main/LinkConnection');

const NAME = 'mousecrew-main.tail1234.ts.net';

async function waitFor(check, attempts = 400) {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('state did not arrive');
}

function resolver(answer) {
  return { async resolve() { return answer; }, forget() {} };
}

for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
  test(`${code} stays in reason while detail is human-readable`, async t => {
    const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://${NAME}:1`,
      viewKey: 'viewing-secret', onChange() {}, tailnet: resolver({ code }), retryBaseMs: 5 * 60_000, monitorMs: 5 * 60_000 });
    t.after(() => link.stop());
    await link.start();
    await waitFor(() => link.device().reason === code);
    assert.equal(link.device().state, 'offline');
    assert.doesNotMatch(link.device().detail, /tailnet_/);
    assert.match(link.device().detail, /Tailscale|tailnet|主设备/);
    assert.equal(JSON.stringify(link.device()).includes('viewing-secret'), false);
  });
}

test('an ordinary failure keeps the previous wording', async t => {
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://${NAME}:1`,
    viewKey: 'viewing-secret', onChange() {}, tailnet: resolver({ address: '127.0.0.1', family: 4 }),
    retryBaseMs: 5 * 60_000, monitorMs: 5 * 60_000 });
  t.after(() => link.stop());
  await link.start();
  await waitFor(() => link.device().state === 'offline');
  assert.equal(link.device().reason, 'unreachable');
  assert.equal(link.device().detail, '连不上');
});
test('a slow Tailscale answer still reaches the detail instead of reading as unreachable', async t => {
  const slow = { async resolve() { await new Promise(resolve => setTimeout(resolve, 6000)); return { code: 'tailnet_error' }; }, forget() {} };
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://${NAME}:1`,
    viewKey: 'viewing-secret', onChange() {}, tailnet: slow, retryBaseMs: 5 * 60_000, monitorMs: 5 * 60_000 });
  t.after(() => link.stop());
  await link.start();
  await waitFor(() => link.device().reason === 'tailnet_error', 1000);
  assert.equal(link.device().state, 'offline');
  assert.doesNotMatch(link.device().detail, /tailnet_/);
  assert.equal(link.device().reason === 'unreachable', false);
});
