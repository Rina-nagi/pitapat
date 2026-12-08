'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DmAttachments = require('../src/lib/dm-attachments');

test('captures, deletes and restores managed attachment bytes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-attachments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const attachments = new DmAttachments(root, 'window');
  const data = Buffer.from('attachment proof').toString('base64');
  const saved = attachments.save([{ name: 'proof.txt', type: 'text/plain', data }]);
  const captured = attachments.capture(saved.records);
  assert.deepEqual(captured.map(item => ({ name: item.name, type: item.type, data: item.bytes.toString('base64') })),
    [{ name: 'proof.txt', type: 'text/plain', data }]);
  attachments.deleteCaptured(captured);
  assert.equal(fs.existsSync(saved.records[0].path), false);
  attachments.restoreCaptured(captured);
  assert.equal(fs.readFileSync(saved.records[0].path, 'utf8'), 'attachment proof');
});

test('does not capture a missing file or delete outside the managed directory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-attachments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const attachments = new DmAttachments(root, 'window');
  const saved = attachments.save([{ name: 'a.txt', type: 'text/plain', data: 'YQ==' }]);
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'outside');
  assert.throws(() => attachments.capture([{ path: outside }]));
  fs.unlinkSync(saved.records[0].path);
  assert.throws(() => attachments.capture(saved.records));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
});
