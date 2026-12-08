'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const RelayHandoffFiles = require('../src/lib/RelayHandoffFiles');

test('unreadable local cuts report a reason and become absent without accepting type-coerced identities', t => {
  const { root } = temporaryRoot(t), file = path.join(root, 'opening.md'), warnings = [];
  const files = new RelayHandoffFiles((level, message) => warnings.push({ level, message }));
  fs.writeFileSync(file, 'LOCAL-HANDOFF');
  const value = { version: 1, mouse: 'mouse-m', scope: 'a'.repeat(32), epoch: 'b'.repeat(32),
    source: { device: null, windowId: 'h1' }, boundary: { sinceId: 7 }, sent: false };
  files.remember(file, value);
  assert.deepEqual(files.read(file), value);
  const member = { ...value, source: { device: 'device-fixture', windowId: 'b1' } };
  files.remember(file, member);
  assert.deepEqual(files.read(file), member);
  const legacy = { ...member, boundary: { sinceId: 7, homeDmId: 'legacy-receipt', windowId: 'mouse-m-b1' } };
  files.remember(file, legacy);
  assert.deepEqual(files.read(file), legacy);
  for (const [field, broken] of [
    ['scope', { ...value, scope: [value.scope] }],
    ['epoch', { ...value, epoch: [value.epoch] }],
    ['mouse', { ...value, mouse: '' }],
    ['device', { ...value, source: { ...value.source, device: [] } }],
    ['window', { ...value, source: { ...value.source, windowId: '' } }],
    ['legacy receipt', { ...legacy, boundary: { ...legacy.boundary, homeDmId: '' } }],
    ['legacy window', { ...legacy, boundary: { ...legacy.boundary, windowId: '' } }],
    ['blank legacy receipt', { ...legacy, boundary: { ...legacy.boundary, homeDmId: ' \t' } }],
    ['blank legacy window', { ...legacy, boundary: { ...legacy.boundary, windowId: ' \t' } }],
  ]) {
    files.remember(file, broken);
    assert.equal(files.read(file), null, `broken ${field} cannot supply a cut`);
  }
  fs.writeFileSync(`${file}.relay.json`, '{PRIVATE-BAD-CUT');
  assert.equal(files.read(file), null);
  assert.equal(fs.readFileSync(`${file}.relay.json`, 'utf8'), '{PRIVATE-BAD-CUT');
  assert.equal(warnings.length, 10);
  assert.ok(warnings.every(row => row.level === 'warn' && /本机交接的切点读不了/.test(row.message)));
  assert.doesNotMatch(JSON.stringify(warnings), /PRIVATE-BAD-CUT/);
  files.forget(file);
  assert.equal(files.read(file), null);
  assert.equal(warnings.length, 10);
});
