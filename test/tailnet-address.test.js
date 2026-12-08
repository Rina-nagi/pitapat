const test = require('node:test');
const assert = require('node:assert/strict');
const isTailnetName = require('../kit/core/tailnet/isTailnetName');
const tailnetAddress = require('../kit/core/tailnet/tailnetAddress');
const tailnetMessage = require('../kit/core/tailnet/tailnetMessage');

const NAME = 'mousecrew-main.tail1234.ts.net';
const CODES = ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error'];

function running(overrides = {}) {
  return {
    BackendState: 'Running',
    Self: { DNSName: 'this-one.tail1234.ts.net.', Online: true, TailscaleIPs: ['203.0.113.9'] },
    Peer: { peer: { DNSName: `${NAME}.`, Online: true, TailscaleIPs: ['2001:db8::5', '203.0.113.5'] } },
    ...overrides,
  };
}

test('a tailnet name is case- and trailing-dot-insensitive and must end in .ts.net', () => {
  assert.equal(isTailnetName(NAME), true);
  assert.equal(isTailnetName('MouseCrew-Main.Tail1234.TS.net'), true);
  assert.equal(isTailnetName(`${NAME}.`), true);
  assert.equal(isTailnetName(`${NAME}..`), true);
  assert.equal(isTailnetName('ts.net'), false);
  assert.equal(isTailnetName('mousecrew-main.ts.net.example.com'), false);
  assert.equal(isTailnetName('mousecrew-main.example.com'), false);
  assert.equal(isTailnetName('127.0.0.1'), false);
  assert.equal(isTailnetName('localhost'), false);
  assert.equal(isTailnetName(undefined), false);
});

test('an ordinary name answers null so the caller connects exactly as before', () => {
  assert.equal(tailnetAddress(running(), 'mousecrew-main.example.com'), null);
  assert.equal(tailnetAddress(running(), '203.0.113.5'), null);
});

test('the peer is matched by DNSName and the first IPv4 wins over IPv6', () => {
  assert.deepEqual(tailnetAddress(running(), NAME), { address: '203.0.113.5', family: 4 });
  assert.deepEqual(tailnetAddress(running(), 'MOUSECREW-MAIN.tail1234.ts.net.'), { address: '203.0.113.5', family: 4 });
});

test('an IPv6-only peer answers its IPv6 address with family 6', () => {
  const status = running({ Peer: { peer: { DNSName: NAME, Online: true, TailscaleIPs: ['2001:db8::5'] } } });
  assert.deepEqual(tailnetAddress(status, NAME), { address: '2001:db8::5', family: 6 });
});

test('this machine itself is matched by DNSName and must be Online too', () => {
  const status = running({ Peer: {} });
  assert.deepEqual(tailnetAddress(status, 'this-one.tail1234.ts.net'), { address: '203.0.113.9', family: 4 });
  assert.deepEqual(tailnetAddress(running({ Peer: {}, Self: { DNSName: 'this-one.tail1234.ts.net.', Online: false,
    TailscaleIPs: ['203.0.113.9'] } }), 'this-one.tail1234.ts.net'), { code: 'tailnet_offline' });
});

for (const [status, code, label] of [
  [running({ BackendState: 'Stopped' }), 'tailnet_not_running', 'tailscale stopped'],
  [running({ BackendState: 'NeedsLogin' }), 'tailnet_not_running', 'tailscale needs login'],
  [running({ Peer: {} }), 'tailnet_not_found', 'name not in the tailnet'],
  [running({ Peer: { peer: { DNSName: NAME, Online: false, TailscaleIPs: ['203.0.113.5'] } } }), 'tailnet_offline', 'peer offline'],
  [running({ Peer: {}, Self: { DNSName: NAME, Online: false, TailscaleIPs: ['203.0.113.5'] } }), 'tailnet_offline', 'this machine itself offline'],
  [running({ Peer: {}, Self: { DNSName: NAME, TailscaleIPs: ['203.0.113.5'] } }), 'tailnet_offline', 'no Online field at all'],
  [running({ Peer: { peer: { DNSName: NAME, Online: true, TailscaleIPs: ['not-an-ip'] } } }), 'tailnet_error', 'no usable address'],
  [running({ Peer: [] }), 'tailnet_error', 'peers is not an object'],
  [running({ Peer: undefined, Self: undefined }), 'tailnet_not_found', 'no devices at all'],
  [{}, 'tailnet_error', 'no backend state'],
  ['broken{', 'tailnet_error', 'not an object'],
  [null, 'tailnet_error', 'nothing'],
]) {
  test(`answers ${code} for ${label}`, () => {
    assert.deepEqual(tailnetAddress(status, NAME), { code });
  });
}

test('every code has exactly one sentence, and an unknown code has none', () => {
  for (const code of CODES) {
    assert.equal(typeof tailnetMessage(code), 'string');
    assert.ok(tailnetMessage(code).length > 0);
  }
  assert.equal(new Set(CODES.map(tailnetMessage)).size, CODES.length);
  assert.equal(tailnetMessage('unreachable'), null);
});