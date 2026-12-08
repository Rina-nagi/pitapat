'use strict';
require('./clean-caller-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ClaudeWashReminder = require('../src/lib/claude-wash-reminder');
const ClaudeWashReminderHook = require('../src/lib/runners/claude-wash-reminder-hook');
const ClaudeRunner = require('../src/lib/runners/claude');
const { SessionChangeLock } = require('../src/lib/session-change-lock');
const { normalizeAgent } = require('../src/config');
const { shellSync, skip } = require('./agent-shell');

const SCRIPT = path.resolve(__dirname, '../kit/claude/washReminder.js');
const REMINDER = '【App 的提醒，不是她说的话，也不是出错】这扇窗过了换窗线：做完手上这一步就收尾回复，别再开新的活；在哪停你自己挑个干净的地方，别停在半截上（比如提交了还没推）。这一轮说完、窗口空下来，App 就换新会话，新会话会照交接接着做。有后台任务在跑的：还要的就等它跑完，不要的现在停掉。';
const event = { cwd: '/fixture', session_id: 'session-a', transcript_path: '/not-read.jsonl',
  tool_name: 'Read', tool_input: { file_path: 'fixture.md' }, tool_response: 'ok',
  tool_use_id: 'tool-1', hook_event_name: 'PostToolUse', permission_mode: 'default',
  prompt_id: 'prompt-1', duration_ms: 1, effort: 'high' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude 提醒 ' path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = new ClaudeWashReminder(root, 'window');
  marker.reconcile('session-a');
  return { root, marker };
}

function run(file, input = JSON.stringify(event)) {
  return spawnSync(process.execPath, [SCRIPT, file], {
    input, encoding: 'utf8', timeout: 5000,
  });
}

function check(result, expected) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, expected ? JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PostToolUse', additionalContext: REMINDER,
  } }) : '');
}

test('main-thread tool completions receive the exact reminder repeatedly, without stopping the turn', t => {
  const { marker } = fixture(t);
  check(run(marker.file), true);
  check(run(marker.file), true);
});

for (const [name, change, input] of [
  ['another session', marker => marker.reconcile('session-b')],
  ['missing marker', marker => marker.clear()],
  ['corrupt marker', marker => fs.writeFileSync(marker.file, '{broken')],
  ['invalid stdin', () => {}, '{broken'],
  ['subagent tool', () => {}, JSON.stringify({ ...event, agent_id: 'agent-1' })],
]) {
  test(`${name} silently exits zero after a known-positive control`, t => {
    const { marker } = fixture(t);
    check(run(marker.file), true);
    change(marker);
    check(run(marker.file, input), false);
  });
}

test('a marker read failure does not fail or block the tool', t => {
  const { marker, root } = fixture(t);
  check(run(marker.file), true);
  check(run(root), false);
});

test('constructing a window leaves disk untouched, then reconciliation and release clear previous reminders', t => {
  const { root, marker } = fixture(t);
  check(run(marker.file), true);
  const lock = new SessionChangeLock({ workDir: root, id: 'window', runner: 'claude' });
  check(run(marker.file), true);
  lock.armWashLine({ tokens: null, sessionId: 'session-a', reminderDue: false });
  check(run(marker.file), false);
  lock.armWashLine({ tokens: null, sessionId: 'session-a', reminderDue: true });
  check(run(marker.file), true);
  lock.releaseWashStop();
  check(run(marker.file), false);
});

test('lock and release report cleanup failures without throwing, while reconciliation still reports failure to its caller', t => {
  const { root } = fixture(t);
  const warnings = [];
  const error = Object.assign(new Error('fixture cleanup denied'), { code: 'EACCES' });
  const lock = new SessionChangeLock({ workDir: root, id: 'window', runner: 'claude',
    fsImpl: { ...fs, rmSync() { throw error; } }, say: (...args) => warnings.push(args) });
  assert.ok(lock.begin('local-a', 'session-a'));
  assert.equal(lock.active(), true);
  assert.doesNotThrow(() => lock.releaseWashStop());
  assert.deepEqual(warnings, [
    ['warn', 'automatic wash reminder cleanup failed: fixture cleanup denied'],
    ['warn', 'automatic wash reminder cleanup failed: fixture cleanup denied'],
  ]);
  assert.throws(() => lock.armWashLine({ tokens: null, reminderDue: false }), { code: 'EACCES' });
});

test('manual session-change lock clears immediately and cannot rewrite while held', t => {
  const { root, marker } = fixture(t);
  const lock = new SessionChangeLock({ workDir: root, id: 'window', runner: 'claude',
    ledger: { autoWashAttempt: { end() {} } } });
  const arm = () => lock.armWashLine({ tokens: null, sessionId: 'session-a', reminderDue: true });
  arm();
  check(run(marker.file), true);
  const token = lock.begin('local-a', 'session-a');
  check(run(marker.file), false);
  arm();
  check(run(marker.file), false);
  lock.end(token, 'local-a', 'session-a');
  arm();
  check(run(marker.file), true);
});

