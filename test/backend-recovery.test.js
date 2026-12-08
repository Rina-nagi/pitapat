'use strict';

const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { assert, rig, tick, begin, prompts, finish, piRpc } = require('./fixtures/interrupted-replay.cjs');
const taskReplay = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/A.jsonl'), 'utf8').trim()
  .split('\n').map(JSON.parse).find(row => row.type === 'user' && row.isReplay && row.origin?.kind === 'task-notification');

async function ready(h) {
  await tick();
  const proc = h.procs.at(-1);
  if (h.rt.state === 'starting') proc.say(piRpc.getState({ sessionId: h.rt.sessionId || `fresh-${h.procs.length}` }));
  const request = proc.written.filter(row => row.type === 'prompt').at(-1);
  if (request && h.rt.currentJob && !h.rt.currentJob._restartReplay.accepted) {
    proc.say({ type: 'response', command: 'prompt', id: request.id, success: true, data: { disposition: 'started' } });
  }
  await tick();
}

const task = (h, id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') => ({ id, label: `tests ${id}`,
  startedAt: '2026-12-05T00:00:00.000Z', status: 'running', logPath: path.join(h.root, `${id}.log`) });
function notify(h, type, value) {
  h.procs.at(-1).say(piRpc.extensionUiRequest({ method: 'notify',
    message: `mousecrew-background:${JSON.stringify({ type, task: value })}` }));
}
function recoveryFile(h) { return path.join(h.rt.dataDir, 'background_one.json'); }
function startTask(h, id) {
  const value = task(h, id);
  fs.writeFileSync(value.logPath, 'partial output');
  notify(h, 'started', value);
  return value;
}
async function seeded(t) {
  const h = rig(t, { compactKind: 'work', autoWash: { enabled: false, by: 'tokens', limit: 200000 } });
  const first = await begin(h, 'seed');
  await finish(h); await first.work;
  await h.rt._sessionLedger.flush();
  return h;
}
async function crashInto(t, h, mode) {
  const child = fork(path.join(__dirname, 'fixtures/backend-recovery-interrupt.cjs'),
    [h.root, mode, JSON.stringify(h.rt.cfg)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  const [message] = await Promise.race([once(child, 'message'),
    exited.then(() => { throw new Error(`first backend exited early: ${errors}`); })]);
  assert.equal(message.ready, true);
  child.kill('SIGKILL');
  await exited;
  h.manager.instances.clear();
  h.rt = h.manager.runtime('one');
  return message;
}
async function due(h) {
  const cfg = { ...h.rt.cfg, autoWash: { enabled: true, by: 'tokens', limit: 200000 } };
  assert.equal(h.manager.rename('one', cfg), true);
  h.rt.start();
  await ready(h);
  h.rt._handleSignal({ type: 'context', tokens: 220000, window: 300000, final: true });
  for (let attempt = 0; attempt < 20 && !h.rt.currentJob?.opts.sessionChangeToken; attempt++) await tick();
  assert.ok(h.rt.currentJob?.opts.sessionChangeToken, 'the real scheduler started its next wash');
  assert.ok(prompts(h.procs.at(-1)).length > 0);
}
async function endHeldWash(h) {
  h.rt.holdForHumanReview({ reason: 'fixture end' });
  await tick(); await tick();
}

for (const mode of ['wash', 'both']) test(`backend killed during ${mode}: next due line really washes and keeps task notices independent`, async t => {
  const h = rig(t, { autoWash: { enabled: false, by: 'tokens', limit: 200000 } });
  const old = await crashInto(t, h, mode);
  assert.equal(h.rt.localSessionId, old.localSessionId);
  assert.equal(h.rt.washLocked(), false);
  assert.equal(h.rt.washFailure(), null);
  assert.ok(h.book.query().entries.some(row => row.text.includes('自动换窗被后台重起打断')));
  if (mode === 'wash') {
    const ordinary = await begin(h, 'queue is not locked', { source: 'group', caller: 'group:bridge' });
    assert.equal(prompts(h.procs[0]).length, 1);
    assert.doesNotMatch(ordinary.prompt, /已经被壳子收掉/);
    await finish(h); await ordinary.work;
  }
  await due(h);
  if (mode === 'both') {
    assert.equal(prompts(h.procs[0]).length, 1);
    assert.match(prompts(h.procs[0])[0], /child interrupted tests/);
  }
  assert.notEqual(h.rt.claimAutoWash(Symbol('not the owner')).ok, true);
  await endHeldWash(h);
});

test('a whole backend loss recovers task metadata lazily into the first actual stdin prompt', async t => {
  const h = rig(t);
  const read = fs.readFileSync;
  let reads = 0;
  const watched = t.mock.method(fs, 'readFileSync', (...args) => {
    if (args[0] === recoveryFile(h)) reads++;
    return read(...args);
  });
  await crashInto(t, h, 'task');
  assert.equal(h.procs.length, 0, 'loading a window does not wake it');
  h.manager.runtime('one');
  assert.equal(reads, 0);
  const first = await begin(h, 'next real message');
  assert.equal(reads, 1);
  watched.mock.restore();
  assert.equal(prompts(h.procs[0]).length, 1);
  assert.match(first.prompt, /【App 的提醒，不是她说的话】.*已经被壳子收掉/);
  assert.match(first.prompt, /child interrupted tests.*2026-12-05T00:00:00.000Z.*interrupted-task.log/);
  assert.match(first.prompt, /不会接着跑.*壳子没看到/);
  assert.match(first.prompt, /要结果就自己重起/);
  await finish(h); await first.work;
});

test('cleanup batches, deduplicates and merges notices, preserves session changes, and consumes with the old shell prefix', async t => {
  const h = await seeded(t);
  h.rt.replaceTodo([{ title: 'check interrupted result', status: 'in_progress' }]);
  const one = startTask(h);
  const two = startTask(h, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  fs.unlinkSync(two.logPath);
  h.rt.stop(); h.rt.stop();
  assert.equal(prompts(h.procs[0]).length, 1, 'stopping never sends a notice by itself');
  assert.equal(h.procs.length, 1);
  const original = h.rt.localSessionId;
  assert.notEqual(h.rt.newSession().ok, false);
  assert.notEqual(h.rt.localSessionId, original);
  h.rt._pendingShellResults.push({ id: 'known-old-prefix', localSessionId: h.rt.localSessionId, formatted: 'KNOWN SHELL PREFIX' });
  const work = h.rt.send('next', { source: 'dm', caller: 'dm' });
  await ready(h);
  const [prompt] = prompts(h.procs.at(-1));
  assert.equal(prompts(h.procs.at(-1)).length, 1);
  assert.match(prompt, /KNOWN SHELL PREFIX/);
  assert.equal(prompt.split(one.label).length - 1, 1);
  assert.equal(prompt.split(two.label).length - 1, 1);
  assert.match(prompt, /输出文件已不在了/);
  assert.ok(prompt.endsWith('next\n\n【App 的提醒，不是她说的话】上一窗留下的待办，先核：\n  [pending] 上一窗留下的，先核：check interrupted result'));
  assert.doesNotMatch(prompt, /The TodoList tool|Todo list:/);
  assert.equal(h.rt._pendingShellResults.length, 0);
  assert.equal(fs.existsSync(recoveryFile(h)), false);
  await finish(h); await work;
  const again = h.rt.send('after accepted', { source: 'dm', caller: 'dm' });
  await ready(h);
  assert.equal(prompts(h.procs.at(-1)).length, 2);
  assert.equal(prompts(h.procs.at(-1))[1], 'after accepted');
  await finish(h); await again;
});

for (const failure of ['write', 'rejected']) test(`${failure} before acceptance leaves both old and new prefixes for the next stdin prompt`, async t => {
  const h = await seeded(t);
  startTask(h); h.rt.stop();
  h.rt._pendingShellResults.push({ id: 'known', localSessionId: h.rt.localSessionId, formatted: 'KEEP OLD SHELL' });
  const work = h.rt.send('not accepted', { caller: 'dm', source: 'dm' });
  work.catch(() => {});
  await tick();
  const proc = h.procs.at(-1);
  if (failure === 'write') {
    proc.stdin.write = () => { throw new Error('fixture stdin write failure'); };
    proc.say(piRpc.getState({ sessionId: 'replay-session' }));
    await assert.rejects(work, /fixture stdin write failure/);
    assert.deepEqual(prompts(proc), []);
  } else {
    proc.say(piRpc.getState({ sessionId: 'replay-session' }));
    await tick();
    const request = proc.written.find(row => row.type === 'prompt');
    assert.match(request.message, /KEEP OLD SHELL.*\n/s);
    proc.say({ type: 'response', command: 'prompt', id: request.id, success: false, error: 'fixture refused prompt' });
    await assert.rejects(work);
    assert.equal(prompts(proc).length, 1);
  }
  assert.equal(h.rt._pendingShellResults.length, 1);
  assert.equal(fs.existsSync(recoveryFile(h)), true);
  h.rt.stop();
  const next = h.rt.send('accepted next', { caller: 'dm', source: 'dm' });
  await ready(h);
  assert.equal(prompts(h.procs.at(-1)).length, 1);
  assert.match(prompts(h.procs.at(-1))[0], /KEEP OLD SHELL/);
  assert.match(prompts(h.procs.at(-1))[0], /已经被壳子收掉/);
  await finish(h); await next;
  const final = h.rt.send('after acceptance');
  await ready(h);
  assert.equal(prompts(h.procs.at(-1)).at(-1), 'after acceptance');
  await finish(h); await final;
});

for (const opts of [{ source: 'meeting:room' }, { verbatim: true }]) test(`${JSON.stringify(opts)} skips a notice without consuming it`, async t => {
  const h = await seeded(t);
  startTask(h); h.rt.stop();
  const skipped = h.rt.send('skip this turn', opts);
  await ready(h);
  assert.deepEqual(prompts(h.procs.at(-1)), ['skip this turn']);
  await finish(h); await skipped;
  const normal = h.rt.send('normal next');
  await ready(h);
  assert.equal(prompts(h.procs.at(-1)).length, 2);
  assert.match(prompts(h.procs.at(-1))[1], /已经被壳子收掉/);
  await finish(h); await normal;
});

for (const ending of ['exited', 'stopped']) test(`a task ${ending} by itself never becomes a cleanup notice`, async t => {
  const h = await seeded(t);
  const value = startTask(h);
  notify(h, 'finished', { ...value, status: ending, exitCode: 0, endedAt: '2026-12-05T00:01:00.000Z' });
  h.rt.stop();
  const next = h.rt.send('next');
  await ready(h);
  assert.deepEqual(prompts(h.procs.at(-1)), ['next']);
  await finish(h); await next;
});

test('progress and identical snapshots do not publish unchanged running-task metadata', async t => {
  const h = await seeded(t);
  const rename = fs.renameSync;
  let writes = 0;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === recoveryFile(h)) writes++; return rename(from, to); });
  const value = startTask(h);
  assert.equal(writes, 1, 'starting is the positive publication control');
  for (let index = 0; index < 50; index++) {
    h.rt._handleSignal({ type: 'background:progress', taskId: value.id, usage: { tokens: index } });
    h.rt._handleSignal({ type: 'background:snapshot', tasks: [{ taskId: value.id, taskType: 'pi' }] });
  }
  assert.equal(writes, 1);
});

