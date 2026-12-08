'use strict';
require('./clean-caller-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const ClaudeWashReminder = require('../src/lib/claude-wash-reminder');
const { createFakeProcess } = require('./fixtures/pi-fixture');

const flush = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, runner = 'claude', enabled = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-reminder-runtime-'));
  const cfg = normalizeAgent({ id: 'window', runner, transport: 'local', workDir: root,
    model: 'sonnet[1m]', localMcp: false, kimiCu: false, claudeHome: path.join(root, 'claude-home'),
    autoWash: { enabled, by: 'tokens', limit: 1000 },
    ...(runner === 'pi' ? { pi: { provider: 'fixture', model: 'fixture',
      sessionDir: path.join(root, 'pi-sessions'), command: [process.execPath], extensions: [], args: [] } } : {}),
  });
  const procs = [];
  const manager = new AgentManager([cfg], { dataDir: root, spawn() {
    const proc = createFakeProcess(); procs.push(proc); return proc;
  } });
  const rt = manager.runtime('window');
  t.after(async () => {
    manager.instances.delete('window');
    await rt.destroy();
    for (const prewrite of manager._handoffPrewrites.values()) prewrite.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const turn = rt.send('work');
  turn.catch(() => {});
  if (runner === 'claude') procs[0].say({ type: 'system', subtype: 'init', session_id: 'session-a' });
  else procs[0].say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'session-a', isStreaming: false } });
  const file = ClaudeWashReminder.file(root, 'window');
  const schedule = async () => { manager._scheduleAutoWash('window', rt); await flush(); };
  const usage = async tokens => {
    if (runner === 'claude') {
      procs[0].say({ type: 'stream_event', session_id: 'session-a', event: { type: 'message_start',
        message: { model: 'sonnet[1m]', usage: { input_tokens: tokens, output_tokens: 0 } } } });
      procs[0].say({ type: 'stream_event', session_id: 'session-a', event: { type: 'message_stop' } });
      procs[0].say({ type: 'assistant', session_id: 'session-a', message: {
        model: 'sonnet[1m]', usage: { input_tokens: tokens }, content: [{ type: 'text', text: 'working' }],
      } });
    } else rt._handleSignal({ type: 'context', tokens, final: true });
    await flush();
  };
  await usage(1500);
  return { rt, manager, file, root, procs, turn, schedule, usage,
    marker: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('a workspace with a plain-file .mousecrew constructs and begins a session change without throwing', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-reminder-nondirectory-'));
  fs.writeFileSync(path.join(root, '.mousecrew'), 'leave untouched');
  const cfg = normalizeAgent({ id: 'window', runner: 'claude', transport: 'local', workDir: root });
  const manager = new AgentManager([cfg], { dataDir: root });
  t.after(async () => { await manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const rt = manager.runtime('window');
  const token = rt.beginSessionChange();
  assert.ok(token);
  assert.equal(rt._sessionChangeLock.active(), true);
  rt.endSessionChange(token);
  assert.equal(fs.readFileSync(path.join(root, '.mousecrew'), 'utf8'), 'leave untouched');
});

test('positive interim Claude usage updates memory without a separate write and stop persists final-only measurements', async t => {
  const made = await fixture(t);
  made.rt._handleSignal({ type: 'context', tokens: 1500, window: 1000000, sessionBytes: 2048, final: true });
  await made.rt._sessionLedger.flush();
  const before = JSON.parse(fs.readFileSync(path.join(made.root, 'session_window.json'), 'utf8'));
  const events = [];
  made.manager.on('context', event => events.push(event));
  await made.usage(1700);
  assert.deepEqual(events.map(event => [event.tokens, event.window, event.sessionBytes]), [[1700, 1000000, 2048]]);
  await made.rt._sessionLedger.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(made.root, 'session_window.json'), 'utf8')), before);
  made.rt._handleSignal({ type: 'context', tokens: 0, window: 2, sessionBytes: 3 });
  made.rt._handleSignal({ type: 'context', window: 2, sessionBytes: 3 });
  assert.equal(events.length, 1);
  assert.equal(made.rt.status().context.window, 1000000);
  assert.equal(made.rt.status().context.sessionBytes, 2048);
  assert.equal(made.rt.stop(), true);
  const stored = JSON.parse(fs.readFileSync(path.join(made.root, 'session_window.json'), 'utf8'));
  assert.equal(stored.contextTokens, 1700);
  assert.equal(stored.contextWindow, 1000000);
  assert.equal(stored.sessionBytes, 2048);
});

