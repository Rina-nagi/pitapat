const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const judgeMousecrewWritePath = require('../kit/core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../kit/core/mousecrew-write/describeMousecrewWriteRefusal');
const perms = require('./permission-fixture');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-write-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Windows: a directory link needs developer mode (EPERM otherwise), a junction does not.
// Every linked case runs once per kind this machine can create.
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

test('every write-path refusal has its own description', t => {
  const dir = workspace(t);
  const directory = path.join(dir, '.mousecrew');
  fs.mkdirSync(directory);
  const cases = [
    ['symlink', 'is a symbolic link, not a plain folder', { lstatSync: () => ({ isSymbolicLink: () => true }) }],
    ['not-directory', 'is not a folder', { lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => false }) }],
    ['elsewhere', 'resolves to a different place', { realpathSync: target => target === directory ? path.join(dir, 'other') : fs.realpathSync(target) }],
    ['unreadable', 'cannot be read (EACCES)', { lstatSync: () => { throw Object.assign(new Error('refused'), { code: 'EACCES' }); } }],
  ];
  for (const [why, phrase, overrides] of cases) {
    const verdict = judgeMousecrewWritePath(dir, { fs: { lstatSync: fs.lstatSync, realpathSync: fs.realpathSync, ...overrides } });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.why, why);
    assert.equal(describeMousecrewWriteRefusal(verdict), phrase);
  }
});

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

test('a workspace without .mousecrew can be written to', (t) => {
  const dir = workspace(t);
  assert.deepEqual(judgeMousecrewWritePath(dir), { ok: true });
});

test('a real .mousecrew is writable, with and without the avatars level', (t) => {
  const dir = workspace(t);
  fs.mkdirSync(path.join(dir, '.mousecrew'), { mode: 0o700 });
  assert.deepEqual(judgeMousecrewWritePath(dir), { ok: true });
  assert.deepEqual(judgeMousecrewWritePath(dir, { levels: ['avatars'] }), { ok: true });
  fs.mkdirSync(path.join(dir, '.mousecrew', 'avatars'));
  assert.deepEqual(judgeMousecrewWritePath(dir, { levels: ['avatars'] }), { ok: true });
});

test('a .mousecrew whose name differs in case from the disk is written to, not refused', (t) => {
  const dir = workspace(t);
  fs.mkdirSync(path.join(dir, '.MouseCrew'), { mode: 0o700 });
  assert.deepEqual(judgeMousecrewWritePath(dir), { ok: true });
});

for (const kind of linkKinds()) {
  test(`a workspace reached through a ${kind} link is written to, not refused`, (t) => {
    const dir = workspace(t);
    const real = path.join(dir, 'real');
    const viaLink = path.join(dir, 'via-link');
    fs.mkdirSync(real);
    if (!makeLink(kind, real, viaLink)) return t.skip(LINK_SKIP);
    fs.mkdirSync(path.join(real, '.mousecrew'));
    assert.deepEqual(judgeMousecrewWritePath(viaLink, { levels: ['avatars'] }), { ok: true });
  });

  test(`a .mousecrew that is a ${kind} link pointing outside is refused as a link`, (t) => {
    const dir = workspace(t);
    const elsewhere = path.join(dir, 'elsewhere');
    const linked = path.join(dir, 'linked-workspace');
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(linked);
    if (!makeLink(kind, elsewhere, path.join(linked, '.mousecrew'))) return t.skip(LINK_SKIP);
    const verdict = judgeMousecrewWritePath(linked);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.why, 'symlink');
    assert.equal(verdict.at, '.mousecrew');
    assert.equal(describeMousecrewWriteRefusal(verdict), 'is a symbolic link, not a plain folder');
  });

  test(`a .mousecrew that is a ${kind} link pointing inside the workspace is refused`, (t) => {
    const dir = workspace(t);
    const inside = path.join(dir, 'inside');
    fs.mkdirSync(inside);
    if (!makeLink(kind, inside, path.join(dir, '.mousecrew'))) return t.skip(LINK_SKIP);
    assert.deepEqual(judgeMousecrewWritePath(dir), { ok: false, why: 'symlink', at: '.mousecrew' });
  });

  test(`the avatars level is judged on its own through a ${kind} link`, (t) => {
    const dir = workspace(t);
    const elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(path.join(dir, '.mousecrew'));
    fs.mkdirSync(elsewhere);
    if (!makeLink(kind, elsewhere, path.join(dir, '.mousecrew', 'avatars'))) return t.skip(LINK_SKIP);
    assert.deepEqual(judgeMousecrewWritePath(dir), { ok: true });
    assert.deepEqual(
      judgeMousecrewWritePath(dir, { levels: ['avatars'] }),
      { ok: false, why: 'symlink', at: '.mousecrew/avatars' },
    );
  });
}