for (const mode of ['unaccepted', 'accepted']) test(`backend dies ${mode}: only an unaccepted notice survives into the next stdin`, async t => {
  const h = rig(t, { compactKind: 'work' });
  await crashInto(t, h, mode);
  const next = await begin(h, 'after another backend loss');
  assert.equal(prompts(h.procs[0]).length, 1);
  if (mode === 'unaccepted') assert.match(next.prompt, /child interrupted tests/);
  else assert.doesNotMatch(next.prompt, /child interrupted tests|已经被壳子收掉/);
  await finish(h); await next.work;
});

for (const mode of ['ended-success', 'ended-held', 'ended-rotate', 'ended-write-failed']) {
  test(`a wash ${mode} is not mistaken for backend interruption on the next load`, async t => {
    const h = rig(t, { compactKind: 'work', autoWash: { enabled: false, by: 'tokens', limit: 200000 } });
    const old = await crashInto(t, h, mode);
    assert.equal(h.rt.localSessionId, old.localSessionId);
    assert.equal(h.rt.sessions.find(entry => entry.localSessionId === old.originalLocalSessionId).autoWashAttempted, true);
    const interruptionRows = h.book.query().entries.filter(row => row.text.includes('自动换窗被后台重起打断'));
    assert.equal(interruptionRows.length, 0);
    if (mode !== 'ended-success') {
      assert.equal(h.manager.rename('one', { ...h.rt.cfg,
        autoWash: { enabled: true, by: 'tokens', limit: 200000 } }), true);
    }
    h.rt.start();
    await ready(h);
    h.procs[0].say({ type: 'response', command: 'get_session_stats', success: true,
      data: { contextUsage: { tokens: mode === 'ended-success' ? 1 : 220000, contextWindow: 300000 } } });
    await tick(); await tick();
    assert.equal(h.rt.sessionChangeActive, false);
    assert.deepEqual(prompts(h.procs[0]), []);
  });
}

