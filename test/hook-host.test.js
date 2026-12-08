'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const WorkspaceHooks = require('../src/lib/workspace-hooks');
const HookHost = require('../kit/core/hooks/HookHost');
const HookJournal = require('../kit/core/hooks/HookJournal');
const hookTimeout = require('../kit/core/hooks/hookTimeout');
const ShellGroup = require('../kit/core/background/ShellGroup');
const { quote, toShellPath } = require('./agent-shell');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook host 中文 '));
  const handles = [];
  const watcherClosures = [];
  if (process.platform === 'win32') {
    const watch = fs.watch;
    t.mock.method(fs, 'watch', (...args) => {
      const watcher = watch(...args);
      watcherClosures.push(new Promise(resolve => watcher.once('close', resolve)));
      return watcher;
    });
  }
  let serial = 0;
  const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } : {};
  const startGroup = (command, options) => {
    const handle = ShellGroup.start(command, { ...options, stdio: 'pipe', directory: root });
    handles.push(handle);
    return handle;
  };
  const stopGroup = group => group.stop();
  t.after(async () => {
    for (const handle of handles) {
      if (handle.child.exitCode === null && handle.child.signalCode === null && handle.child.pid) await stopGroup(handle);
    }
    await Promise.all(watcherClosures);
    if (process.platform === 'win32') assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('mousecrew-shell-')), []);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, '.agents'));
  const workspace = new WorkspaceHooks(root, 'window');
  const script = code => {
    const file = path.join(root, `script-${serial++}.cjs`);
    fs.writeFileSync(file, code);
    return [process.execPath, file].map(value => quote(toShellPath(value))).join(' ');
  };
  const host = (groups, options = {}) => {
    fs.writeFileSync(path.join(root, '.agents', 'hooks.json'), JSON.stringify({ hooks: groups }));
    const prepared = workspace.prepare();
    assert.equal(prepared.status, 'ready', prepared.error);
    return new HookHost({ ...prepared, workDir: root, env, startGroup, stopGroup, ...options });
  };
  return { root, host, script, workspace, env, handles };
}

const event = { session_id: 'test-session', transcript_path: '/test/session.jsonl', cwd: '/unused',
  prompt_id: 'prompt-1', permission_mode: 'default', hook_event_name: 'PreToolUse',
  tool_name: 'Bash', tool_input: { command: 'test command' }, tool_use_id: 'tool-1' };
const hook = (command, extra = {}) => ({ type: 'command', command, ...extra });
const group = (...hooks) => [{ hooks }];
const rows = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

async function until(read, message, milliseconds = 10000) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  assert.fail(message);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux' && /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false;
    return true;
  } catch (error) { if (error.code === 'ESRCH' || error.code === 'ENOENT') return false; throw error; }
}

test('host classifies allow, block, context, malformed output and onFailure through real scripts', async t => {
  const f = fixture(t);
  for (const [label, code, extra, expected, text] of [
    ['allow', '', {}, 'allow', ''],
    ['exit 2', 'process.stderr.write("不能这样做");process.exit(2)', {}, 'block', '不能这样做'],
    ['block JSON', 'console.log(JSON.stringify({decision:"block",reason:"json reason"}))', {}, 'block', 'json reason'],
    ['permission deny', 'console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:"deny",permissionDecisionReason:"permission reason"}}))', {}, 'block', 'permission reason'],
    ['plain context', 'console.log("补一句")', {}, 'allow', '补一句'],
    ['JSON context', 'console.log(JSON.stringify({hookSpecificOutput:{additionalContext:"more context"}}))', {}, 'allow', 'more context'],
    ['invalid JSON', 'console.log("{broken}")', {}, 'allow', ''],
    ['invalid decision', 'console.log(JSON.stringify({decision:"not-a-decision"}))', {}, 'allow', ''],
    ['exit 1', 'process.exit(1)', {}, 'allow', ''],
    ['failure blocks', 'process.exit(1)', { onFailure: 'block' }, 'block', '钩子坏了：'],
  ]) {
    await t.test(label, async () => {
      const host = f.host({ PreToolUse: group(hook(f.script(code), extra)) });
      const result = await host.run(event);
      assert.equal(result.decision, expected);
      assert.ok((result.reason || result.context).includes(text));
      if (['invalid JSON', 'invalid decision', 'exit 1', 'failure blocks'].includes(label)) {
        const last = rows(f.workspace.journalPath).at(-1);
        assert.equal(last.kind, 'failure');
        assert.equal(last.event, 'PreToolUse');
        assert.ok(last.command);
      }
    });
  }
  const host = f.host({ PreToolUse: group(hook('unavailable')) }, {
    startGroup(_command, options) { return { child: spawn(path.join(f.root, 'missing-executable'), [], options) }; },
  });
  assert.equal((await host.run(event)).decision, 'allow');
  assert.match(rows(f.workspace.journalPath).at(-1).detail, /start failed.*ENOENT/);
});