for (const kind of linkKinds()) {
  test(`a dangling .mousecrew ${kind} link is refused and its target is not created`, (t) => {
    const dir = workspace(t);
    const missing = path.join(dir, 'missing');
    if (!danglingLink(kind, missing, path.join(dir, '.mousecrew'))) {
      return t.skip(`this account cannot create a dangling ${kind} link`);
    }
    assert.deepEqual(judgeMousecrewWritePath(dir), { ok: false, why: 'symlink', at: '.mousecrew' });
    assert.equal(fs.existsSync(missing), false);
  });
}

test('a .mousecrew that is a regular file is refused as not a folder', (t) => {
  const dir = workspace(t);
  fs.writeFileSync(path.join(dir, '.mousecrew'), 'not a directory');
  assert.deepEqual(judgeMousecrewWritePath(dir), { ok: false, why: 'not-directory', at: '.mousecrew' });
  assert.equal(describeMousecrewWriteRefusal({ ok: false, why: 'not-directory' }), 'is not a folder');
});

test('a .mousecrew that is a link to a file is refused as a link', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, 'plain.png');
  fs.writeFileSync(file, 'bytes');
  if (!makeFileLink(file, path.join(dir, '.mousecrew'))) return t.skip(FILE_LINK_SKIP);
  assert.deepEqual(judgeMousecrewWritePath(dir), { ok: false, why: 'symlink', at: '.mousecrew' });
});

test('a real directory whose read-back lands elsewhere is refused', (t) => {
  const dir = workspace(t);
  const directory = path.join(dir, '.mousecrew');
  fs.mkdirSync(directory);
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  const fakeFs = {
    lstatSync: fs.lstatSync,
    realpathSync: (target) => (target === directory ? outside : fs.realpathSync(target)),
  };
  const verdict = judgeMousecrewWritePath(dir, { fs: fakeFs });
  assert.deepEqual(verdict, { ok: false, why: 'elsewhere', at: '.mousecrew' });
  assert.equal(describeMousecrewWriteRefusal(verdict), 'resolves to a different place');
});

test('a workspace that cannot be read is refused', (t) => {
  const dir = workspace(t);
  try {
    perms.restrict(dir, 0o000);
    const codes = [];
    try { fs.realpathSync(dir); } catch (error) { codes.push(error.code); }
    try { fs.lstatSync(path.join(dir, '.mousecrew')); } catch (error) { codes.push(error.code); }
    t.diagnostic(`0o000 workspace: realpath and lstat answered ${codes.join(', ') || 'ok, ok'}`);
    if (!codes.some(code => code !== 'ENOENT')) {
      return t.skip(`this machine answers ${codes.join(', ') || 'ok, ok'} instead of an unreadable error`);
    }
    const verdict = judgeMousecrewWritePath(dir);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.why, 'unreadable');
    assert.equal(verdict.at, '.mousecrew');
    assert.match(describeMousecrewWriteRefusal(verdict), /^cannot be read \(E[A-Z]+\)$/);
  } finally {
    fs.chmodSync(dir, 0o700);
    perms.releaseOnWindows(dir);
  }
  assert.equal(fs.existsSync(path.join(dir, '.mousecrew')), false);
});