for (const failure of ['wash', 'background']) test(`${failure} cleanup failure keeps both records and the registered window usable`, async t => {
  const h = await seeded(t);
  startTask(h); h.rt.stop();
  const file = recoveryFile(h), attempt = `${h.rt.sessionFile}.auto-wash`;
  const token = h.rt.beginSessionChange();
  assert.equal(h.rt.claimAutoWash(token).ok, true);
  const unlink = fs.unlinkSync;
  const leaveRecord = t.mock.method(fs, 'unlinkSync', target => {
    if (target === attempt) throw Object.assign(new Error('fixture leave attempt'), { code: 'EIO' });
    return unlink(target);
  });
  h.rt.endSessionChange(token);
  leaveRecord.mock.restore();
  const before = [file, attempt].map(target => fs.readFileSync(target));
  assert.equal(h.manager.prepareRemove('one').ok, true);
  const method = failure === 'wash' ? 'unlinkSync' : 'rmSync';
  const target = failure === 'wash' ? attempt : file;
  const original = fs[method];
  let failures = 0;
  const inject = t.mock.method(fs, method, (name, ...args) => {
    if (name === target) {
      failures++;
      throw Object.assign(new Error('fixture remove EIO'), { code: 'EIO' });
    }
    return original(name, ...args);
  });
  try { assert.throws(() => h.manager.remove('one'), /automatic wash attempt record could not be removed|fixture remove EIO/); }
  finally { inject.mock.restore(); }
  assert.equal(failures, 1);
  assert.equal(h.manager.runtime('one'), h.rt);
  assert.deepEqual([file, attempt].map(name => fs.readFileSync(name)), before);
  const work = h.rt.send('after failed removal', { caller: 'dm', source: 'dm' });
  await ready(h);
  assert.match(prompts(h.procs.at(-1))[0], /已经被壳子收掉/);
  await finish(h); await work;
  assert.equal(h.manager.prepareRemove('one').ok, true);
  assert.equal(h.manager.remove('one'), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(attempt), false);
});