test('host keeps bracket-prefixed plain stdout as context even when failures block', async t => {
  const f = fixture(t);
  for (const text of ['[工作区提示](AGENTS.md)', '[INFO] 工作区已准备好', '["quoted"](AGENTS.md)']) {
    const host = f.host({ PreToolUse: group(hook(f.script(`console.log(${JSON.stringify(text)})`), { onFailure: 'block' })) });
    assert.deepEqual(await host.run(event), { decision: 'allow', reason: '', context: text });
    assert.deepEqual(rows(f.workspace.journalPath), []);
  }
});

test('host follows Claude stdout object boundaries and accepts objects without decision fields', async t => {
  for (const [label, text, plain] of [
    ['numeric stdout', '42', true],
    ['boolean stdout', 'true', true],
    ['array stdout', '[1,2]', true],
    ['unfinished object stdout', '{没收尾', true],
    ['object with trailing text', '{"a":1}x', true],
    ['empty object', '{}', false],
    ['continue object', '{"continue":true}', false],
    ['suppressOutput object', '{"suppressOutput":true}', false],
    ['systemMessage object', '{"systemMessage":"hi"}', false],
  ]) {
    await t.test(label, async t => {
      const f = fixture(t);
      const host = f.host({ PreToolUse: group(hook(f.script(`console.log(${JSON.stringify(text)})`), { onFailure: 'block' })) });
      assert.deepEqual(await host.run(event), { decision: 'allow', reason: '', context: plain ? text : '' });
      assert.deepEqual(rows(f.workspace.journalPath), []);
    });
  }
});

test('host rejects a missing journal write gate during construction', t => {
  const f = fixture(t);
  assert.throws(() => f.host({}, { assertJournalWritePath: undefined }), /assertJournalWritePath/);
});

test('journal rechecks the workspace write gate after its parent is replaced, including while waiting for the lock', async t => {
  for (const [level, queued] of [['.mousecrew', false], [path.join('.mousecrew', 'hooks'), false], [path.join('.mousecrew', 'hooks'), true]]) {
    await t.test(`${level} ${queued ? 'waiting' : 'ready'}`, async t => {
      const f = fixture(t);
      const host = f.host({ PreToolUse: group(hook(f.script('process.exit(1)'))) });
      await host.recordFailure('Stop', 'before', 'positive control');
      await host.recordUnknown('PreToolUse', 'seen_tool');
      assert.equal(rows(f.workspace.journalPath).length, 2);
      if (queued) fs.writeFileSync(`${f.workspace.journalPath}.lock`, 'held');
      const pending = queued ? host.recordFailure('Stop', 'after', 'must refuse') : null;
      const target = path.join(f.root, level);
      const original = path.join(f.root, 'kept-directory');
      const outside = path.join(f.root, 'outside-directory');
      fs.renameSync(target, original);
      const sourceJournal = level === '.mousecrew' ? path.join(original, 'hooks') : original;
      const redirected = level === '.mousecrew' ? path.join(outside, 'hooks') : outside;
      fs.mkdirSync(redirected, { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(sourceJournal)) {
        fs.copyFileSync(path.join(sourceJournal, name), path.join(redirected, name));
      }
      if (queued) fs.unlinkSync(path.join(redirected, 'window.log.jsonl.lock'));
      const before = fs.readdirSync(redirected).map(name => [name, fs.readFileSync(path.join(redirected, name))]);
      fs.symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir');
      const refusal = /workspace hooks: .*symbolic link|different place/;
      if (pending) await assert.rejects(pending, refusal);
      await assert.rejects(host.recordFailure('Stop', 'after', 'must refuse'), refusal);
      await assert.rejects(host.recordUnknown('PreToolUse', 'unseen_tool'), refusal);
      await assert.rejects(host.recordStopLimit('after', 3), refusal);
      await assert.rejects(host.run(event), refusal);
      assert.deepEqual(fs.readdirSync(redirected).map(name => [name, fs.readFileSync(path.join(redirected, name))]), before);
    });
  }
});

test('host runs only command entries for all five supported events', async t => {
  const f = fixture(t);
  const command = f.script(`let text='';process.stdin.on('data',b=>text+=b);process.stdin.on('end',()=>console.log(JSON.parse(text).hook_event_name));`);
  const names = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];
  const host = f.host(Object.fromEntries([...names, 'SessionEnd'].map(name => [name, group(hook(command), { type: 'prompt', prompt: 'not run' })])));
  for (const name of names) assert.equal((await host.run({ ...event, hook_event_name: name })).context, name);
  assert.equal((await host.run({ ...event, hook_event_name: 'SessionEnd' })).context, '');
});

