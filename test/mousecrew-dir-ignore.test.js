const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const ensureMousecrewIgnore = require('../src/lib/mousecrew-dir-ignore');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { LogBook } = require('../src/lib/logbook');
const { normalizeAgent } = require('../src/config');
const perms = require('./permission-fixture');

// 这个盘分不分大小写：在临时目录里建大小写不同的名字，看另一个拼法认不认得到它。
// ⛔ 不按 process.platform 猜——Mac 也可能装在分大小写的盘上。
const caseInsensitiveDisk = (() => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-case-'));
  try {
    fs.mkdirSync(path.join(probe, 'CaseProbe'), { mode: 0o700 });
    return fs.existsSync(path.join(probe, 'caseprobe'));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();

function workspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-ignore-'));
}

function workspaceFor(t) {
  const dir = workspace();
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('a workspace without .mousecrew gets the directory and a * .gitignore', () => {
  const dir = workspace();
  const result = ensureMousecrewIgnore(dir);
  const file = path.join(dir, '.mousecrew', '.gitignore');
  assert.equal(result.created, file);
  assert.equal(fs.readFileSync(file, 'utf8'), '*\n');
});

test('an existing .mousecrew without .gitignore gets one and its other files stay as they were', () => {
  const dir = workspace();
  const session = path.join(dir, '.mousecrew', 'sessions', 'w1', 'a.jsonl');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, '{"turn":1}\n');
  ensureMousecrewIgnore(dir);
  assert.equal(fs.readFileSync(path.join(dir, '.mousecrew', '.gitignore'), 'utf8'), '*\n');
  assert.equal(fs.readFileSync(session, 'utf8'), '{"turn":1}\n');
});

test('an existing .gitignore the user wrote is left byte-for-byte unchanged', () => {
  const dir = workspace();
  const file = path.join(dir, '.mousecrew', '.gitignore');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = 'sessions/\n!keep-qx7-only-this-test.md\n';
  fs.writeFileSync(file, mine);
  const result = ensureMousecrewIgnore(dir);
  assert.deepEqual(result, {});
  assert.equal(fs.readFileSync(file, 'utf8'), mine);
});

test('an unwritable .mousecrew does not throw and returns a warning naming the path', (t) => {
  const dir = workspace();
  const directory = path.join(dir, '.mousecrew');
  fs.mkdirSync(directory, { mode: 0o500 });
  perms.restricted(directory, 0o500);
  t.after(() => fs.chmodSync(directory, 0o700));
  t.after(() => perms.releaseOnWindows(directory));
  const result = ensureMousecrewIgnore(dir);
  assert.equal(typeof result.warning, 'string');
  assert.match(result.warning, new RegExp(path.join(directory, '.gitignore').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(fs.existsSync(path.join(directory, '.gitignore')), false);
});

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.stdin.writable = true;
  proc.kill = () => { proc.killed = true; proc.emit('close', 143); };
  return proc;
}

function bootRuntime(workDir) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-ignore-data-'));
  const logbook = new LogBook(dataDir);
  let spawns = 0;
  const cfg = normalizeAgent({
    id: 'ignore-tester', transport: 'local', runner: 'claude', workDir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const rt = new AgentRuntime(cfg, {
    dataDir,
    logbook,
    spawn: () => {
      spawns += 1;
      return fakeProcess();
    },
  });
  return {
    rt,
    logbook,
    spawns: () => spawns,
    dispose: () => {
      rt.destroy();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// One refused workspace start: the runtime hands the warning to the real logbook. `why`
// is the sentence the judge put in that line. A read-back that lands elsewhere passes the
// prompt gate (which only lstats), so `expectSpawns` is left out for that shape.
function assertRuntimeReports(workDir, why, expectSpawns = 0) {
  const booted = bootRuntime(workDir);
  try {
    booted.rt.start();
    const lines = booted.logbook.query({ q: 'not written' }).entries;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, 'warn');
    assert.equal(lines[0].kind, 'runtime');
    assert.equal(lines[0].agent, 'ignore-tester');
    assert.match(lines[0].text, why);
    assert.match(lines[0].text, new RegExp(path.join(workDir, '.mousecrew').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    if (expectSpawns !== null) assert.equal(booted.spawns(), expectSpawns);
  } finally {
    booted.dispose();
  }
}

test('AgentRuntime.start() has the .gitignore in place by the time the process is spawned', () => {
  const dir = workspace();
  const file = path.join(dir, '.mousecrew', '.gitignore');
  const seen = [];
  const cfg = normalizeAgent({
    id: 'ignore-tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    spawn: () => {
      seen.push(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
      return fakeProcess();
    },
  });
  try {
    rt.start();
    assert.deepEqual(seen, ['*\n']);
  } finally {
    rt.destroy();
  }
});

// Windows: a directory link needs developer mode (EPERM otherwise), a junction does not.
// Every linked case runs once per kind this machine can create; a link kind the account
// cannot make skips that case with the reason, never both.
function linkKinds() {
  return process.platform === 'win32' ? ['dir', 'junction'] : ['dir'];
}

function makeLink(kind, target, at) {
  try {
    fs.symlinkSync(target, at, kind);
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES')) return false;
    throw error;
  }
}

function makeFileLink(target, at) {
  try {
    fs.symlinkSync(target, at, 'file');
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES')) return false;
    throw error;
  }
}

const LINK_SKIP = 'this account cannot create a directory link';
const FILE_LINK_SKIP = 'this account cannot create a file link';

// A junction needs its target while it is made, so the target is created and then removed;
// a directory link accepts a missing target outright.
function danglingLink(kind, target, at) {
  if (kind !== 'junction') return makeLink(kind, target, at);
  fs.mkdirSync(target);
  if (!makeLink(kind, target, at)) {
    fs.rmdirSync(target);
    return false;
  }
  fs.rmdirSync(target);
  return true;
}

function tree(dir) {
  const out = [];
  const walk = (base, prefix) => {
    for (const name of fs.readdirSync(base).sort()) {
      const full = path.join(base, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (fs.lstatSync(full).isDirectory()) {
        out.push(`${rel}/`);
        walk(full, rel);
      } else {
        out.push(rel);
      }
    }
  };
  walk(dir, '');
  return out;
}

async function outsideLink(t, kind) {
  const dir = workspaceFor(t);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-ignore-elsewhere-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  fs.mkdirSync(path.join(elsewhere, 'keep-qx7'));
  if (!makeLink(kind, elsewhere, path.join(dir, '.mousecrew'))) return t.skip(LINK_SKIP);
  fs.writeFileSync(path.join(elsewhere, 'avatar.png'), 'theirs');
  const before = tree(elsewhere);
  const result = ensureMousecrewIgnore(dir);
  assert.equal(typeof result.warning, 'string');
  assert.match(result.warning, new RegExp(path.join(dir, '.mousecrew').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(result.warning, /symbolic link/);
  assert.deepEqual(tree(elsewhere), before);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'avatar.png'), 'utf8'), 'theirs');
}

async function insideLink(t, kind) {
  const dir = workspaceFor(t);
  const inside = path.join(dir, 'inside');
  fs.mkdirSync(inside);
  if (!makeLink(kind, inside, path.join(dir, '.mousecrew'))) return t.skip(LINK_SKIP);
  const result = ensureMousecrewIgnore(dir);
  assert.match(result.warning, /symbolic link/);
  assert.deepEqual(fs.readdirSync(inside), []);
}

for (const kind of linkKinds()) {
  test(`a ${kind} linked .mousecrew pointing outside the workspace gets no .gitignore`, (t) => (
    outsideLink(t, kind)
  ));

  test(`a ${kind} linked .mousecrew pointing inside the workspace gets no .gitignore`, (t) => (
    insideLink(t, kind)
  ));

  test(`a workspace reached through a ${kind} link still gets its .gitignore in the real directory`, async (t) => {
    const dir = workspaceFor(t);
    const real = path.join(dir, 'real');
    const viaLink = path.join(dir, 'via-link');
    fs.mkdirSync(real);
    if (!makeLink(kind, real, viaLink)) return t.skip(LINK_SKIP);
    assert.equal(typeof ensureMousecrewIgnore(viaLink).created, 'string');
    assert.equal(fs.readFileSync(path.join(real, '.mousecrew', '.gitignore'), 'utf8'), '*\n');
  });
}

for (const kind of linkKinds()) {
  test(`a dangling .mousecrew ${kind} link gets no .gitignore and its target is not created`, (t) => {
    const dir = workspaceFor(t);
    const missing = path.join(dir, 'missing');
    if (!danglingLink(kind, missing, path.join(dir, '.mousecrew'))) {
      return t.skip(`this account cannot create a dangling ${kind} link`);
    }
    const result = ensureMousecrewIgnore(dir);
    assert.match(result.warning, /symbolic link/);
    assert.equal(fs.existsSync(missing), false);
  });
}

test('a .mousecrew that is a regular file is left untouched and reported', (t) => {
  const dir = workspaceFor(t);
  const file = path.join(dir, '.mousecrew');
  fs.writeFileSync(file, 'not a directory');
  const result = ensureMousecrewIgnore(dir);
  assert.match(result.warning, /is not a folder/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a directory');
});

test('a .mousecrew that is a link to a file is left untouched and reported', (t) => {
  const dir = workspaceFor(t);
  const target = path.join(dir, 'plain.png');
  fs.writeFileSync(target, 'their bytes');
  if (!makeFileLink(target, path.join(dir, '.mousecrew'))) return t.skip(FILE_LINK_SKIP);
  const result = ensureMousecrewIgnore(dir);
  assert.match(result.warning, /symbolic link/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'their bytes');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.mousecrew', 'plain.png']);
});

test('a .mousecrew that reads back elsewhere gets no .gitignore', (t) => {
  const dir = workspaceFor(t);
  const directory = path.join(dir, '.mousecrew');
  fs.mkdirSync(directory);
  const fakeFs = {
    ...fs,
    lstatSync: fs.lstatSync,
    realpathSync: (target) => (target === directory ? path.join(dir, 'outside') : fs.realpathSync(target)),
  };
  const result = ensureMousecrewIgnore(dir, fakeFs);
  assert.match(result.warning, /resolves to a different place/);
  assert.equal(fs.existsSync(path.join(directory, '.gitignore')), false);
});

test('an unreadable workspace gets a warning instead of a throw', (t) => {
  const dir = workspaceFor(t);
  try {
    perms.restrict(dir, 0o000);
    const codes = [];
    try { fs.realpathSync(dir); } catch (error) { codes.push(error.code); }
    try { fs.lstatSync(path.join(dir, '.mousecrew')); } catch (error) { codes.push(error.code); }
    t.diagnostic(`0o000 workspace: realpath and lstat answered ${codes.join(', ') || 'ok, ok'}`);
    if (!codes.some(code => code !== 'ENOENT')) {
      return t.skip(`this machine answers ${codes.join(', ') || 'ok, ok'} instead of an unreadable error`);
    }
    const result = ensureMousecrewIgnore(dir);
    assert.match(result.warning, /cannot be read/);
  } finally {
    fs.chmodSync(dir, 0o700);
    perms.releaseOnWindows(dir);
  }
  assert.equal(fs.existsSync(path.join(dir, '.mousecrew')), false);
});

test('a .mousecrew whose disk name differs in case still gets its .gitignore', (t) => {
  if (!caseInsensitiveDisk) {
    return t.skip('this disk is case-sensitive: .MouseCrew and .mousecrew are two different directories');
  }
  const dir = workspaceFor(t);
  fs.mkdirSync(path.join(dir, '.MouseCrew'), { mode: 0o700 });
  assert.equal(typeof ensureMousecrewIgnore(dir).created, 'string');
  assert.equal(fs.readFileSync(path.join(dir, '.MouseCrew', '.gitignore'), 'utf8'), '*\n');
});

test('a workspace given as a lowercase drive letter with forward slashes still gets its .gitignore', {
  skip: process.platform !== 'win32',
}, () => {
  const dir = workspace();
  const slashed = `${dir.charAt(0).toLowerCase()}${dir.slice(1)}`.replaceAll('\\', '/');
  assert.equal(typeof ensureMousecrewIgnore(slashed).created, 'string');
  assert.equal(fs.readFileSync(path.join(dir, '.mousecrew', '.gitignore'), 'utf8'), '*\n');
});

// Each refusal shape, carried through the real runtime into the real logbook: one warn
// line naming why, no spawn, and the link target untouched.
for (const kind of linkKinds()) {
  test(`a ${kind} linked .mousecrew outside the workspace is reported by the runtime and never written`, (t) => {
    const dir = workspaceFor(t);
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-ignore-data-elsewhere-'));
    t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
    fs.writeFileSync(path.join(elsewhere, 'avatar.png'), 'theirs');
    if (!makeLink(kind, elsewhere, path.join(dir, '.mousecrew'))) return t.skip(LINK_SKIP);
    const before = tree(elsewhere);
    assertRuntimeReports(dir, /symbolic link/);
    assert.deepEqual(tree(elsewhere), before);
    assert.deepEqual(fs.readFileSync(path.join(elsewhere, 'avatar.png'), 'utf8'), 'theirs');
  });

  test(`a ${kind} linked .mousecrew inside the workspace is reported by the runtime and never written`, (t) => {
    const dir = workspaceFor(t);
    const inside = path.join(dir, 'inside');
    fs.mkdirSync(inside);
    if (!makeLink(kind, inside, path.join(dir, '.mousecrew'))) return t.skip(LINK_SKIP);
    assertRuntimeReports(dir, /symbolic link/);
    assert.deepEqual(fs.readdirSync(inside), []);
  });
}

for (const kind of linkKinds()) {
  test(`a dangling .mousecrew ${kind} link is reported by the runtime and its target is never created`, (t) => {
    const dir = workspaceFor(t);
    const missing = path.join(dir, 'missing');
    if (!danglingLink(kind, missing, path.join(dir, '.mousecrew'))) {
      return t.skip(`this account cannot create a dangling ${kind} link`);
    }
    assertRuntimeReports(dir, /symbolic link/);
    assert.equal(fs.existsSync(missing), false);
  });
}

test('a .mousecrew that is a regular file is reported by the runtime and left untouched', (t) => {
  const dir = workspaceFor(t);
  const file = path.join(dir, '.mousecrew');
  fs.writeFileSync(file, 'not a directory');
  assertRuntimeReports(dir, /is not a folder/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a directory');
});

test('a .mousecrew that is a link to a file is reported by the runtime and left untouched', (t) => {
  const dir = workspaceFor(t);
  const target = path.join(dir, 'plain.png');
  fs.writeFileSync(target, 'their bytes');
  if (!makeFileLink(target, path.join(dir, '.mousecrew'))) return t.skip(FILE_LINK_SKIP);
  assertRuntimeReports(dir, /symbolic link/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'their bytes');
});

test('a .mousecrew that reads back elsewhere is reported by the runtime', (t) => {
  const dir = workspaceFor(t);
  const directory = path.join(dir, '.mousecrew');
  fs.mkdirSync(directory);
  const real = fs.realpathSync;
  fs.realpathSync = (target) => (target === directory ? path.join(dir, 'outside') : real(target));
  try {
    assertRuntimeReports(dir, /resolves to a different place/, null);
  } finally {
    fs.realpathSync = real;
  }
  assert.equal(fs.existsSync(path.join(directory, '.gitignore')), false);
});

test('an unreadable workspace is reported by the runtime', (t) => {
  const dir = workspaceFor(t);
  try {
    perms.restrict(dir, 0o000);
    const codes = [];
    try { fs.realpathSync(dir); } catch (error) { codes.push(error.code); }
    try { fs.lstatSync(path.join(dir, '.mousecrew')); } catch (error) { codes.push(error.code); }
    t.diagnostic(`0o000 workspace: realpath and lstat answered ${codes.join(', ') || 'ok, ok'}`);
    if (!codes.some(code => code !== 'ENOENT')) {
      return t.skip(`this machine answers ${codes.join(', ') || 'ok, ok'} instead of an unreadable error`);
    }
    assertRuntimeReports(dir, /cannot be read/);
  } finally {
    fs.chmodSync(dir, 0o700);
    perms.releaseOnWindows(dir);
  }
  assert.equal(fs.existsSync(path.join(dir, '.mousecrew')), false);
});

for (const kind of linkKinds()) {
  test(`a real .mousecrew whose avatars level is a ${kind} link still gets its .gitignore`, (t) => {
    const dir = workspaceFor(t);
    const directory = path.join(dir, '.mousecrew');
    const elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'avatar.png'), 'keep me');
    if (!makeLink(kind, elsewhere, path.join(directory, 'avatars'))) {
      return t.skip(`this account cannot create a ${kind} link`);
    }
    const before = tree(elsewhere);
    const result = ensureMousecrewIgnore(dir);
    assert.equal(result.created, path.join(directory, '.gitignore'));
    assert.equal(fs.readFileSync(path.join(directory, '.gitignore'), 'utf8'), '*\n');
    assert.deepEqual(tree(elsewhere), before);
    assert.deepEqual(fs.readFileSync(path.join(elsewhere, 'avatar.png')), Buffer.from('keep me'));
  });
}