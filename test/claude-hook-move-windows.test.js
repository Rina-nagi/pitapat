'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeAgent } = require('../src/config');
const ClaudeHookMoveWindows = require('../src/lib/claude-hook-move-windows');
const { createFakeClaude } = require('./fake-claude-exe');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { fixture, SETTINGS, LOCAL, MANIFEST, command, group, source, originals, backups, preview, move, sameFile } = require('./fixtures/claude-hook-move.cjs');

function settings(h, script = 'echo moved') {
  h.json(SETTINGS, source({ Stop: [group('', command(script))] }));
  h.json(LOCAL, source({ UserPromptSubmit: [group('', command('echo local'))] }));
  h.json(MANIFEST, { hooks: {} });
}

async function waitFor(read, label) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function rows(directory, kind) {
  try { return fs.readFileSync(path.join(directory, `claude.${kind}.jsonl`), 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row)); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return []; throw error; }
}

function liveSource() {
  return `
const argv = process.argv.slice(2);
record('starts', { pid: process.pid, argv });
const line = value => process.stdout.write(JSON.stringify({ ...value, session_id: 'move-session' }) + '\\n');
const input = require('node:readline').createInterface({ input: process.stdin });
input.on('line', row => {
  const message = JSON.parse(row);
  if (message.type !== 'user') return;
  const text = typeof message.message.content === 'string' ? message.message.content : JSON.stringify(message.message.content);
  record('received', { pid: process.pid, text });
  line({ type: 'system', subtype: 'init' });
  if (text.includes('HOLD')) {
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(here, 'release'))) return;
      clearInterval(timer);
      line({ type: 'result', result: 'released' });
    }, 10);
  } else line({ type: 'result', result: 'after move' });
});
input.on('close', () => process.exit(0));
`;
}

function normalized(window, workDir, root, extra = {}) {
  return normalizeAgent({ ...window, claudeHome: path.join(root, 'claude-home'),
    localMcp: false, kimiCu: false, permissions: 'never', compactKind: 'work', idleShutdown: false,
    ...extra }, [{ id: 'ws', workDir }]);
}

async function fakeRig(t, configure) {
  const h = await fixture(t, ({ root, workDir, windows }) => {
    windows[0] = normalized(windows[0], workDir, root);
    configure?.({ root, workDir, windows });
  });
  const procs = [];
  h.ctx.manager.deps.spawn = () => { const proc = createFakeProcess(); procs.push(proc); return proc; };
  settings(h);
  return { ...h, procs, runtime: h.ctx.manager.runtime('a') };
}

function assertBusy(h, result, before, expected = [{ id: 'a', displayName: 'A窗口' }]) {
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'windows_busy');
  assert.deepEqual(result.body.details.windows, expected);
  assert.deepEqual(originals(h), before);
  assert.equal(fs.existsSync(h.file('.mousecrew/hooks-backup')), false);
}

test('真实Manager与假Claude进程：忙时不写，闲时同段换进程，紧随的消息只进新进程并续原会话', { timeout: 120000 }, async t => {
  let fake;
  const h = await fixture(t, ({ root, workDir, windows }) => {
    fake = path.join(root, 'fake'); fs.mkdirSync(fake);
    const cli = createFakeClaude(fake, { source: liveSource(), ownedTree: true });
    windows[0] = normalized(windows[0], workDir, root, { cliCommand: cli.command });
    windows.push(normalized({ ...windows[0], id: 'sleeping', displayName: '未起过的窗口' }, workDir, root));
  });
  settings(h);
  const rt = h.ctx.manager.runtime('a');
  const first = rt.send('HOLD', { source: 'dm' });
  t.after(() => first.catch(() => {}));
  await waitFor(() => rows(fake, 'received').length === 1, 'first process received HOLD');
  const before = originals(h), planned = await preview(h);
  const oldPid = rows(fake, 'starts')[0].pid;
  assert.equal(rt.state, 'busy');
  assertBusy(h, await move(h, planned.fingerprint), before);
  fs.writeFileSync(path.join(fake, 'release'), 'release');
  assert.equal((await first).text, 'released');
  assert.equal(rt.state, 'idle');
  let following;
  const restart = ClaudeHookMoveWindows.prototype.restart;
  t.mock.method(ClaudeHookMoveWindows.prototype, 'restart', function(windows) {
    restart.call(this, windows);
    following = rt.send('AFTER-MOVE', { source: 'dm' });
  });
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 200);
  assert.equal((await following).text, 'after move');
  const starts = await waitFor(() => rows(fake, 'starts').length === 2 && rows(fake, 'starts'), 'second process argv');
  assert.notEqual(starts[1].pid, oldPid);
  assert.equal(starts[1].argv[starts[1].argv.indexOf('--resume') + 1], 'move-session');
  const attached = JSON.parse(starts[1].argv[starts[1].argv.indexOf('--settings') + 1]);
  assert.deepEqual(attached.hooks.Stop, JSON.parse(fs.readFileSync(h.file(MANIFEST), 'utf8')).hooks.Stop);
  assert.deepEqual(attached.hooks.UserPromptSubmit, JSON.parse(fs.readFileSync(h.file(MANIFEST), 'utf8')).hooks.UserPromptSubmit);
  const received = rows(fake, 'received');
  assert.deepEqual(received.filter(row => row.pid === oldPid).map(row => row.text), ['HOLD']);
  assert.ok(received.some(row => row.pid === starts[1].pid && row.text.includes('AFTER-MOVE')));
  assert.equal(h.ctx.manager.instances.has('sleeping'), false);
  assert.equal(result.body.backups.length, 3);
  for (const backup of result.body.backups) assert.deepEqual(fs.readFileSync(backup.absolutePath), before[backup.of].bytes);
  assert.equal(JSON.parse(fs.readFileSync(h.file(SETTINGS), 'utf8')).hooks, undefined);
  assert.equal(JSON.parse(fs.readFileSync(h.file(LOCAL), 'utf8')).hooks, undefined);
  await h.ctx.manager.destroyAll();
});