test('host starts matched commands in parallel and composes reasons and context in manifest order', async t => {
  const f = fixture(t);
  const first = f.script(`const fs=require('node:fs');const wait=()=>{
    if(!fs.existsSync('second-ready'))return setTimeout(wait,10);
    console.log(JSON.stringify({decision:'block',reason:'first',hookSpecificOutput:{additionalContext:'context-one'}}));
  };fs.writeFileSync('first-ready','ready');wait();`);
  const second = f.script(`const fs=require('node:fs');const wait=()=>{
    if(!fs.existsSync('first-ready'))return setTimeout(wait,10);
    fs.writeFileSync('second-ready','ready');
    console.log(JSON.stringify({decision:'block',reason:'second',hookSpecificOutput:{additionalContext:'context-two'}}));
  };wait();`);
  const host = f.host({ PreToolUse: [
    { matcher: 'Read|Bash', hooks: [hook(first, { timeout: 3 }), hook(second, { timeout: 3 })] },
    { matcher: 'ash', hooks: [hook(f.script('throw Error("must not run")'))] },
  ] });
  assert.deepEqual(await host.run(event), { decision: 'block', reason: 'first\nsecond', context: 'context-one\ncontext-two' });
  assert.deepEqual(rows(f.workspace.journalPath), []);
});

test('host uses only caller environment plus CLAUDE_PROJECT_DIR and passes Claude-shaped stdin', async t => {
  const f = fixture(t);
  process.env.HOOK_TEST_PARENT_ONLY = 'parent';
  t.after(() => { delete process.env.HOOK_TEST_PARENT_ONLY; });
  const command = f.script(`let text='';process.stdin.on('data',b=>text+=b);process.stdin.on('end',()=>{
    console.log(JSON.stringify({hookSpecificOutput:{additionalContext:JSON.stringify({
      parent:process.env.HOOK_TEST_PARENT_ONLY,passed:process.env.HOOK_TEST_PASSED,
      project:process.env.CLAUDE_PROJECT_DIR,cwd:process.cwd(),event:JSON.parse(text)})}}));
  });`);
  const host = f.host({ PreToolUse: group(hook(command)) }, { env: { ...f.env, HOOK_TEST_PASSED: 'caller' } });
  const result = JSON.parse((await host.run(event)).context);
  assert.equal(result.parent, undefined);
  assert.equal(result.passed, 'caller');
  assert.equal(fs.realpathSync(result.project), fs.realpathSync(f.root));
  assert.equal(fs.realpathSync(result.cwd), fs.realpathSync(f.root));
  assert.deepEqual(result.event, event);
  assert.equal(hookTimeout({}, 'PreToolUse'), 600000);
  assert.equal(hookTimeout({}, 'UserPromptSubmit'), 30000);
  assert.equal(hookTimeout({ timeout: 0.2 }, 'Stop'), 200);
  assert.equal(hookTimeout({ timeout: 1e308 }, 'PreToolUse'), 2147483647);
});