test('remove uses the runtime lifecycle and clears both permanent recovery records', async t => {
  const h = await seeded(t);
  startTask(h); h.rt.stop();
  const file = recoveryFile(h);
  const attempt = `${h.rt.sessionFile}.auto-wash`;
  const token = h.rt.beginSessionChange();
  assert.equal(h.rt.claimAutoWash(token).ok, true);
  const unlink = fs.unlinkSync;
  const inject = t.mock.method(fs, 'unlinkSync', target => {
    if (target === attempt) throw Object.assign(new Error('fixture terminal cleanup failed'), { code: 'EIO' });
    return unlink(target);
  });
  h.rt.endSessionChange(token);
  inject.mock.restore();
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(attempt), true);
  const remove = t.mock.method(h.rt, 'remove');
  assert.equal(h.manager.prepareRemove('one').ok, true);
  assert.equal(h.manager.remove('one'), true);
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(attempt), false);
});

test('accepted consumption commits the empty record before unlink cleanup, so takeover does not repeat it', async t => {
  const h = await seeded(t);
  const value = startTask(h); h.rt.stop();
  const work = h.rt.send('accept this notice');
  work.catch(() => {});
  await tick();
  const proc = h.procs.at(-1);
  proc.say(piRpc.getState({ sessionId: h.rt.sessionId }));
  await tick();
  const request = proc.written.find(row => row.type === 'prompt');
  assert.match(request.message, new RegExp(value.label));
  let failures = 0;
  const unlink = fs.unlinkSync;
  const inject = t.mock.method(fs, 'unlinkSync', target => {
    if (target === recoveryFile(h) && failures++ === 0) throw Object.assign(new Error('fixture consume cleanup EIO'), { code: 'EIO' });
    return unlink(target);
  });
  proc.say({ type: 'response', command: 'prompt', id: request.id, success: true, data: { disposition: 'started' } });
  await tick();
  inject.mock.restore();
  assert.equal(failures, 1);
  assert.equal(h.rt.currentJob._restartReplay.accepted, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(recoveryFile(h), 'utf8')), { active: [], pending: [] });
  const manager = new AgentManager([h.rt.cfg], { dataDir: h.root, spawn: h.manager.deps.spawn });
  t.after(() => manager.destroyAll());
  const next = { ...h, manager, rt: manager.runtime('one') };
  const sent = next.rt.send('after takeover');
  await ready(next);
  assert.deepEqual(prompts(h.procs.at(-1)), ['after takeover']);
  await finish(next); await sent;
  await finish(h, 'old turn finished', h.procs.length - 2); await work;
});

