const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pickWorkspaceAvatar } = require('../src/lib/workspace-avatar-pick');
const workspaceAvatarPath = require('../src/lib/workspace-avatar-path');

const LIBRARY_DIR = path.join(__dirname, '..', 'kit', 'workspace-avatars');
const LIBRARY_NAMES = [
  'mouse-01.png', 'mouse-02.png', 'mouse-03.png', 'mouse-04.png',
  'mouse-05.png', 'mouse-06.png', 'mouse-07.png', 'mouse-08.png',
];
const picture = name => fs.readFileSync(path.join(LIBRARY_DIR, name));

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-avatar-pick-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function errorWith(code) {
  return Object.assign(new Error(code), { code });
}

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

const LINK_SKIP = 'this account cannot create a directory link';

function seed(t, name, bytes) {
  const dir = path.join(workspace(t), name);
  fs.mkdirSync(dir);
  if (bytes) {
    fs.mkdirSync(path.join(dir, '.mousecrew'));
    fs.writeFileSync(workspaceAvatarPath(dir), bytes);
  }
  return dir;
}

test('a new workspace gets one unheld library picture as its own avatar.png', (t) => {
  const dir = workspace(t);
  const outcome = pickWorkspaceAvatar({ workDir: dir, workspaces: [] });
  assert.equal(outcome.written, true);
  const written = fs.readFileSync(workspaceAvatarPath(dir));
  assert.equal(outcome.file, workspaceAvatarPath(dir));
  assert.ok(picture(outcome.picture).equals(written));
  assert.deepEqual(fs.readdirSync(path.join(dir, '.mousecrew')).sort(), ['.gitignore', 'avatar.png']);
  assert.equal(fs.readFileSync(path.join(dir, '.mousecrew', '.gitignore'), 'utf8'), '*\n');
});

test('an existing plain .mousecrew without an avatar gets one and nothing else', (t) => {
  const dir = workspace(t);
  fs.mkdirSync(path.join(dir, '.mousecrew'));
  fs.writeFileSync(path.join(dir, '.mousecrew', 'session.json'), 'keep');
  assert.equal(pickWorkspaceAvatar({ workDir: dir, workspaces: [] }).written, true);
  assert.ok(LIBRARY_NAMES.some(name => picture(name).equals(fs.readFileSync(workspaceAvatarPath(dir)))));
  assert.deepEqual(fs.readdirSync(path.join(dir, '.mousecrew')).sort(), ['.gitignore', 'avatar.png', 'session.json']);
});

test('an avatar.png that is already there is never touched', (t) => {
  const plain = workspace(t);
  fs.mkdirSync(path.join(plain, '.mousecrew'));
  fs.writeFileSync(workspaceAvatarPath(plain), 'user picked this');
  assert.equal(pickWorkspaceAvatar({ workDir: plain, workspaces: [] }).written, false);
  assert.equal(fs.readFileSync(workspaceAvatarPath(plain), 'utf8'), 'user picked this');

  const linked = workspace(t);
  fs.mkdirSync(path.join(linked, '.mousecrew'));
  const elsewhere = path.join(workspace(t), 'elsewhere.png');
  fs.writeFileSync(elsewhere, 'linked avatar');
  fs.symlinkSync(elsewhere, workspaceAvatarPath(linked));
  assert.equal(pickWorkspaceAvatar({ workDir: linked, workspaces: [] }).written, false);
  assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'linked avatar');
  assert.equal(fs.readlinkSync(workspaceAvatarPath(linked)), elsewhere);

  const dangling = workspace(t);
  fs.mkdirSync(path.join(dangling, '.mousecrew'));
  const gone = path.join(workspace(t), 'gone.png');
  fs.symlinkSync(gone, workspaceAvatarPath(dangling));
  assert.equal(pickWorkspaceAvatar({ workDir: dangling, workspaces: [] }).written, false);
  assert.equal(fs.readlinkSync(workspaceAvatarPath(dangling)), gone);
});

test('a workspace whose .mousecrew is a link or junction gets no avatar', (t) => {
  for (const kind of linkKinds()) {
    const dir = workspace(t);
    const outside = workspace(t);
    if (!makeLink(kind, outside, path.join(dir, '.mousecrew'))) {
      t.diagnostic(LINK_SKIP);
      continue;
    }
    const outcome = pickWorkspaceAvatar({ workDir: dir, workspaces: [] });
    assert.equal(outcome.written, false);
    assert.deepEqual(fs.readdirSync(outside), []);
  }
});