for (const cancelled of [false, true]) {
  test(`host ${cancelled ? 'cancellation' : 'timeout'} stops both script and its descendant`, { timeout: 60000 }, async t => {
    const f = fixture(t);
    const command = f.script(`const fs=require('node:fs');const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e',"process.stdout.write('ready');setInterval(()=>{},1000)"],{stdio:['ignore','pipe','inherit']});
      child.stdout.once('data',()=>{fs.writeFileSync('pids.tmp',JSON.stringify([process.pid,child.pid]));fs.renameSync('pids.tmp','pids.json')});
      process.on('SIGTERM',()=>child.once('exit',()=>process.exit(0)));
      setInterval(()=>{},1000);`);
    const host = f.host({ PreToolUse: group(hook(command, { timeout: cancelled ? 30 : 2, onFailure: 'block' })) });
    const controller = new AbortController();
    const pending = host.run(event, { signal: controller.signal });
    const pids = await until(() => fs.existsSync(path.join(f.root, 'pids.json')) && JSON.parse(fs.readFileSync(path.join(f.root, 'pids.json'), 'utf8')), 'script and child must report ready');
    assert.ok(pids.every(alive));
    if (cancelled) controller.abort();
    const result = await pending;
    await until(() => pids.every(pid => !alive(pid)), 'script and descendant must both be gone');
    assert.equal(result.decision, cancelled ? 'allow' : 'block');
    const records = rows(f.workspace.journalPath);
    if (cancelled) assert.deepEqual(records, []);
    else assert.match(records.at(-1).detail, /timed out after 2s/);
  });
}

test('exhausted invocation deadline does not start a command and uses the existing failure policy', async t => {
  const f = fixture(t);
  const command = f.script(`require('node:fs').writeFileSync('ran', 'positive control');`);
  const host = f.host({ PreToolUse: group(hook(command, { onFailure: 'block' })) });
  assert.equal((await host.run(event)).decision, 'allow');
  const marker = path.join(f.root, 'ran');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'positive control');
  fs.unlinkSync(marker);
  const result = await host.run(event, { deadline: performance.now() - 1 });
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /这次调用的总时限用完/);
  assert.equal(fs.existsSync(marker), false);
  const [row] = rows(f.workspace.journalPath);
  assert.equal(rows(f.workspace.journalPath).length, 1);
  assert.equal(row.command, command);
  assert.equal(row.detail, '这次调用的总时限用完');
});

test('journal persists unknown-name deduplication, records every failure and stop limit, and rolls old rows', async t => {
  const f = fixture(t);
  const host = f.host({});
  await host.run(event, { unknownTools: ['new_tool', 'new_tool'] });
  await new HookJournal(f.workspace.journalPath, f.workspace.assertWritePath.bind(f.workspace))
    .append({ event: 'PostToolUse', kind: 'unknown_tool', toolName: 'new_tool' });
  assert.equal(rows(f.workspace.journalPath).length, 1);
  await host.recordStopLimit('gate command', 3);
  await Promise.all(Array.from({ length: 30 }, (_, index) => host.recordFailure('Stop', `command-${index}`, 'failed')));
  assert.equal(rows(f.workspace.journalPath).filter(row => row.kind === 'failure').length, 30);
  const initial = rows(f.workspace.journalPath);
  assert.ok(initial.every(row => row.time && row.event && typeof row.command === 'string' && row.kind));
  assert.match(initial.find(row => row.kind === 'stop_limit').detail, /3/);
  const full = Array.from({ length: HookJournal.maxEntries }, (_, index) => JSON.stringify({ time: 'test', event: 'Stop', command: String(index), kind: 'failure' }));
  fs.writeFileSync(f.workspace.journalPath, `${full.join('\n')}\n`);
  await host.recordFailure('Stop', 'last', 'failed');
  assert.equal(rows(f.workspace.journalPath).length, HookJournal.maxEntries);
  assert.equal(rows(f.workspace.journalPath).at(-1).command, 'last');
  await host.recordUnknown('PreToolUse', 'new_tool');
  assert.equal(rows(f.workspace.journalPath).length, HookJournal.maxEntries);
  assert.equal(rows(f.workspace.journalPath).at(-1).command, 'last');
});