test('a received notice stays consumed in memory after one publication failure and commits before the next same-process prompt', async t => {
  const h = await seeded(t);
  startTask(h); h.rt.stop();
  h.rt._pendingShellResults.push({ id: 'received-shell', localSessionId: h.rt.localSessionId, formatted: 'RECEIVED OLD SHELL' });
  const work = h.rt.send('accept before a disk error', { caller: 'dm', source: 'dm' });
  await tick();
  const proc = h.procs.at(-1);
  proc.say(piRpc.getState({ sessionId: h.rt.sessionId }));
  await tick();
  const request = proc.written.find(row => row.type === 'prompt');
  assert.match(request.message, /RECEIVED OLD SHELL[\s\S]*已经被壳子收掉/);
  const rename = fs.renameSync;
  let failures = 0;
  const inject = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === recoveryFile(h) && failures++ === 0) throw Object.assign(new Error('fixture consume publication EIO'), { code: 'EIO' });
    return rename(from, to);
  });
  proc.say({ type: 'response', command: 'prompt', id: request.id, success: true, data: { disposition: 'started' } });
  await tick();
  inject.mock.restore();
  assert.equal(failures, 1);
  assert.equal(h.rt.currentJob._restartReplay.accepted, true);
  assert.equal(h.rt._pendingShellResults.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(recoveryFile(h), 'utf8')).pending.length, 1);
  await finish(h); await work;
  const next = h.rt.send('same process after disk recovery', { caller: 'dm', source: 'dm' });
  await ready(h);
  assert.equal(h.procs.at(-1), proc);
  assert.deepEqual(prompts(proc).slice(1), ['same process after disk recovery']);
  assert.equal(fs.existsSync(recoveryFile(h)), false);
  await finish(h); await next;
});

for (const opts of [{ source: 'meeting:read-failure' }, { verbatim: true }]) {
  test(`${JSON.stringify(opts)} never touches the optional recovery record before sending its original text`, async t => {
    const h = await seeded(t);
    startTask(h); h.rt.stop();
    assert.equal(h.manager.replace('one', h.rt.cfg), true);
    h.rt = h.manager.runtime('one');
    const read = fs.readFileSync, rename = fs.renameSync;
    let accesses = 0;
    const readFault = t.mock.method(fs, 'readFileSync', (...args) => {
      if (args[0] === recoveryFile(h)) { accesses++; throw Object.assign(new Error('fixture read EIO'), { code: 'EIO' }); }
      return read(...args);
    });
    const writeFault = t.mock.method(fs, 'renameSync', (...args) => {
      if (args[1] === recoveryFile(h)) { accesses++; throw Object.assign(new Error('fixture write EIO'), { code: 'EIO' }); }
      return rename(...args);
    });
    const skipped = h.rt.send('original unchanged', opts);
    await ready(h);
    assert.deepEqual(prompts(h.procs.at(-1)), ['original unchanged']);
    await finish(h); await skipped;
    assert.equal(accesses, 0);
    assert.throws(() => fs.readFileSync(recoveryFile(h), 'utf8'), /fixture read EIO/);
    assert.throws(() => fs.renameSync('unused fault control', recoveryFile(h)), /fixture write EIO/);
    assert.equal(accesses, 2);
    readFault.mock.restore(); writeFault.mock.restore();
    const normal = h.rt.send('ordinary next');
    await ready(h);
    assert.match(prompts(h.procs.at(-1))[1], /已经被壳子收掉/);
    await finish(h); await normal;
  });
}

