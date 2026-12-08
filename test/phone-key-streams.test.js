// The phone key store is the one authority on which live streams stay: the truth table for a
// phone the file no longer has, a file nobody can judge, and a revoke whose write half-landed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

const PhoneKeyStore = require('../src/lib/phone-keys');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A live stream as PhoneKeyStore sees it: tracked through trackConnection, closed through destroy.
function stream() {
  const response = new EventEmitter();
  response.closed = false;
  response.destroy = () => {
    response.closed = true;
    response.emit('close');
  };
  return response;
}

function setup(t, options = {}) {
  const dir = tempDir('phone-key-streams-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'phones.json');
  const store = new PhoneKeyStore({ file, ...options });
  const a = store.pair(store.createCode().code, 'A');
  const b = store.pair(store.createCode().code, 'B');
  const aStream = stream(), bStream = stream();
  store.trackConnection(a.phone.id, aStream);
  store.trackConnection(b.phone.id, bStream);
  return { dir, file, store, a, b, aStream, bStream };
}

test('revoking a phone closes its stream and leaves the other one alone', t => {
  const { store, a, b, aStream, bStream } = setup(t);
  assert.equal(store.revoke(a.phone.id), true);
  assert.equal(aStream.closed, true);
  assert.equal(bStream.closed, false);
  assert.deepEqual(store.list().map(phone => phone.id), [b.phone.id]);

  const other = new PhoneKeyStore({ file: store.file });
  assert.equal(other.authenticate(a.token), null);
  assert.equal(other.authenticate(b.token).id, b.phone.id);
});

test('a revoke that fails before the rename keeps the key and the stream, and can be retried', t => {
  const { store, a, b, aStream, bStream } = setup(t);
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('forced flush failure'), { code: 'EIO' }); });
  assert.throws(() => store.revoke(a.phone.id), { code: 'EIO' });
  t.mock.restoreAll();

  assert.equal(store.authenticate(a.token).id, a.phone.id);
  assert.equal(bStream.closed, false);
  assert.equal(store.revoke(a.phone.id), true);
  assert.equal(aStream.closed, true);
  assert.equal(bStream.closed, false);
});

test('a revoke that fails after the rename throws with the stream already closed', t => {
  const { store, a, b, aStream, bStream } = setup(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    throw Object.assign(new Error('forced failure after the rename'), { code: 'EIO' });
  });
  assert.throws(() => store.revoke(a.phone.id), { code: 'EIO' });

  assert.equal(aStream.closed, true);
  assert.equal(bStream.closed, false);
  assert.equal(store.authenticate(a.token), null);
  assert.equal(store.revoke(a.phone.id), false);
  assert.equal(aStream.closed, true);
  assert.equal(bStream.closed, false);
});

test('a stream stops when a reload no longer lists its phone', t => {
  const { store, a, b, aStream, bStream } = setup(t);
  const elsewhere = new PhoneKeyStore({ file: store.file });
  assert.equal(elsewhere.revoke(a.phone.id), true);

  assert.deepEqual(store.list().map(phone => phone.id), [b.phone.id]);
  assert.equal(aStream.closed, true);
  assert.equal(bStream.closed, false);
});

test('a key file that is gone closes every stream', t => {
  const { file, store, aStream, bStream } = setup(t);
  fs.rmSync(file);
  assert.equal(store.authenticate('any-token'), null);
  assert.equal(aStream.closed, true);
  assert.equal(bStream.closed, true);
});

test('a key file that cannot be read closes every stream', t => {
  const { store, aStream, bStream } = setup(t);
  t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('forced read failure'), { code: 'EIO' }); });
  assert.equal(store.list().length, 0);
  assert.match(store.invalidReason, /cannot be read/);
  assert.equal(aStream.closed, true);
  assert.equal(bStream.closed, true);
});

test('a key file judged not private closes every stream', {
  skip: process.platform === 'win32' ? '0600 is a POSIX rule; win32 judges ACLs instead' : false,
}, t => {
  const { file, store, aStream, bStream } = setup(t);
  fs.chmodSync(file, 0o640);
  assert.equal(store.list().length, 0);
  assert.equal(store.invalidReason, 'file permissions must be 0600');
  assert.equal(aStream.closed, true);
  assert.equal(bStream.closed, true);
});

test('a key file whose permissions cannot be judged closes every stream', {
  skip: process.platform !== 'win32' && 'only win32 asks the shared ACL reader',
}, t => {
  const dir = tempDir('phone-key-streams-unknown-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'phones.json');
  const privateFiles = {
    assert() {},
    ensureDirectory() {},
  };
  const store = new PhoneKeyStore({ file, privateFiles });
  store.pair(store.createCode().code, 'A');
  const aStream = stream();
  store.trackConnection(store.list()[0].id, aStream);

  privateFiles.assert = () => { throw Object.assign(new Error('acl reader timed out'), { code: 'PRIVATE_FILE_UNKNOWN' }); };
  assert.equal(store.list().length, 0);
  assert.equal(store.invalidReason, 'file permissions cannot be determined');
  assert.equal(aStream.closed, true);
});