test('a workspace whose .mousecrew is a file gets no avatar', (t) => {
  const dir = workspace(t);
  fs.writeFileSync(path.join(dir, '.mousecrew'), 'not a directory');
  assert.equal(pickWorkspaceAvatar({ workDir: dir, workspaces: [] }).written, false);
  assert.equal(fs.readFileSync(path.join(dir, '.mousecrew'), 'utf8'), 'not a directory');
});

test('an avatar.png that cannot be judged is not written over', (t) => {
  const dir = workspace(t);
  fs.mkdirSync(path.join(dir, '.mousecrew'));
  fs.writeFileSync(workspaceAvatarPath(dir), picture(LIBRARY_NAMES[0]));
  const target = workspaceAvatarPath(dir);
  const fsImpl = {
    ...fs,
    lstatSync(at, options) {
      if (at === target) throw errorWith('EACCES');
      return fs.lstatSync(at, options);
    },
  };
  assert.equal(pickWorkspaceAvatar({ workDir: dir, workspaces: [], fs: fsImpl }).written, false);
  assert.ok(picture(LIBRARY_NAMES[0]).equals(fs.readFileSync(target)));
});

test('a .mousecrew that cannot be resolved gets no avatar', (t) => {
  const dir = workspace(t);
  const mousecrew = path.join(dir, '.mousecrew');
  fs.mkdirSync(mousecrew);
  const fsImpl = {
    ...fs,
    realpathSync(at, options) {
      if (path.basename(String(at)) === '.mousecrew') throw errorWith('EACCES');
      return fs.realpathSync(at, options);
    },
  };
  assert.equal(pickWorkspaceAvatar({ workDir: dir, workspaces: [], fs: fsImpl }).written, false);
  assert.deepEqual(fs.readdirSync(mousecrew), []);
});

test('a write that fails halfway leaves no half avatar and no temp file', (t) => {
  const dir = workspace(t);
  const target = workspaceAvatarPath(dir);
  const fsImpl = {
    ...fs,
    writeFileSync(at, bytes, options) {
      if (!String(at).includes('avatar.png')) return fs.writeFileSync(at, bytes, options);
      fs.writeFileSync(at, bytes.subarray(0, 100), options);
      throw errorWith('ENOSPC');
    },
  };
  const outcome = pickWorkspaceAvatar({ workDir: dir, workspaces: [], fs: fsImpl });
  assert.equal(outcome.written, false);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.mousecrew')).filter(name => name.includes('avatar')), []);
  assert.equal(fs.existsSync(target), false);
});

test('a bundled library that cannot be read writes nothing', (t) => {
  const dir = workspace(t);
  const fsImpl = {
    ...fs,
    readFileSync(at, options) {
      if (String(at).startsWith(LIBRARY_DIR)) throw errorWith('EACCES');
      return fs.readFileSync(at, options);
    },
  };
  assert.equal(pickWorkspaceAvatar({ workDir: dir, workspaces: [], fs: fsImpl }).written, false);
  assert.equal(fs.existsSync(path.join(dir, '.mousecrew')), false);
});

test('a library picture is repeated only after every picture is in use', (t) => {
  const dir = workspace(t);
  const held = LIBRARY_NAMES.slice(0, 7).map((name, index) => ({ id: `held-${index}`, workDir: seed(t, `held-${index}`, picture(name)) }));
  const outcome = pickWorkspaceAvatar({ workDir: dir, workspaces: held });
  assert.equal(outcome.written, true);
  assert.equal(outcome.picture, LIBRARY_NAMES[7]);
  assert.ok(picture(LIBRARY_NAMES[7]).equals(fs.readFileSync(workspaceAvatarPath(dir))));
});