test('Claude writing without an opener replay keeps old and recovered prefixes until a real replay takes them', async t => {
  const h = await seeded(t);
  startTask(h); h.rt.stop();
  assert.equal(h.manager.replace('one', normalizeAgent({ ...h.rt.cfg, runner: 'claude' })), true);
  h.rt = h.manager.runtime('one');
  h.rt.ensureLocalSession();
  h.rt._pendingShellResults.push({ id: 'known-claude', localSessionId: h.rt.localSessionId, formatted: 'OLD CLAUDE SHELL' });
  let written = 0;
  const first = h.rt.send('Claude unconfirmed', { caller: 'dm', source: 'dm', onPromptWritten() { written++; } });
  first.catch(() => {});
  await tick();
  assert.match(prompts(h.procs.at(-1))[0], /OLD CLAUDE SHELL[\s\S]*已经被壳子收掉/);
  assert.equal(written, 1);
  assert.ok(taskReplay?.origin.runId);
  h.procs.at(-1).say(taskReplay);
  await tick();
  assert.equal(h.rt.currentJob._restartReplay.accepted, false);
  assert.equal(h.rt._pendingShellResults.length, 1);
  assert.equal(fs.existsSync(recoveryFile(h)), true);
  assert.equal(h.rt.runner.interjectionReady(), false);
  h.rt.stop();
  await assert.rejects(first);
  const next = h.rt.send('Claude confirmed', { caller: 'dm', source: 'dm', onPromptWritten() { written++; } });
  await tick();
  const proc = h.procs.at(-1);
  assert.match(prompts(proc)[0], /OLD CLAUDE SHELL[\s\S]*已经被壳子收掉/);
  assert.equal(written, 2);
  const request = proc.written.findLast(row => row.type === 'user');
  proc.say({ type: 'user', isReplay: true, message: request.message });
  await tick();
  assert.equal(h.rt.currentJob._restartReplay.accepted, true);
  assert.equal(h.rt._pendingShellResults.length, 0);
  await finish(h); await next;
  const final = h.rt.send('Claude after acceptance', { caller: 'dm', source: 'dm' });
  await tick();
  assert.equal(prompts(proc).at(-1), 'Claude after acceptance');
  proc.say({ type: 'user', isReplay: true, message: proc.written.findLast(row => row.type === 'user').message });
  await finish(h); await final;
});

test('Claude attachment opener is acknowledged only by its own replay after a native background notification', async t => {
  const h = await seeded(t);
  startTask(h); h.rt.stop();
  assert.equal(h.manager.replace('one', normalizeAgent({ ...h.rt.cfg, runner: 'claude' })), true);
  h.rt = h.manager.runtime('one');
  const attachment = { type: 'image', mimeType: 'image/png', data: 'cGljdHVyZQ==' };
  const work = h.rt.send('Claude with an image', { caller: 'dm', source: 'dm', attachments: [attachment] });
  await tick();
  const proc = h.procs.at(-1);
  const request = proc.written.findLast(row => row.type === 'user');
  assert.deepEqual(request.message.content.find(block => block.type === 'image').source,
    { type: 'base64', media_type: attachment.mimeType, data: attachment.data });
  assert.ok(taskReplay?.origin.runId);
  proc.say(taskReplay);
  await tick();
  assert.equal(h.rt.currentJob._restartReplay.accepted, false);
  assert.equal(h.rt.runner.interjectionReady(), false);
  assert.equal(fs.existsSync(recoveryFile(h)), true);
  proc.say({ type: 'user', isReplay: true, message: request.message });
  await tick();
  assert.equal(h.rt.currentJob._restartReplay.accepted, true);
  assert.equal(h.rt.runner.interjectionReady(), true);
  assert.equal(fs.existsSync(recoveryFile(h)), false);
  await finish(h); await work;
  const next = h.rt.send('after attachment receipt');
  await tick();
  assert.equal(prompts(proc).at(-1), 'after attachment receipt');
  proc.say({ type: 'user', isReplay: true, message: proc.written.findLast(row => row.type === 'user').message });
  await finish(h); await next;
});

