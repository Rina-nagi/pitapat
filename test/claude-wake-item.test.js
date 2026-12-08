'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const wakeItem = require('../kit/claude/wakeItem');
const ClaudeRunner = require('../src/lib/runners/claude');
const assertPrivateFile = require('./assert-private-file');
const { shellSync } = require('./agent-shell');

const SCRIPT = path.resolve(__dirname, '../kit/claude/wakeItem.js');
const TAG = '__MOUSECREW_CLAUDE_WAKE_HOOK_V1__';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-wake-item-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, state: path.join(root, 'state') };
}

function runItem(item, state, index, total, sessionId) {
  return spawnSync(process.execPath, [
    SCRIPT, JSON.stringify(item), state, String(index), String(total), TAG,
  ], {
    input: JSON.stringify({ session_id: sessionId, source: 'startup' }),
    encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
  });
}

function assertSucceeded(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(TAG));
}

test('Claude wake items deliver once per session, complete independently, and keep separate markers', (t) => {
  const { root, state } = fixture(t);
  const identity = path.join(root, 'identity.md');
  const memory = path.join(root, 'memory.md');
  fs.writeFileSync(identity, 'IDENTITY\n');
  fs.writeFileSync(memory, 'MEMORY\n');
  const items = [
    { name: '身份', mode: 'file', path: identity, maxBytes: 9000 },
    { name: '记忆', mode: 'file', path: memory, maxBytes: 9000 },
  ];

  const first = runItem(items[0], state, 0, 2, 'session-a');
  assertSucceeded(first);
  assert.match(first.stdout, /^第 1 项 · 身份\n/);
  assert.match(first.stdout, /IDENTITY/);
  assert.equal(fs.existsSync(path.join(state, 'claude-complete', 'c2Vzc2lvbi1h.done')), false);

  const repeated = runItem(items[0], state, 0, 2, 'session-a');
  assertSucceeded(repeated);
  assert.equal(repeated.stdout, '');

  const second = runItem(items[1], state, 1, 2, 'session-a');
  assertSucceeded(second);
  assert.match(second.stdout, /^第 2 项 · 记忆\n/);
  assert.match(second.stdout, /MEMORY/);
  assert.equal(fs.existsSync(path.join(state, 'claude-complete', 'c2Vzc2lvbi1h.done')), true);
  for (const marker of [
    path.join(state, 'claude-item-0', 'c2Vzc2lvbi1h.done'),
    path.join(state, 'claude-item-1', 'c2Vzc2lvbi1h.done'),
    path.join(state, 'claude-complete', 'c2Vzc2lvbi1h.done'),
  ]) assertPrivateFile(marker, () => assert.equal(fs.statSync(marker).mode & 0o777, 0o600));

  const afterComplete = runItem({ ...items[0], name: '后来新增' }, state, 2, 3, 'session-a');
  assertSucceeded(afterComplete);
  assert.equal(afterComplete.stdout, '');
  assert.equal(fs.existsSync(path.join(state, 'claude-item-2', 'c2Vzc2lvbi1h.done')), false);

  const nextSession = runItem(items[0], state, 0, 2, 'session-b');
  assertSucceeded(nextSession);
  assert.match(nextSession.stdout, /IDENTITY/);
});

test('Claude wake item records no marker when stdout fails before delivery', async (t) => {
  const { root, state } = fixture(t);
  const source = path.join(root, 'identity.md');
  fs.writeFileSync(source, 'IDENTITY\n');
  const sessionId = 'write-failure-session';
  await assert.rejects(wakeItem({
    args: [JSON.stringify({
      name: 'identity', mode: 'file', path: source, maxBytes: 9000,
    }), state, '0', '1', TAG],
    input: Readable.from([JSON.stringify({ session_id: sessionId, source: 'startup' })]),
    output: { write(_text, callback) { callback(new Error('write failed')); } },
    error: { write() {} },
  }), /write failed/);
  const marker = `${Buffer.from(sessionId).toString('base64url')}.done`;
  assert.equal(fs.existsSync(path.join(state, 'claude-item-0', marker)), false);
  assert.equal(fs.existsSync(path.join(state, 'claude-complete', marker)), false);
});

