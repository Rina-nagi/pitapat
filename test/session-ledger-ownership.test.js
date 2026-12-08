const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');

function makeRuntime() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-session-owner-'));
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    contextLimit: 1000, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const runtime = new AgentRuntime(cfg, { dataDir: dir });
  return { dir, runtime };
}

function strictWrite(runtime) {
  'use strict';
  runtime.sessionId = 'forbidden';
}

function nonStrictWrite(runtime) {
  runtime.sessionMessages = 1;
}

function nonStrictSessionEntryWrite(runtime) {
  runtime.sessions[0].title = 'forbidden';
}

function nonStrictSessionPush(runtime) {
  runtime.sessions.push({});
}

test('session fields reject strict writes outside the ledger', () => {
  const { dir, runtime } = makeRuntime();
  try {
    assert.throws(() => strictWrite(runtime), {
      name: 'TypeError',
      message: 'session field "sessionId" is owned by SessionLedger',
    });
  } finally {
    runtime.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session fields reject non-strict writes outside the ledger', () => {
  const { dir, runtime } = makeRuntime();
  try {
    assert.throws(() => nonStrictWrite(runtime), {
      name: 'TypeError',
      message: 'session field "sessionMessages" is owned by SessionLedger',
    });
  } finally {
    runtime.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime session entries are read-only and cannot alter the archive', () => {
  const { dir, runtime } = makeRuntime();
  try {
    assert.equal(runtime.adoptSession('owned-session', 'Original', 'claude'), true);
    assert.throws(() => nonStrictSessionEntryWrite(runtime), {
      name: 'TypeError',
      message: 'sessions.0 is owned by SessionLedger',
    });
    assert.throws(() => nonStrictSessionPush(runtime), {
      name: 'TypeError',
      message: 'sessions is owned by SessionLedger',
    });
    runtime._saveSession();
    const stored = JSON.parse(fs.readFileSync(runtime.sessionFile, 'utf8'));
    assert.equal(stored.sessions[0].title, 'Original');
    assert.equal(stored.sessions.length, 1);
  } finally {
    runtime.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wash failure follows its session across restart, manual switching, and unspawned status', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-lock-'));
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    contextLimit: 1000, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  try {
    const first = new AgentRuntime(cfg, { dataDir: dir });
    const lockedLocal = first.ensureLocalSession();
    assert.equal(first.markWashFailure({
      reason: 'prewrite_exited', detail: 'EXIT_7', at: '2026-10-23T00:00:00.000Z',
      current: 171_234, limit: 200_000, by: 'tokens',
    }), true);
    assert.equal(first.status().washLocked, true);
    assert.throws(() => { first.washFailure().stage = 'forbidden'; }, {
      name: 'TypeError', message: 'washFailure is owned by SessionLedger',
    });
    first.destroy();

    const unspawned = new AgentManager([cfg], { dataDir: dir });
    assert.equal(unspawned.instances.size, 0);
    assert.equal(unspawned.status().tester.washLocked, true);
    assert.deepEqual(unspawned.status().tester.washFailure, {
      reason: 'prewrite_exited', detail: 'EXIT_7', at: '2026-10-23T00:00:00.000Z',
      current: 171_234, limit: 200_000, by: 'tokens', stage: 'fallback_failed',
      fallbackReason: 'backend_restart',
    });

    const resumed = unspawned.runtime('tester');
    assert.equal(resumed.washFailure().stage, 'fallback_failed');
    assert.equal(resumed.washFailure().fallbackReason, 'backend_restart');
    resumed.newSession();
    assert.notEqual(resumed.localSessionId, lockedLocal);
    assert.equal(resumed.washLocked(), false);
    assert.equal(resumed.switchSession(lockedLocal).ok, true);
    assert.equal(resumed.washLocked(), true, 'switching back restores the session-owned lock');
    unspawned.destroyAll();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orders record into orderIds in arrival order and never touch the title', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-order-names-'));
  const { SessionLedger } = require('../src/lib/session-ledger');
  try {
    const ledger = new SessionLedger({ dataDir: dir, name: 'tester', runner: 'pi' });
    ledger.startNewSession(null);
    ledger.recordOrder('ORD-1');
    ledger.recordOrder('ORD-2');
    ledger.recordOrder('ORD-1');
    const entry = ledger.sessions.at(-1);
    assert.deepEqual(entry.orderIds, ['ORD-1', 'ORD-2'], 'same id records once');
    assert.equal(entry.title, null, 'an order id never becomes the session title');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('order ids survive a save/load round trip', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-order-reload-'));
  const { SessionLedger } = require('../src/lib/session-ledger');
  try {
    const first = new SessionLedger({ dataDir: dir, name: 'tester', runner: 'pi' });
    first.startNewSession(null);
    first.recordOrder('ORD-1');
    first.recordOrder('ORD-2');
    first.save({ todoSessions: [], commands: null }, 'write');

    const reloaded = new SessionLedger({ dataDir: dir, name: 'tester', runner: 'pi' });
    reloaded.load();
    assert.deepEqual(reloaded.sessions.at(-1).orderIds, ['ORD-1', 'ORD-2'],
      'order ids written to the file come back on load');
    reloaded.startNewSession(null);
    reloaded.recordOrder('ORD-1');
    assert.deepEqual(reloaded.sessions.at(-1).orderIds, ['ORD-1'],
      'the same order records again on the next session');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an order touched mid-session records on the session that was open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-order-mid-'));
  const { SessionLedger } = require('../src/lib/session-ledger');
  try {
    const first = new SessionLedger({ dataDir: dir, name: 'tester', runner: 'pi' });
    first.startNewSession(null);
    // ORD-2 arrives second inside the first session.
    first.recordOrder('ORD-1');
    first.recordOrder('ORD-2');
    assert.deepEqual(first.sessions.at(-1).orderIds, ['ORD-1', 'ORD-2']);
    first.save({ todoSessions: [], commands: null }, 'write');

    const reloaded = new SessionLedger({ dataDir: dir, name: 'tester', runner: 'pi' });
    reloaded.load();
    assert.deepEqual(reloaded.sessions.at(-1).orderIds, ['ORD-1', 'ORD-2'],
      'mid-session recordings reload with the entry');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The real delivery chain, end to end: sendBackgroundMessage →
// agent-manager.renameOrder → SessionLedger → session_*.json. rt.send is
// stubbed to act like the real one — ensureLocalSession, then onStart — so
// no runner process is needed, while every write still lands in the file.
function orderNamingRig(dir, runner = 'pi') {
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner, workDir: dir,
    contextLimit: 1000, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const manager = new AgentManager([cfg], { dataDir: dir });
  const rt = manager.runtime('tester');
  rt.send = (message, opts = {}) => {
    opts.onStart?.(rt.ensureLocalSession());
    return Promise.resolve({ text: '' });
  };
  const deliver = (message, orderRefs) =>
    manager.sendBackgroundMessage('tester', message, { showReply: true, orderRefs });
  return { manager, rt, cfg, deliver };
}

test('orders delivered to a side window record on its session and survive restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-side-order-'));
  try {
    const first = orderNamingRig(dir);
    await first.deliver('开会话', ['ORD-1']);
    await first.deliver('另一张单', ['ORD-2']);
    const sessions1 = first.rt.sessions.map(s => ({ title: s.title, orderIds: s.orderIds }));
    assert.equal(sessions1.length, 1);
    assert.equal(sessions1[0].title, null, 'the order id never becomes the title');
    assert.deepEqual(sessions1[0].orderIds, ['ORD-1', 'ORD-2']);
    await first.manager.destroyAll();

    const reloaded = orderNamingRig(dir);
    const sessions2 = reloaded.rt.sessions.map(s => ({ title: s.title, orderIds: s.orderIds }));
    assert.deepEqual(sessions2, sessions1, 'the session file keeps the order ids across restart');
    await reloaded.manager.destroyAll();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh resume for the same order records again on the new session', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-side-resume-'));
  try {
    const first = orderNamingRig(dir);
    await first.deliver('开会话', ['ORD-1']);
    first.rt.newSession();
    await first.deliver('接回开会话', ['ORD-1']);
    await first.deliver('开窗但没单', []);
    const sessions = first.rt.sessions.map(s => s.orderIds);
    assert.deepEqual(sessions, [['ORD-1'], ['ORD-1']]);
    assert.equal(first.rt.sessions.every(s => s.title === null), true,
      'no session takes an order id as its title');
    await first.manager.destroyAll();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 主窗接过的单走 orderRecordIds 记进会话索引——同一份 orderIds，
// 但标题不动（记单不是改名）。同一张单重复递不记两次。
test('orderRecordIds records orders on the session without naming it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-order-record-'));
  try {
    const rig = orderNamingRig(dir);
    await rig.manager.sendBackgroundMessage('tester', '递进来的单', {
      showReply: true, orderRecordIds: ['APP-9'],
    });
    await rig.manager.sendBackgroundMessage('tester', '又来一张', {
      showReply: true, orderRecordIds: ['APP-10'],
    });
    await rig.manager.sendBackgroundMessage('tester', '同一单再来一遍', {
      showReply: true, orderRecordIds: ['APP-9'],
    });
    const entry = rig.rt.sessions[0];
    assert.deepEqual(entry.orderIds, ['APP-9', 'APP-10']);
    assert.notEqual(entry.title, 'APP-9 / APP-10', '记单不改标题');
    await rig.manager.destroyAll();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 写成交接并被换窗用上以后，交接文件和「## 标题」落到结束的那段上——
// recordSessionHandoff 按 localSessionId 找条目，新会话换定了才调。
test('recordSessionHandoff lands on the ended session and survives a reload', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-handoff-record-'));
  try {
    const first = orderNamingRig(dir);
    await first.deliver('让会话起来', ['ORD-1']);
    const ended = first.rt.localSessionId;
    assert.ok(ended, '会话已经起了一段');
    first.rt.newSession();
    const file = path.join(dir, 'handoff.md');
    fs.writeFileSync(file, '## 标题\n换窗的事\n\n## 正在做\n正文\n');
    assert.equal(first.rt._sessionLedger.recordSessionHandoff(ended, file, ['换窗的事']), true);
    first.rt._saveSession();
    const sessions = first.rt.sessions;
    const endedEntry = sessions.find(item => item.localSessionId === ended);
    assert.equal(endedEntry.handoffFile, file);
    assert.deepEqual(endedEntry.titleParts, ['换窗的事']);
    assert.equal(sessions.find(item => item.localSessionId !== ended).handoffFile, undefined);
    // 没换定的调用（对着当前段记）——找不存在的 id 记不上
    assert.equal(first.rt._sessionLedger.recordSessionHandoff('never-was', file, ['x']), false);
    await first.manager.destroyAll();

    const reloaded = orderNamingRig(dir);
    const kept = reloaded.rt.sessions.find(item => item.localSessionId === ended);
    assert.equal(kept.handoffFile, file);
    assert.deepEqual(kept.titleParts, ['换窗的事']);
    assert.equal(kept.handoffTitleFromParts, undefined);
    assert.equal(reloaded.rt._sessionLedger.recordSessionHandoff(ended, file, [], true), true);
    reloaded.rt._saveSession();
    await reloaded.manager.destroyAll();

    const mixed = orderNamingRig(dir);
    const mixedEntry = mixed.rt.sessions.find(item => item.localSessionId === ended);
    assert.equal(mixedEntry.handoffFile, file);
    assert.equal(mixedEntry.handoffTitleFromParts, true);
    assert.equal(mixedEntry.titleParts, undefined);
    await mixed.manager.destroyAll();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