test('每一种runtime配置重启忙因都由搬家真实POST拒绝，详情只列实际忙窗', async t => {
  const causes = {
    starting: rt => { rt.state = 'starting'; },
    session: rt => { assert.ok(rt.beginSessionChange()); },
    background: (rt, sub) => { sub.mock.method(rt, 'backgroundTaskCount', () => 1); },
    wake: (rt, sub) => { sub.mock.method(rt._backgroundWake, 'queued', () => true); },
    turn: rt => { rt._backgroundTurn = { _chunks: [], opts: {} }; },
    followup: rt => { rt._claudeFollowupsPending.push({}); },
    approval: rt => {
      rt.start();
      const pending = rt.send('hold for approval', { source: 'dm' }); pending.catch(() => {});
      rt._requestApproval({ requestId: 'approve', tool: 'Bash', source: 'tool', input: {} });
      assert.equal(rt.state, 'waiting_approval');
    },
  };
  for (const [cause, apply] of Object.entries(causes)) await t.test(cause, async sub => {
    const h = await fakeRig(sub), planned = await preview(h), before = originals(h);
    apply(h.runtime, sub);
    assertBusy(h, await move(h, planned.fingerprint), before);
  });
});

test('目录认实际路径及Windows大小写，跨工作区同目录也拦；其它引擎和远端不拦，别处忙窗不换', async t => {
  const h = await fakeRig(t, ({ root, workDir, windows }) => {
    const other = path.join(root, 'elsewhere'); fs.mkdirSync(other);
    windows[0] = { ...windows[0], workDir: other };
    const alias = path.join(root, 'same-folder-alias');
    fs.symlinkSync(workDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    windows.push(normalized({ id: 'same', displayName: '同目录窗口', workspace: 'other-ws', runner: 'claude', transport: 'local', workDir: alias }, workDir, root));
    windows.push({ id: 'remote', runner: 'claude', transport: 'remote', workDir });
    windows.push({ id: 'kiro', runner: 'acp', transport: 'local', workDir });
  });
  h.runtime.start();
  const otherProc = h.runtime.proc;
  const pending = h.runtime.send('other directory is busy', { source: 'dm' }); pending.catch(() => {});
  const same = h.ctx.manager.runtime('same'); same.state = 'starting';
  const planned = await preview(h), before = originals(h);
  assertBusy(h, await move(h, planned.fingerprint), before, [{ id: 'same', displayName: '同目录窗口' }]);
  same.state = 'stopped';
  const realpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', function(file, ...args) {
    const result = realpath.call(this, file, ...args);
    return process.platform === 'win32' && typeof file === 'string' && sameFile(file, h.workDir) ? result.toUpperCase() : result;
  });
  assert.equal((await move(h, planned.fingerprint)).status, 200);
  assert.equal(h.runtime.proc, otherProc);
  assert.equal(h.procs.length, 1);
  assert.equal(h.ctx.manager.instances.has('b'), false);
  assert.equal(h.ctx.manager.instances.has('kiro'), false);
  assert.deepEqual(backups(h).length, 3);
});

test('别处未启动Claude的目录消失或父级变文件，不妨碍搬家也不启动该窗', async t => {
  for (const kind of ['missing', 'file-parent']) await t.test(kind, async sub => {
    let parent, outside;
    const h = await fakeRig(sub, ({ root, workDir, windows }) => {
      parent = path.join(root, 'old-parent'); outside = path.join(parent, 'old-work');
      fs.mkdirSync(outside, { recursive: true });
      windows.push(normalized({ ...windows[0], id: 'elsewhere', workDir: outside }, workDir, root));
    });
    fs.rmdirSync(outside); fs.rmdirSync(parent);
    if (kind === 'file-parent') fs.writeFileSync(parent, 'not a directory');
    assert.throws(() => fs.realpathSync(outside), error => ['ENOENT', 'ENOTDIR'].includes(error.code));
    const planned = await preview(h);
    assert.equal(h.ctx.manager.instances.has('a'), true);
    assert.equal(h.ctx.manager.instances.has('elsewhere'), false);
    const result = await move(h, planned.fingerprint);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const manifest = JSON.parse(fs.readFileSync(h.file(MANIFEST), 'utf8'));
    assert.equal(manifest.hooks.Stop[0].hooks[0].command, 'echo moved');
    assert.equal(JSON.parse(fs.readFileSync(h.file(SETTINGS), 'utf8')).hooks, undefined);
    assert.equal(h.ctx.manager.instances.has('elsewhere'), false);
    assert.equal(h.procs.length, 0);
  });
});

test('plan异步分类期间才变忙，写前现读会拒绝而不备份', async t => {
  const h = await fakeRig(t);
  const script = h.write('ordinary.sh', '#!/bin/sh\nprintf done\n');
  settings(h, './ordinary.sh');
  const planned = await preview(h), before = originals(h);
  const stat = fs.promises.stat.bind(fs.promises);
  let changed = false;
  t.mock.method(fs.promises, 'stat', (file, ...args) => {
    if (!changed && typeof file === 'string' && sameFile(file, script)) {
      changed = true; h.runtime.state = 'starting';
    }
    return stat(file, ...args);
  });
  assertBusy(h, await move(h, planned.fingerprint), before);
  assert.equal(changed, true);
});