for (const receipt of ['update', 'success']) test(`ACP rejection retains prefixes until its own ${receipt} confirms receipt`, async t => {
  const h = await seeded(t);
  startTask(h); h.rt.stop();
  const cfg = normalizeAgent({ ...h.rt.cfg, runner: 'acp',
    acp: { provider: 'antigravity', model: 'fixture-model', env: { HOME: h.root } } });
  assert.equal(h.manager.replace('one', cfg), true);
  h.rt = h.manager.runtime('one');
  h.rt.ensureLocalSession();
  h.rt._pendingShellResults.push({ id: 'known-acp', localSessionId: h.rt.localSessionId, formatted: 'OLD ACP SHELL' });
  const first = h.rt.send('ACP rejected', { caller: 'dm', source: 'dm' });
  first.catch(() => {});
  await tick();
  const proc = h.procs.at(-1);
  const reply = (method, result, error) => {
    const request = proc.written.findLast(row => row.method === method);
    assert.ok(request, method);
    proc.say({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) });
  };
  reply('initialize', {});
  reply('session/new', { sessionId: 'acp-receipt-session' });
  reply('session/set_model', {});
  await tick();
  const stdin = () => proc.written.filter(row => row.method === 'session/prompt').map(row => row.params.prompt[0].text);
  assert.match(stdin()[0], /OLD ACP SHELL[\s\S]*已经被壳子收掉/);
  assert.equal(h.rt.currentJob._restartReplay.accepted, false);
  reply('session/prompt', null, { code: -32602, message: 'fixture refused before receipt' });
  await assert.rejects(first, /fixture refused before receipt/);
  const next = h.rt.send('ACP confirmed', { caller: 'dm', source: 'dm' });
  await tick();
  assert.match(stdin()[1], /OLD ACP SHELL[\s\S]*已经被壳子收掉/);
  proc.say({ jsonrpc: '2.0', method: 'session/update', params: {
    sessionId: 'acp-receipt-session', update: { sessionUpdate: 'available_commands_update', availableCommands: [] },
  } });
  await tick();
  assert.equal(h.rt.currentJob._restartReplay.accepted, false);
  if (receipt === 'update') {
    proc.say({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'acp-receipt-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'accepted reply' } },
    } });
    await tick();
    assert.equal(h.rt.currentJob._restartReplay.accepted, true);
    assert.equal(h.rt._pendingShellResults.length, 0);
  }
  reply('session/prompt', { stopReason: 'end_turn' });
  await next;
  const final = h.rt.send('ACP after acceptance', { caller: 'dm', source: 'dm' });
  await tick();
  assert.equal(stdin()[2], 'ACP after acceptance');
  reply('session/prompt', { stopReason: 'end_turn' });
  await final;
});

test('a task started during the first skipped round is still durable across whole-backend loss', async t => {
  const h = rig(t);
  const first = await begin(h, 'first meeting', { source: 'meeting:first' });
  const value = startTask(h);
  assert.match(fs.readFileSync(recoveryFile(h), 'utf8'), new RegExp(value.label));
  await finish(h); await first.work;
  const manager = new AgentManager([h.rt.cfg], { dataDir: h.root, spawn: h.manager.deps.spawn });
  t.after(() => manager.destroyAll());
  const next = { ...h, manager, rt: manager.runtime('one') };
  const work = next.rt.send('after backend loss');
  await ready(next);
  assert.match(prompts(h.procs.at(-1))[0], new RegExp(value.label));
  await finish(next); await work;
});
