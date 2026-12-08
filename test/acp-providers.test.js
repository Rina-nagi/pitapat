const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { ACP_PROVIDERS } = require('../kit/acp-providers.mjs');
const ACP_LOGINS = require('../src/lib/acp-providers');
const LoginService = require('../src/lib/LoginService');

const root = path.join(__dirname, '..');
const assembly = path.join(__dirname, 'fixtures', 'acp-providers-fake-assembly.cjs');

test('the kit and backend ACP tables name exactly the same families', () => {
  assert.deepEqual(Object.keys(ACP_LOGINS).sort(), Object.keys(ACP_PROVIDERS).sort());
});

test('every registered ACP family has a runtime', () => {
  for (const family of Object.values(ACP_LOGINS)) assert.ok(family.runtime);
});

test('an injected fake ACP family drives listing, models, errors, visible text and launch fields through the real entries without editing generic code', () => {
  // The assembly fixture substitutes both description tables with a fake family,
  // then exercises createLoginService / LoginService / providerRunner /
  // launchPreview / effortLevels / login-text through their real production paths.
  // It has to run as its own process so the module-substitution hooks stay isolated.
  const output = execFileSync(process.execPath, [assembly], { cwd: root, encoding: 'utf8' });
  assert.match(output, /(^|\n)OK(\n|$)/);
});

test('the injected-owner validation still rejects a missing table', () => {
  assert.throws(() => new LoginService({
    pi: {}, claude: {}, connection: () => null, fetchImpl: async () => null,
  }), /ACP login owners are required/);
  assert.throws(() => new LoginService({
    pi: {}, claude: {}, acp: { '': {} }, connection: () => null, fetchImpl: async () => null,
  }), /ACP login owners are required/);
});