test('the reminder settings survive disabled auto-wash and are stripped only from the fork', { skip }, t => {
  const { root, marker } = fixture(t);
  const cfg = normalizeAgent({ id: 'window', workDir: root, runner: 'claude',
    transport: 'local', wakeItems: [], autoWash: { enabled: false },
    claudeHome: path.join(root, 'claude-home'), localMcp: false, kimiCu: false });
  const runner = new ClaudeRunner(cfg);
  const args = runner.buildSpawnArgs('session-a').args;
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.hooks.PostToolUse.length, 1);
  assert.equal(settings.hooks.PostToolUse[0].matcher, '*');
  check(shellSync(settings.hooks.PostToolUse[0].hooks[0].command, {
    input: JSON.stringify(event), encoding: 'utf8', timeout: 5000,
  }), true);
  settings.hooks.PostToolUse[0].hooks.push({ type: 'command', command: 'echo other' });
  args[args.indexOf('--settings') + 1] = JSON.stringify(settings);
  const fork = ClaudeWashReminderHook.strip(args);
  const forkSettings = JSON.parse(fork[fork.indexOf('--settings') + 1]);
  assert.deepEqual(forkSettings.hooks.PostToolUse, [{ matcher: '*', hooks: [{ type: 'command', command: 'echo other' }] }]);
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PostToolUse[0].hooks.length, 2);
});

test('a quoted installation path reminds in the foreground and strips only its hook from the fork', { skip }, t => {
  const { root, marker } = fixture(t);
  const installation = path.join(root, "Claude O'Reilly 安装");
  for (const file of ['src/lib/runners/claude-wash-reminder-hook.js', 'src/lib/claude-wash-reminder.js',
    'src/lib/atomic-file.js', 'kit/core/private-file/atomicWrite.js',
    'kit/core/mousecrew-write/judgeMousecrewWritePath.js',
    'kit/core/mousecrew-write/describeMousecrewWriteRefusal.js', 'kit/claude/washReminder.js']) {
    const target = path.join(installation, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, '..', file), target);
  }
  const Hook = require(path.join(installation, 'src/lib/runners/claude-wash-reminder-hook'));
  const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo other' }] };
  const settings = Hook.settings({ hooks: { PostToolUse: [other] } }, { workDir: root, id: 'window' }, process.execPath);
  check(shellSync(settings.hooks.PostToolUse[1].hooks[0].command, {
    input: JSON.stringify(event), encoding: 'utf8', timeout: 5000,
  }), true);
  const args = ['--settings', JSON.stringify(settings)];
  const fork = Hook.strip(args);
  assert.deepEqual(JSON.parse(fork[1]).hooks.PostToolUse, [other]);
  assert.equal(JSON.parse(args[1]).hooks.PostToolUse.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(marker.file, 'utf8')).session, 'session-a');
});

for (const levels of [['.mousecrew'], ['.mousecrew', 'wash-reminder'], ['.mousecrew', 'wash-reminder', 'window']]) {
  test(`reminder writes and cleanup refuse a redirected ${levels.join('/')} without changing the outside marker`, t => {
    const { root, marker } = fixture(t);
    assert.equal(JSON.parse(fs.readFileSync(marker.file, 'utf8')).session, 'session-a');
    marker.clear();
    assert.equal(fs.existsSync(marker.file), false);
    marker.reconcile('session-a');
    const outside = fixture(t);
    const original = fs.readFileSync(outside.marker.file);
    const link = path.join(root, ...levels);
    fs.rmSync(link, { recursive: true, force: true });
    try { fs.symlinkSync(path.join(outside.root, ...levels), link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) return t.skip('this account cannot create a directory link');
      throw error;
    }
    assert.throws(() => marker.reconcile('overwrite-outside'), /reminder path refused/);
    assert.deepEqual(fs.readFileSync(outside.marker.file), original);
    assert.throws(() => marker.clear(), /reminder path refused/);
    assert.deepEqual(fs.readFileSync(outside.marker.file), original);
    const warnings = [];
    const lock = new SessionChangeLock({ workDir: root, id: 'window', runner: 'claude', say: (...args) => warnings.push(args) });
    assert.ok(lock.begin('local-a', 'session-a'));
    assert.equal(lock.active(), true);
    assert.doesNotThrow(() => lock.releaseWashStop());
    assert.equal(warnings.length, 2);
    for (const [level, message] of warnings) {
      assert.equal(level, 'warn');
      assert.match(message, /reminder path refused/);
    }
    assert.deepEqual(fs.readFileSync(outside.marker.file), original);
    outside.marker.clear();
    assert.equal(fs.existsSync(outside.marker.file), false);
    assert.throws(() => marker.reconcile('create-outside'), /reminder path refused/);
    assert.equal(fs.existsSync(outside.marker.file), false);
  });
}

test('a window id cannot address a reminder outside the workspace reminder directory', t => {
  const { root, marker } = fixture(t);
  assert.equal(JSON.parse(fs.readFileSync(marker.file, 'utf8')).session, 'session-a');
  const outside = fixture(t);
  const original = fs.readFileSync(outside.marker.file);
  const id = path.relative(path.join(root, '.mousecrew', 'wash-reminder'), path.dirname(outside.marker.file));
  const escaped = new ClaudeWashReminder(root, id);
  assert.equal(escaped.file, outside.marker.file);
  assert.throws(() => escaped.reconcile('overwrite-outside'), /reminder path refused/);
  assert.throws(() => escaped.clear(), /reminder path refused/);
  assert.deepEqual(fs.readFileSync(outside.marker.file), original);
});
