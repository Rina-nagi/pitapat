// backend-compat: the App's known-capability list must equal the backend's whole
// capability table, and the protocol/missing assessment follows the contract table.
const test = require('node:test');
const assert = require('node:assert/strict');
const { CAPABILITIES } = require('../src/lib/server-manifest');
const assessBackend = require('../desktop/main/assessBackend');
const {
  APP_PROTOCOL_VERSION,
  REQUIRED_CAPABILITIES,
  KNOWN_CAPABILITIES,
} = assessBackend;

test('the App recognizes exactly the capabilities the backend advertises', () => {
  const backendNames = CAPABILITIES.map(({ name }) => name).sort();
  assert.deepEqual([...KNOWN_CAPABILITIES].sort(), backendNames);
  // required must be a subset of known
  for (const name of REQUIRED_CAPABILITIES) assert.ok(KNOWN_CAPABILITIES.includes(name), name);
});

test('device keys remain optional for ordinary devices on older backends', () => {
  const assessment = assessBackend({ capabilities: KNOWN_CAPABILITIES.filter(name => name !== 'device-keys'), protocol: APP_PROTOCOL_VERSION });
  assert.deepEqual(assessment.missing, []);
  assert.equal(assessment.protocolGap, null);
});

const FULL = { capabilities: [...KNOWN_CAPABILITIES], protocol: APP_PROTOCOL_VERSION };

test('assessBackend: same protocol and full capabilities is clean', () => {
  assert.deepEqual(assessBackend(FULL), {
    missing: [], protocol: APP_PROTOCOL_VERSION, protocolGap: null, unknownCapabilities: [],
  });
});

test('assessBackend: a backend newer than the App marks the App old', () => {
  const assessment = assessBackend({ ...FULL, protocol: APP_PROTOCOL_VERSION + 1 });
  assert.equal(assessment.protocolGap, 'app_old');
  assert.equal(assessment.missing.length, 0);
});

test('assessBackend: a backend without the protocol field is just old, missing still counts', () => {
  const assessment = assessBackend({ capabilities: ['files'] });
  assert.equal(assessment.protocol, null);
  assert.equal(assessment.protocolGap, null);
  assert.deepEqual(assessment.missing, ['standalone-tools', 'logs', 'agent-status-detail', 'agent-restart-wake']);
});

test('assessBackend: unknown capabilities are reported without marking anything old', () => {
  const assessment = assessBackend({ ...FULL, capabilities: [...FULL.capabilities, 'time-travel'] });
  assert.deepEqual(assessment.unknownCapabilities, ['time-travel']);
  assert.equal(assessment.protocolGap, null);
});

test('assessBackend: both newer protocol and missing required capabilities are kept together', () => {
  const assessment = assessBackend({ capabilities: ['files'], protocol: APP_PROTOCOL_VERSION + 2 });
  assert.equal(assessment.protocolGap, 'app_old');
  assert.deepEqual(assessment.missing, ['standalone-tools', 'logs', 'agent-status-detail', 'agent-restart-wake']);
});

test('assessBackend: an explicit older protocol number marks the backend old, not the App', () => {
  const assessment = assessBackend({ ...FULL, protocol: APP_PROTOCOL_VERSION - 1 });
  assert.equal(assessment.protocolGap, 'backend_old');
  assert.equal(assessment.missing.length, 0);
});