test('the manager writes the current session marker at the shared wash boundary without stopping Claude', async t => {
  const made = await fixture(t);
  assert.deepEqual(made.marker(), { session: 'session-a' });
  const job = made.rt.currentJob;
  await made.schedule();
  assert.deepEqual(made.marker(), { session: 'session-a' });
  assert.equal(made.rt.state, 'busy');
  assert.equal(made.rt.currentJob, job);
  assert.equal(made.rt.washStopPending(), false);
  assert.equal(made.procs.length, 1);
});

for (const [name, change, restore] of [
  ['raising and lowering the line', rt => { rt.cfg.autoWash.limit = 2000; }, rt => { rt.cfg.autoWash.limit = 1000; }],
  ['disabling and re-enabling auto-wash', rt => { rt.cfg.autoWash.enabled = false; }, rt => { rt.cfg.autoWash.enabled = true; }],
]) {
  test(`${name} reconciles the file on the next schedule without restarting`, async t => {
    const made = await fixture(t);
    assert.deepEqual(made.marker(), { session: 'session-a' });
    change(made.rt);
    await made.schedule();
    assert.equal(fs.existsSync(made.file), false);
    restore(made.rt);
    await made.schedule();
    assert.deepEqual(made.marker(), { session: 'session-a' });
    assert.equal(made.procs.length, 1);
  });
}

test('claiming the session automatic attempt removes the reminder after unlocking', async t => {
  const made = await fixture(t);
  assert.deepEqual(made.marker(), { session: 'session-a' });
  await made.usage(500);
  made.procs[0].say({ type: 'result', session_id: 'session-a', result: 'done' });
  await made.turn;
  const token = made.rt.beginSessionChange();
  assert.ok(token);
  assert.deepEqual(made.rt.claimAutoWash(token), { ok: true });
  await made.usage(1500);
  made.rt.endSessionChange(token);
  await made.schedule();
  const stored = JSON.parse(fs.readFileSync(path.join(made.root, 'session_window.json'), 'utf8'));
  assert.equal(stored.sessions.find(row => row.sessionId === 'session-a').autoWashAttempted, true);
  assert.equal(fs.existsSync(made.file), false);
});

test('a fresh session whose usage has not returned never inherits the old marker', async t => {
  const made = await fixture(t);
  assert.deepEqual(made.marker(), { session: 'session-a' });
  await made.usage(500);
  made.procs[0].say({ type: 'result', session_id: 'session-a', result: 'done' });
  await made.turn;
  const token = made.rt.beginSessionChange();
  assert.ok(token);
  assert.ok(made.rt.newSession(token).previous);
  made.rt.endSessionChange(token);
  await made.schedule();
  assert.equal(made.rt.status().context.tokens, null);
  assert.equal(fs.existsSync(made.file), false);
});

test('a window that has never enabled auto-wash has no marker', async t => {
  const made = await fixture(t, 'claude', false);
  assert.equal(fs.existsSync(made.file), false);
  made.rt.cfg.autoWash.enabled = true;
  await made.schedule();
  assert.deepEqual(made.marker(), { session: 'session-a' });
  made.rt.cfg.autoWash.enabled = false;
  await made.schedule();
  assert.equal(fs.existsSync(made.file), false);
});

test('stopping a process clears its reminder and a stopped-state schedule cannot recreate it', async t => {
  const made = await fixture(t);
  assert.deepEqual(made.marker(), { session: 'session-a' });
  made.rt.stop();
  assert.equal(fs.existsSync(made.file), false);
  await made.schedule();
  assert.equal(made.rt.proc, null);
  assert.equal(fs.existsSync(made.file), false);
});

test('a failed-wash lock retains the reminder even with auto-wash off, and replacing the failed session clears it', async t => {
  const made = await fixture(t);
  assert.deepEqual(made.marker(), { session: 'session-a' });
  assert.equal(made.rt.markWashFailure({ reason: 'prewrite_exited',
    at: new Date().toISOString(), current: 1500, limit: 1000, by: 'tokens' }), true);
  made.rt.cfg.autoWash.enabled = false;
  await made.schedule();
  assert.equal(made.rt.washLocked(), true);
  assert.deepEqual(made.marker(), { session: 'session-a' });
  made.rt.newSession();
  await made.schedule();
  assert.equal(made.rt.washLocked(), false);
  assert.equal(fs.existsSync(made.file), false);
});

test('Pi never creates a Claude reminder at the same over-line usage', async t => {
  const control = await fixture(t);
  assert.deepEqual(control.marker(), { session: 'session-a' });
  const made = await fixture(t, 'pi');
  assert.equal(made.rt.status().context.tokens, 1500);
  assert.equal(fs.existsSync(made.file), false);
});
