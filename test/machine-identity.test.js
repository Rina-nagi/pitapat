const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MachineIdentity = require('../src/lib/machine-identity');

const FIXED = '123e4567-e89b-42d3-a456-426614174000';

test('machine identity is created once and read back unchanged', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-machine-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let generated = 0;
  const identity = new MachineIdentity({ directory, idFactory: () => {
    generated += 1;
    return FIXED;
  } });

  assert.equal(identity.read(), FIXED);
  assert.equal(identity.read(), FIXED);
  assert.equal(generated, 1);
  assert.equal(fs.readFileSync(path.join(directory, 'machine-id'), 'utf8'), `${FIXED}\n`);
});

test('a corrupt machine identity fails without replacing the file', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-machine-bad-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'machine-id');
  fs.writeFileSync(file, 'broken\n');
  const identity = new MachineIdentity({ directory, idFactory: () => FIXED });

  assert.throws(() => identity.read(), error => (
    error.code === 'machine_identity_unavailable' && error.statusCode === 500
  ));
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken\n');
});
