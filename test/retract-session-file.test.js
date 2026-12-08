'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RetractSessionFile = require('../src/lib/retract-session-file');

test('cuts the same session at the preceding entry and restores original bytes on failure', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const lines = [{ type: 'session', id: 'session' }, { type: 'message', id: 'first', parentId: null },
    { type: 'message', id: 'second', parentId: 'first' }];
  const bytes = Buffer.from(lines.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(file, bytes);
  const transaction = new RetractSessionFile(file, 'pi', { sessionId: 'session', entryId: 'first' });
  transaction.apply();
  assert.deepEqual(fs.readFileSync(file), Buffer.from(lines.slice(0, 2).map(row => JSON.stringify(row)).join('\n') + '\n'));
  transaction.restore();
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(root), ['session.jsonl']);
});
