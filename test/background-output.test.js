const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ClaudeRunner = require('../src/lib/runners/claude');
const BackgroundLedger = require('../src/lib/background-ledger');
const readBackgroundOutput = require('../src/lib/background-output');
const perms = require('./permission-fixture');

function runtime(workDir, claudeHome) {
  return { cfg: { id: 'test-window', workDir, claudeHome }, sessionId: 'session-a', localSessionId: 'local-a',
    backgroundLedger: new BackgroundLedger(), _say() {} };
}

function start(runtime, taskId, taskType = 'pi') {
  runtime.backgroundLedger.update(runtime.localSessionId, { type: 'background:started', taskId, taskType });
}

test('pi output is scoped to known IDs and refuses traversal, missing files and links outside the logs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rt = runtime(root, root);
  const logs = path.join(root, '.mousecrew', 'background', 'test-window', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  start(rt, id);
  const file = path.join(logs, `${id}.log`);
  fs.writeFileSync(file, 'hello');
  assert.deepEqual(readBackgroundOutput(rt, id), { sessionId: 'local-a', taskId: id, runId: null,
    kind: 'pi', status: 'running', text: 'hello', steps: null, truncated: false });
  assert.throws(() => readBackgroundOutput(rt, '../secret'), /取不到/);
  fs.writeFileSync(path.join(logs, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.log'), 'not this session');
  assert.throws(() => readBackgroundOutput(rt, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), /取不到/);
  perms.restrict(file, 0o000);
  try {
    assert.throws(() => readBackgroundOutput(rt, id), /取不到/);
  } finally {
    perms.allow(file, 0o600);
  }
  fs.writeFileSync(file, 'x'.repeat(256 * 1024 + 3));
  const clipped = readBackgroundOutput(rt, id);
  assert.equal(clipped.text.length, 256 * 1024);
  assert.equal(clipped.truncated, true);
  fs.unlinkSync(file);
  assert.throws(() => readBackgroundOutput(rt, id), /取不到/);
  const outside = path.join(root, 'outside');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, file);
  assert.throws(() => readBackgroundOutput(rt, id), /取不到/);
});

test('opening a removed output fails closed', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rt = runtime(root, root);
  const logs = path.join(root, '.mousecrew', 'background', 'test-window', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const file = path.join(logs, `${id}.log`);
  start(rt, id);
  fs.writeFileSync(file, 'hello');
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === fs.realpathSync(file)) fs.unlinkSync(file);
    return open(name, ...args);
  });
  assert.throws(() => readBackgroundOutput(rt, id), /取不到/);
});

test('opening a replaced output fails closed', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-replaced-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rt = runtime(root, root);
  const logs = path.join(root, '.mousecrew', 'background', 'test-window', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const file = path.join(logs, `${id}.log`);
  const replacement = path.join(logs, 'replacement.log');
  start(rt, id);
  fs.writeFileSync(file, 'original');
  fs.writeFileSync(replacement, 'replacement');
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === fs.realpathSync(file)) fs.renameSync(replacement, file);
    return open(name, ...args);
  });
  assert.throws(() => readBackgroundOutput(rt, id), { message: '取不到' });
});

