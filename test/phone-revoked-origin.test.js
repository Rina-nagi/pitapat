const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PhoneKeyStore = require('../src/lib/phone-keys');

const PHONE_ORIGIN = 'https://phone.example.test';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fixture(t) {
  const dir = tempDir('phone-revoked-origin-');
  const file = path.join(dir, 'phones.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The ACL reader is a real PowerShell probe on Windows; these tests are about the file's
  // contents, so it answers "private" the same way the other phone tests make it answer.
  const privateFiles = { assert() {}, ensureDirectory() {} };
  const store = () => new PhoneKeyStore({ file, privateFiles });
  return { dir, file, store, privateFiles };
}

function phoneRecord({ id, name = '手机', tokenHash = crypto.randomBytes(32).toString('hex') }) {
  return {
    id, name, createdAt: '2026-11-14T00:00:00.000Z', tokenHash,
    origin: null, homePhoneId: null, subscription: null,
  };
}

async function pairAt(store, origin) {
  const { code } = store.createCode({ origin });
  return store.pair(code, '手机');
}

test('a revoked address is remembered across a restart, but its key is not', async t => {
  const { store } = fixture(t);
  const first = store();
  const { token, phone } = await pairAt(first, PHONE_ORIGIN);
  assert.equal(first.originAllowed(PHONE_ORIGIN), PHONE_ORIGIN);
  assert.equal(first.revoke(phone.id), true);

  const afterRestart = store();
  assert.equal(afterRestart.originAllowed(PHONE_ORIGIN), PHONE_ORIGIN,
    'the phone may open days later and still has to read why it stopped working');
  assert.equal(afterRestart.authenticate(token), null, 'the key itself died with the revocation');
});

test('one address is remembered once no matter how often it is paired and revoked', async t => {
  const { file, store } = fixture(t);
  const keys = store();
  for (let round = 0; round < 2; round += 1) {
    const { phone } = await pairAt(keys, PHONE_ORIGIN);
    assert.equal(keys.revoke(phone.id), true);
  }
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(written.revokedOrigins, [PHONE_ORIGIN]);
  assert.equal(written.version, 1, 'the file keeps its version, so an older backend still reads it');
});

test('a phone paired without an address adds nothing to the remembered list', async t => {
  const { file, store } = fixture(t);
  const keys = store();
  const { phone } = await keys.pair(keys.createCode().code, '手机');
  assert.equal(keys.revoke(phone.id), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).revokedOrigins, []);
});

test('a key file nobody can judge keeps even a remembered address dark', async t => {
  const { file, store, privateFiles } = fixture(t);
  const keys = store();
  const { phone } = await pairAt(keys, PHONE_ORIGIN);
  assert.equal(keys.revoke(phone.id), true);

  if (process.platform === 'win32') {
    privateFiles.assert = () => {
      throw Object.assign(new Error('acl reader timed out'), { code: 'PRIVATE_FILE_UNKNOWN' });
    };
    keys.reload();
    assert.equal(keys.invalidReason, 'file permissions cannot be determined');
    assert.equal(keys.originAllowed(PHONE_ORIGIN), null,
      'a file nobody can judge must forget the addresses it had read too');
    privateFiles.assert = () => {};
  } else {
    fs.chmodSync(file, 0o644);
    keys.reload();
    assert.equal(keys.invalidReason, 'file permissions must be 0600');
    assert.equal(keys.originAllowed(PHONE_ORIGIN), null,
      'a file that stopped being private must forget the addresses it had read too');
    fs.chmodSync(file, 0o600);
  }

  fs.writeFileSync(file, JSON.stringify({ version: 1, phones: [], revokedOrigins: [42] }), { mode: 0o600 });
  const corrupt = store();
  assert.equal(corrupt.invalidReason, 'invalid phone key record');
  assert.equal(corrupt.originAllowed(PHONE_ORIGIN), null);
});

test('a null amid the remembered addresses makes the whole file unusable', async t => {
  const { file, store } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ version: 1, phones: [], revokedOrigins: [null, PHONE_ORIGIN] }), { mode: 0o600 });
  const keys = store();
  assert.equal(keys.invalidReason, 'invalid phone key record');
  assert.equal(keys.originAllowed(PHONE_ORIGIN), null,
    'one unusable entry is enough: no address gets a header out of this file');
});

test('remembered addresses stay out of the phone list and out of push', async t => {
  const { store } = fixture(t);
  const keys = store();
  const { phone } = await pairAt(keys, PHONE_ORIGIN);
  assert.equal(keys.revoke(phone.id), true);

  assert.deepEqual(keys.list(), []);
  assert.deepEqual(keys.listForDesktop(), []);
  assert.deepEqual(keys.pushTargets(), []);
  assert.equal(keys.originAllowed(PHONE_ORIGIN), PHONE_ORIGIN, 'only the allow header knows it');
});

test('a key file written before this column existed still loads', async t => {
  const { file, store } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ version: 1, phones: [phoneRecord({ id: 'phone-old' })] }), { mode: 0o600 });
  const keys = store();
  assert.equal(keys.invalidReason, null);
  assert.equal(keys.list().length, 1);
  assert.equal(keys.originAllowed('https://other.example.test'), null);
});