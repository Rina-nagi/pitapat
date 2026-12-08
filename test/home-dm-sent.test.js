'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HomeDmSent = require('../src/lib/HomeDmSent');
const assertPrivateFile = require('./assert-private-file');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-dm-sent-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const logs = [];
  const say = (...args) => logs.push(args);
  const windows = ['main', 'side'].map(id => ({ id, workspaceIdentity: { id: 'mouse' } }));
  return { directory, logs, say, windows, file: path.join(directory, 'home-dm-sent.json') };
}

test('a successful DM record persists only window and time, survives rebuilding, and newest send wins', t => {
  const h = fixture(t);
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const sent = new HomeDmSent(h.directory, h.say);
  assert.deepEqual(sent.record('mouse', 'side'), { ok: true, recorded: true });
  assert.equal(sent.windowFor(h.windows).id, 'side');
  assert.equal(new HomeDmSent(h.directory, h.say).windowFor(h.windows).id, 'side');
  assertPrivateFile(h.file, () => assert.equal(fs.statSync(h.file).mode & 0o777, 0o600));
  assert.deepEqual(JSON.parse(fs.readFileSync(h.file, 'utf8')), {
    mouse: { windowId: 'side', sentAt: now },
  });
  now += 1;
  sent.record('mouse', 'main');
  assert.equal(new HomeDmSent(h.directory, h.say).windowFor(h.windows).id, 'main');
  assert.deepEqual(h.logs, []);
});

test('the DM sender record is valid at exactly twelve hours, expired after, and never selects a missing window', t => {
  const h = fixture(t);
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const sent = new HomeDmSent(h.directory, h.say);
  assert.equal(sent.windowFor(h.windows), null);
  sent.record('mouse', 'side');
  now += 12 * 60 * 60 * 1000;
  assert.equal(sent.windowFor(h.windows).id, 'side');
  assert.equal(sent.windowFor(h.windows.filter(window => window.id !== 'side')), null);
  now += 1;
  assert.equal(sent.windowFor(h.windows), null);
});

for (const contents of ['not JSON private-text-fixture', JSON.stringify({ mouse: {
  windowId: 'side', sentAt: 1, content: 'private-text-fixture',
} })]) {
  test(`unreadable DM sender state falls back without throwing: ${contents.startsWith('{') ? 'shape' : 'syntax'}`, t => {
    const h = fixture(t);
    fs.writeFileSync(h.file, contents, { mode: 0o600 });
    const sent = new HomeDmSent(h.directory, h.say);
    assert.equal(sent.windowFor(h.windows), null);
    assert.equal(h.logs.length, 1);
    assert.equal(JSON.stringify(h.logs).includes('private-text-fixture'), false);
    assert.equal(sent.record('mouse', 'main').recorded, true);
    assert.equal(new HomeDmSent(h.directory, h.say).windowFor(h.windows).id, 'main');
  });
}

test('a failed record write does not turn an already successful send into a thrown failure', t => {
  const h = fixture(t);
  const sent = new HomeDmSent(h.directory, h.say);
  fs.mkdirSync(h.file);
  assert.deepEqual(sent.record('mouse', 'side'), { ok: true, recorded: false, reason: 'write_failed' });
  assert.equal(sent.windowFor(h.windows), null);
  assert.equal(h.logs.length, 1);
  assert.deepEqual(fs.readdirSync(h.directory), ['home-dm-sent.json']);
});

test('stopping the record owner prevents a late send callback from writing or logging after shutdown', t => {
  const h = fixture(t);
  const sent = new HomeDmSent(h.directory, h.say);
  sent.stop();
  assert.deepEqual(sent.record('mouse', 'side'), { ok: true, recorded: false, reason: 'bridge_stopped' });
  assert.equal(fs.existsSync(h.file), false);
  assert.deepEqual(h.logs, []);
});
