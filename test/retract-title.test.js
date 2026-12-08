'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionLedger } = require('../src/lib/session-ledger');

test('clears only a title sourced from a removed message and lets the next message title it', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-title-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = new SessionLedger({ dataDir: root, name: 'window', runner: 'pi', say() {} });
  ledger.ensureLocalSession();
  ledger.setPendingTitle('first', 17);
  ledger.registerCliSession('session', { firstMessage: 'first', hasFirstMessage: true });
  assert.equal(ledger.currentEntry().titleMessageId, 17);
  assert.equal(ledger.clearRetractedTitle([18]), false);
  assert.equal(ledger.currentEntry().title, 'first');
  assert.equal(ledger.clearRetractedTitle([17]), true);
  assert.equal(ledger.currentEntry().title, null);
  assert.equal(ledger._untitledNewSessionId, 'session');
  ledger.save({ todoSessions: {}, commands: null }, 'write');
  const restored = new SessionLedger({ dataDir: root, name: 'window', runner: 'pi', say() {} });
  restored.load();
  assert.equal(restored._untitledNewSessionId, 'session');
  assert.equal(restored.setCurrentTitle('next', { messageId: 19 }), true);
  assert.equal(restored.currentEntry().title, 'next');
  assert.equal(restored.currentEntry().titleMessageId, 19);
});

test('a preexisting thread title is not attributed to a queued message', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-thread-title-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = new SessionLedger({ dataDir: root, name: 'window', runner: 'pi', say() {} });
  ledger.ensureLocalSession();
  ledger.setCurrentTitle('thread', { clip: false });
  ledger.setPendingTitle('first', 17);
  ledger.registerCliSession('session', { firstMessage: 'first', hasFirstMessage: true });
  assert.equal(ledger.clearRetractedTitle([17]), false);
  assert.equal(ledger.currentEntry().title, 'thread');
});