test('one missing or timed-out Claude wake item does not block another item', (t) => {
  const { root, state } = fixture(t);
  const good = path.join(root, 'good.md');
  fs.writeFileSync(good, 'GOOD\n');
  const missing = runItem({
    name: 'missing', mode: 'file', path: path.join(root, 'missing.md'), maxBytes: 9000,
  }, state, 0, 2, 'missing-session');
  assertSucceeded(missing);
  assert.match(missing.stdout, /MISSING/);
  const delivered = runItem({ name: 'good', mode: 'file', path: good, maxBytes: 9000 },
    state, 1, 2, 'missing-session');
  assertSucceeded(delivered);
  assert.match(delivered.stdout, /GOOD/);

  const timedOut = runItem({
    name: 'slow', mode: 'command',
    command: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
    timeoutMs: 1000, maxBytes: 9000,
  }, state, 0, 2, 'timeout-session');
  assertSucceeded(timedOut);
  assert.match(timedOut.stdout, /timed out after 1000 ms/i);
  const afterTimeout = runItem({ name: 'good', mode: 'file', path: good, maxBytes: 9000 },
    state, 1, 2, 'timeout-session');
  assertSucceeded(afterTimeout);
  assert.match(afterTimeout.stdout, /GOOD/);
});

test('Claude wake item caps configured maxBytes at nine thousand', (t) => {
  const { root, state } = fixture(t);
  const source = path.join(root, 'large.md');
  fs.writeFileSync(source, `PV640HEAD${'x'.repeat(19982)}PV640TAIL`);
  const result = runItem({ name: 'large', mode: 'file', path: source, maxBytes: 50000 },
    state, 0, 1, 'large-session');
  assertSucceeded(result);
  assert.ok(result.stdout.length < 10000, `stdout length ${result.stdout.length}`);
  assert.match(result.stdout, /TRUNCATED/);
  assert.match(result.stdout, /included 9000 bytes/);
  assert.match(result.stdout, /PV640HEAD/);
  assert.doesNotMatch(result.stdout, /PV640TAIL/);
});

test('Claude wake output fits a 256 emoji name and nine-thousand-byte body below the hook limit', (t) => {
  const { root, state } = fixture(t);
  const source = path.join(root, 'emoji.md');
  const body = `PV640HEAD${'x'.repeat(8982)}PV640TAIL`;
  assert.equal(Buffer.byteLength(body), 9000);
  fs.writeFileSync(source, body);
  const result = runItem({ name: '😀'.repeat(256), mode: 'file', path: source, maxBytes: 9000 },
    state, 0, 1, 'emoji-session');
  assertSucceeded(result);
  assert.ok(result.stdout.length < 10000, `stdout length ${result.stdout.length}`);
  assert.match(result.stdout, /PV640HEAD/);
  assert.match(result.stdout, /PV640TAIL/);
  assert.ok(result.stdout.split('\n')[0].endsWith('…'));
});

test('Claude hook shell quoting is inert and worst-case item stdout stays below ten thousand characters', (t) => {
  const { root, state } = fixture(t);
  const marker = path.join(root, 'shell-injection-marker');
  const source = path.join(root, 'source.md');
  fs.writeFileSync(source, 'SAFE\n');
  const name = `身份 '$(touch ${marker})\n仍是名字`;
  const cfg = {
    id: 'quoted', runner: 'claude', workDir: root, claudeHome: path.join(root, 'claude-home'),
    compactKind: 'work', localMcp: false, kimiCu: false,
    wakeItems: [{ name, mode: 'file', path: source, maxBytes: 9000 }],
  };
  const args = new ClaudeRunner(cfg).buildSpawnArgs(null).args;
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  const command = settings.hooks.SessionStart[0].hooks[0].command;
  const quoted = shellSync(command, {
    input: JSON.stringify({ session_id: 'quoted-session', source: 'startup' }),
    encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
  });
  assertSucceeded(quoted);
  assert.match(quoted.stdout, /SAFE/);
  assert.equal(fs.existsSync(marker), false);

  let directory = path.join(root, 'long');
  fs.mkdirSync(directory);
  for (let index = 0; index < 3; index += 1) {
    directory = path.join(directory, String(index).repeat(220));
    fs.mkdirSync(directory);
  }
  const longPath = path.join(directory, 'f'.repeat(220));
  fs.writeFileSync(longPath, 'x'.repeat(9100));
  const worst = runItem({ name: 'worst', mode: 'file', path: longPath, maxBytes: 9000 },
    path.join(root, 'worst-state'), 0, 1, 'worst-session');
  assertSucceeded(worst);
  assert.ok(worst.stdout.length < 10000, `stdout length ${worst.stdout.length}`);
  assert.match(worst.stdout, /TRUNCATED/);
  assert.ok(worst.stdout.includes(longPath), 'the truncation marker keeps the complete source path');
});