test('another workspace whose avatar.png cannot be read counts as unused', (t) => {
  const dir = workspace(t);
  const held = LIBRARY_NAMES.slice(0, 7).map((name, index) => ({ id: `held-${index}`, workDir: seed(t, `held-${index}`, picture(name)) }));
  const unreadable = seed(t, 'unreadable', picture(LIBRARY_NAMES[7]));
  const broken = workspaceAvatarPath(unreadable);
  const fsImpl = {
    ...fs,
    openSync(at, flags) {
      if (at === broken) throw errorWith('EACCES');
      return fs.openSync(at, flags);
    },
  };
  const outcome = pickWorkspaceAvatar({
    workDir: dir, workspaces: [...held, { id: 'unreadable', workDir: unreadable }], fs: fsImpl,
  });
  assert.equal(outcome.written, true);
  assert.equal(outcome.picture, LIBRARY_NAMES[7]);
});

test("another workspace's avatar.png that is not a plain file is skipped without being opened", (t) => {
  const dir = workspace(t);
  const odd = workspace(t);
  fs.mkdirSync(path.join(odd, '.mousecrew'));
  fs.mkdirSync(workspaceAvatarPath(odd));
  const opened = [];
  const fsImpl = { ...fs, openSync(at, flags) { opened.push(String(at)); return fs.openSync(at, flags); } };
  const outcome = pickWorkspaceAvatar({ workDir: dir, workspaces: [{ id: 'odd', workDir: odd }], fs: fsImpl });
  assert.equal(outcome.written, true);
  assert.equal(opened.includes(workspaceAvatarPath(odd)), false);
});

test("another workspace's avatar.png bigger than any library picture is skipped without being opened", (t) => {
  const dir = workspace(t);
  const big = workspace(t);
  fs.mkdirSync(path.join(big, '.mousecrew'));
  fs.writeFileSync(workspaceAvatarPath(big), Buffer.alloc(4 * 1024 * 1024, 7));
  const opened = [];
  const fsImpl = { ...fs, openSync(at, flags) { opened.push(String(at)); return fs.openSync(at, flags); } };
  const outcome = pickWorkspaceAvatar({ workDir: dir, workspaces: [{ id: 'big', workDir: big }], fs: fsImpl });
  assert.equal(outcome.written, true);
  assert.equal(opened.includes(workspaceAvatarPath(big)), false);
});

test('the workspace being created is not counted as holding a picture', (t) => {
  const dir = workspace(t);
  const held = LIBRARY_NAMES.slice(0, 7).map((name, index) => ({ id: `held-${index}`, workDir: seed(t, `held-${index}`, picture(name)) }));
  const selfDir = seed(t, 'self', picture(LIBRARY_NAMES[7]));
  const outcome = pickWorkspaceAvatar({
    workDir: dir, workspaces: [...held, { id: 'self', workDir: selfDir }], skipId: 'self',
  });
  assert.equal(outcome.picture, LIBRARY_NAMES[7]);
});

test('an avatar.png that grows between the judge and the read is not counted as held', (t) => {
  const dir = workspace(t);
  const held = LIBRARY_NAMES.slice(0, 7).map((name, index) => ({ id: `held-${index}`, workDir: seed(t, `held-${index}`, picture(name)) }));
  const grew = seed(t, 'grew', picture(LIBRARY_NAMES[7]));
  const target = workspaceAvatarPath(grew);
  const fitting = picture(LIBRARY_NAMES[7]);
  const grown = Buffer.concat([fitting, Buffer.alloc(64, 5)]);
  const lengths = [];
  const at = new Map();
  const fsImpl = {
    ...fs,
    openSync(at_, flags) { const fd = fs.openSync(at_, flags); at.set(fd, String(at_)); return fd; },
    fstatSync(fd) {
      if (at.get(fd) !== target) return fs.fstatSync(fd);
      return { isFile: () => true, size: fitting.length };
    },
    readSync(fd, buffer, offset, length, position) {
      if (at.get(fd) !== target) return fs.readSync(fd, buffer, offset, length, position);
      lengths.push(length);
      const chunk = grown.subarray(0, length);
      chunk.copy(buffer, offset);
      return chunk.length;
    },
  };
  const outcome = pickWorkspaceAvatar({
    workDir: dir, workspaces: [...held, { id: 'grew', workDir: grew }], fs: fsImpl,
  });
  assert.deepEqual(lengths, [fitting.length + 1]);
  assert.equal(outcome.picture, LIBRARY_NAMES[7]);
});