test('agent output skips fork references and keeps only the last 500 neutral steps', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rt = runtime(root, root);
  rt.backgroundLedger.update(rt.localSessionId, { type: 'background:snapshot', tasks: [{ taskId: 'agent-a', taskType: 'local_agent' }] });
  const slug = require('../kit/import/claudeProjectDirectory')(root);
  const dir = path.join(root, 'projects', slug, rt.sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [{ type: 'fork-context-ref', sessionId: 'other' },
    ...Array.from({ length: 501 }, (_, i) => ({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${i}` }] } }))];
  fs.writeFileSync(path.join(dir, 'agent-agent-a.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const output = readBackgroundOutput(rt, 'agent-a');
  assert.equal(output.text, null);
  assert.equal(output.steps.length, 500);
  assert.equal(output.steps[0].text, 'step 1');
  assert.equal(output.truncated, true);
});

test('agent output rejects a JSONL symlink outside the session directory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-agent-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rt = runtime(root, root);
  rt.backgroundLedger.update(rt.localSessionId, { type: 'background:snapshot', tasks: [{ taskId: 'agent-a', taskType: 'local_agent' }] });
  const slug = require('../kit/import/claudeProjectDirectory')(root);
  const dir = path.join(root, 'projects', slug, rt.sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const outside = path.join(root, 'outside.jsonl');
  fs.writeFileSync(outside, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'secret' }] } }));
  fs.symlinkSync(outside, path.join(dir, 'agent-agent-a.jsonl'));
  assert.throws(() => readBackgroundOutput(rt, 'agent-a'), { message: '取不到' });
});

test('real A 37, 38 and 55 report a candidate only for the matching task and call', { skip: process.platform === 'win32' && 'Claude 的 bash 后台输出在 Windows 上放哪归 W6' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-recording-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prefix = path.join(root, `claude-${process.getuid()}`) + '/';
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/A.jsonl'), 'utf8')
    .replaceAll('/tmp/claude-1000/', prefix).trim().split('\n').map(JSON.parse);
  const snap = lines[35], started = lines[36], returned = lines[37], finished = lines[54];
  const file = finished.output_file;
  const sessionDir = path.dirname(path.dirname(file));
  const parent = path.dirname(sessionDir);
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(sessionDir);
  t.after(() => fs.rmSync(sessionDir, { recursive: true, force: true }));
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'live output');
  const workDir = '/tmp/mousecrew-fixture/runA/work';
  const make = () => {
    const rt = runtime(workDir, os.tmpdir());
    rt.sessionId = started.session_id;
    const runner = new ClaudeRunner({ ...rt.cfg, runner: 'claude', contextLimit: 200000 });
    const feed = event => {
      for (const signal of runner.translate(event)) {
        if (signal.type.startsWith('background:')) rt.backgroundLedger.update(rt.localSessionId, signal);
      }
    };
    feed(snap); feed(started);
    return { rt, feed };
  };
  const ok = make();
  ok.feed(returned);
  assert.equal(readBackgroundOutput(ok.rt, started.task_id).text, 'live output');
  const wrong = make();
  const altered = structuredClone(returned);
  altered.tool_use_result.backgroundTaskId = 'different-task';
  wrong.feed(altered);
  assert.throws(() => readBackgroundOutput(wrong.rt, started.task_id), /取不到/);
  const changed = make();
  const reworded = structuredClone(returned);
  reworded.message.content[0].content = reworded.message.content[0].content.replace('Output is being written to:', 'Output:');
  changed.feed(reworded);
  assert.throws(() => readBackgroundOutput(changed.rt, started.task_id), /取不到/);
  changed.feed(finished);
  assert.equal(readBackgroundOutput(changed.rt, started.task_id).text, 'live output');

  const otherSessionFile = path.join(parent, 'other-session', 'tasks', `${started.task_id}.output`);
  fs.mkdirSync(path.dirname(otherSessionFile), { recursive: true });
  fs.writeFileSync(otherSessionFile, 'other session');
  const otherSession = make();
  otherSession.feed({ ...finished, output_file: otherSessionFile });
  assert.throws(() => readBackgroundOutput(otherSession.rt, started.task_id), { message: '取不到' });

});

test('bash output rejects a file outside the current uid directory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-bash-uid-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = '/tmp/mousecrew-fixture/runA/work';
  const rt = runtime(workDir, os.tmpdir());
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/A.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const started = lines[36];
  rt.sessionId = started.session_id;
  const slug = require('../kit/import/claudeProjectDirectory')(workDir);
  const file = path.join(root, 'other-uid', slug, rt.sessionId, 'tasks', `${started.task_id}.output`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'other uid');
  const runner = new ClaudeRunner({ ...rt.cfg, runner: 'claude', contextLimit: 200000 });
  for (const event of [lines[35], started, { ...lines[54], output_file: file }]) {
    for (const signal of runner.translate(event)) {
      if (signal.type.startsWith('background:')) rt.backgroundLedger.update(rt.localSessionId, signal);
    }
  }
  assert.throws(() => readBackgroundOutput(rt, started.task_id), { message: '取不到' });
});

test('real A bash output rejects a candidate symlink outside the tasks directory', { skip: process.platform === 'win32' && 'Claude 的 bash 后台输出在 Windows 上放哪归 W6' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-bash-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prefix = path.join(root, `claude-${process.getuid()}`) + '/';
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/A.jsonl'), 'utf8')
    .replaceAll('/tmp/claude-1000/', prefix).trim().split('\n').map(JSON.parse);
  const started = lines[36];
  const file = lines[54].output_file;
  const workDir = '/tmp/mousecrew-fixture/runA/work';
  const rt = runtime(workDir, os.tmpdir());
  rt.sessionId = started.session_id;
  const runner = new ClaudeRunner({ ...rt.cfg, runner: 'claude', contextLimit: 200000 });
  for (const event of [lines[35], started, lines[37]]) {
    for (const signal of runner.translate(event)) {
      if (signal.type.startsWith('background:')) rt.backgroundLedger.update(rt.localSessionId, signal);
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const outside = path.join(root, 'outside.output');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, file);
  assert.throws(() => readBackgroundOutput(rt, started.task_id), { message: '取不到' });
});
