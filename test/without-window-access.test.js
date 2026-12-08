const test = require('node:test');
const assert = require('node:assert/strict');
const withoutWindowAccess = require('../kit/core/background/withoutWindowAccess');

test('withoutWindowAccess removes all access names and every recall suffix', () => {
  const env = Object.fromEntries(['MOUSECREW_CONFIG', 'MOUSECREW_TOKEN', 'MOUSECREW_URL', 'PI_MCP_CONFIG_MODE',
    'MOUSECREW_RECALL_RUNTIME', 'MOUSECREW_RECALL_HOME', 'MOUSECREW_RECALL_ANYTHING'].map(name => [name, 'present']));
  assert.equal(Object.keys(env).length, 7);
  assert.deepEqual(withoutWindowAccess(env), {});
});

test('withoutWindowAccess matches names case-insensitively', () => {
  const env = { mousecrew_token: 'present', Mousecrew_Recall_Home: 'present', pi_mcp_config_mode: 'present',
    MouseCrew_Config: 'present', mousecrew_url: 'present' };
  assert.equal(Object.keys(env).length, 5);
  assert.deepEqual(withoutWindowAccess(env), {});
});

test('withoutWindowAccess retains similar names and values unchanged', () => {
  const env = { MOUSECREW_TOKENS: 'tokens', MY_MOUSECREW_TOKEN: 'mine', MOUSECREW_RECALL: 'recall',
    MOUSECREW_GROUP_FILE: 'group', PATH: 'path', EMPTY: '', NUMBER: 12 };
  assert.deepEqual(withoutWindowAccess(env), env);
});

test('withoutWindowAccess leaves process.env untouched and returns a distinct object', t => {
  const names = ['MOUSECREW_CONFIG', 'MOUSECREW_TOKEN', 'MOUSECREW_URL', 'PI_MCP_CONFIG_MODE', 'MOUSECREW_RECALL_ANYTHING'];
  const before = names.map(name => [name, process.env[name]]);
  t.after(() => { for (const [name, value] of before) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  } });
  for (const name of names) process.env[name] = 'sentinel';
  const result = withoutWindowAccess(process.env);
  assert.notEqual(result, process.env);
  for (const name of names) {
    assert.equal(process.env[name], 'sentinel');
    assert.equal(Object.hasOwn(result, name), false);
  }
});

test('withoutWindowAccess rejects non-object inputs without disclosing them', () => {
  for (const env of [null, undefined, 'PRIVATE_NAME=private-value']) {
    assert.throws(() => withoutWindowAccess(env), error => {
      assert.ok(error instanceof TypeError);
      assert.equal(error.message, 'environment must be an object');
      return true;
    });
  }
});
