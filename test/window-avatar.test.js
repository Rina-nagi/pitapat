const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { createWindowAvatarRouter } = require('../src/routes/window-avatar');
const workspaceAvatarPath = require('../src/lib/workspace-avatar-path');
const windowAvatarPath = require('../kit/windowAvatarPath');
const perms = require('./permission-fixture');

function png(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

// Windows: a directory link needs developer mode (EPERM otherwise), a junction does not.
// Every linked case runs once per kind this machine can create, so a junction and a real
// directory link are each exercised where both exist.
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

// A second sample of every link kind pointing at a place that does not exist. A junction
// needs its target while it is made, so the target is created and then removed; a
// directory link accepts a missing target outright.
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

function literal(value) {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

// Every file name below a directory, directory names with a trailing slash. A link is
// listed itself, never followed.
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

// The router on its own: no server build, no manager, no database. `workspace` names a
// roster workspace the window belongs to, so the avatar lands in the workspace's own
// .mousecrew instead of the avatars level.
async function serve(t, { workDir, workspace = null, workspaceDir = null }) {
  const said = [];
  const cfg = { id: 'w', transport: 'local', workDir };
  if (workspace) cfg.workspace = workspace;
  const owner = workspace ? { id: workspace, workDir: workspaceDir } : null;
  const avatarTargetFor = (agent) => (owner
    ? { workDir: owner.workDir, levels: [], file: workspaceAvatarPath(owner.workDir) }
    : { workDir: agent.workDir, levels: ['avatars'], file: windowAvatarPath(agent.workDir, agent.id) });
  const app = express();
  app.use(createWindowAvatarRouter({
    manager: { get: (id) => (id === 'w' ? cfg : null) },
    avatarTargetFor,
    say: (level, text, meta) => said.push({ level, text, agent: meta?.agent }),
  }));
  app.use((error, req, res, next) => res.status(500).json({ error: `unexpected: ${error.message}` }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = async (bytes = png(1, 1)) => {
    const response = await fetch(`${base}/api/agents/w/avatar`, {
      method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: bytes,
    });
    return { status: response.status, body: await response.json() };
  };
  const remove = async () => {
    const response = await fetch(`${base}/api/agents/w/avatar`, { method: 'DELETE' });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { put, remove, said };
}

function workspaceDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-avatar-'));
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function windowPutOutsideLink(t, kind) {
  const work = workspaceDir(t);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-avatar-elsewhere-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const theirs = Buffer.from('their own bytes qx7');
  fs.writeFileSync(path.join(elsewhere, 'avatar.png'), theirs);
  const before = tree(elsewhere);
  if (!makeLink(kind, elsewhere, path.join(work, '.mousecrew'))) return t.skip(LINK_SKIP);
  const { put, said } = await serve(t, { workDir: work });

  const written = await put();
  assert.equal(written.status, 409);
  assert.equal(written.body.code, 'mousecrew_not_plain_directory');
  assert.match(written.body.error, /symbolic link/);
  assert.deepEqual(tree(elsewhere), before);
  assert.deepEqual(fs.readFileSync(path.join(elsewhere, 'avatar.png')), theirs);
  assert.equal(said.length, 1);
  assert.equal(said[0].level, 'warn');
  assert.equal(said[0].agent, 'w');
  assert.match(said[0].text, /not saved/);
  assert.match(said[0].text, /symbolic link/);
  assert.match(said[0].text, literal(work));
}

async function windowDeleteOutsideLink(t, kind) {
  const work = workspaceDir(t);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-avatar-elsewhere-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  fs.mkdirSync(path.join(elsewhere, 'avatars'));
  const theirs = Buffer.from('their window avatar');
  fs.writeFileSync(path.join(elsewhere, 'avatars', 'w.png'), theirs);
  const before = tree(elsewhere);
  if (!makeLink(kind, elsewhere, path.join(work, '.mousecrew'))) return t.skip(LINK_SKIP);
  const { remove, said } = await serve(t, { workDir: work });

  const removed = await remove();
  assert.equal(removed.status, 409);
  assert.equal(removed.body.code, 'mousecrew_not_plain_directory');
  assert.match(removed.body.error, /symbolic link/);
  assert.deepEqual(tree(elsewhere), before);
  assert.deepEqual(fs.readFileSync(path.join(elsewhere, 'avatars', 'w.png')), theirs);
  assert.equal(said.length, 1);
  assert.equal(said[0].level, 'warn');
  assert.equal(said[0].agent, 'w');
  assert.match(said[0].text, /not deleted/);
  assert.match(said[0].text, /symbolic link/);
}

async function workspacePutOutsideLink(t, kind) {
  const root = workspaceDir(t);
  const work = path.join(root, 'space');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(work);
  fs.mkdirSync(elsewhere);
  if (!makeLink(kind, elsewhere, path.join(work, '.mousecrew'))) return t.skip(LINK_SKIP);
  const { put, said } = await serve(t, { workDir: work, workspace: 'space', workspaceDir: work });

  const written = await put();
  assert.equal(written.status, 409);
  assert.equal(written.body.code, 'mousecrew_not_plain_directory');
  assert.match(written.body.error, /symbolic link/);
  assert.deepEqual(tree(elsewhere), []);
  assert.equal(said.length, 1);
  assert.match(said[0].text, /not saved/);
  assert.match(said[0].text, /symbolic link/);
  assert.equal(said[0].agent, 'w');
}

async function workspaceDeleteOutsideLink(t, kind) {
  const root = workspaceDir(t);
  const work = path.join(root, 'space');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(work);
  fs.mkdirSync(elsewhere);
  const theirs = Buffer.from('their workspace avatar');
  fs.writeFileSync(path.join(elsewhere, 'avatar.png'), theirs);
  const before = tree(elsewhere);
  if (!makeLink(kind, elsewhere, path.join(work, '.mousecrew'))) return t.skip(LINK_SKIP);
  const { remove, said } = await serve(t, { workDir: work, workspace: 'space', workspaceDir: work });

  const removed = await remove();
  assert.equal(removed.status, 409);
  assert.match(removed.body.error, /symbolic link/);
  assert.deepEqual(tree(elsewhere), before);
  assert.deepEqual(fs.readFileSync(path.join(elsewhere, 'avatar.png')), theirs);
  assert.equal(said.length, 1);
  assert.match(said[0].text, /not deleted/);
  assert.match(said[0].text, /symbolic link/);
}

async function windowPutInsideLink(t, kind) {
  const work = workspaceDir(t);
  const inside = path.join(work, 'inside');
  fs.mkdirSync(path.join(inside, 'avatars'), { recursive: true });
  fs.writeFileSync(path.join(inside, 'avatars', 'w.png'), 'inside avatar');
  const before = tree(inside);
  if (!makeLink(kind, inside, path.join(work, '.mousecrew'))) return t.skip(LINK_SKIP);
  const { put, said } = await serve(t, { workDir: work });

  const written = await put();
  assert.equal(written.status, 409);
  assert.match(written.body.error, /symbolic link/);
  assert.deepEqual(tree(inside), before);
  assert.deepEqual(fs.readFileSync(path.join(inside, 'avatars', 'w.png')), Buffer.from('inside avatar'));
  assert.equal(said.length, 1);
  assert.match(said[0].text, /not saved/);
  assert.match(said[0].text, /symbolic link/);
}

async function windowDeleteInsideLink(t, kind) {
  const work = workspaceDir(t);
  const inside = path.join(work, 'inside');
  fs.mkdirSync(path.join(inside, 'avatars'), { recursive: true });
  const theirs = Buffer.from('inside window avatar');
  fs.writeFileSync(path.join(inside, 'avatars', 'w.png'), theirs);
  const before = tree(inside);
  if (!makeLink(kind, inside, path.join(work, '.mousecrew'))) return t.skip(LINK_SKIP);
  const { remove, said } = await serve(t, { workDir: work });

  const removed = await remove();
  assert.equal(removed.status, 409);
  assert.match(removed.body.error, /symbolic link/);
  assert.deepEqual(tree(inside), before);
  assert.deepEqual(fs.readFileSync(path.join(inside, 'avatars', 'w.png')), theirs);
  assert.equal(said.length, 1);
  assert.match(said[0].text, /not deleted/);
  assert.match(said[0].text, /symbolic link/);
}

async function windowPutThroughLinkedAvatars(t, kind) {
  const root = workspaceDir(t);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(root, '.mousecrew'));
  if (!makeLink(kind, elsewhere, path.join(root, '.mousecrew', 'avatars'))) return t.skip(LINK_SKIP);
  const window = await serve(t, { workDir: root });

  const refused = await window.put();
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /\.mousecrew\/avatars/);
  assert.match(refused.body.error, /symbolic link/);
  assert.deepEqual(tree(elsewhere), []);
  assert.equal(window.said.length, 1);
  assert.match(window.said[0].text, /not saved/);
}

async function windowDeleteThroughLinkedAvatars(t, kind) {
  const root = workspaceDir(t);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(root, '.mousecrew'));
  const theirs = Buffer.from('their window avatar');
  fs.writeFileSync(path.join(elsewhere, 'w.png'), theirs);
  const before = tree(elsewhere);
  if (!makeLink(kind, elsewhere, path.join(root, '.mousecrew', 'avatars'))) return t.skip(LINK_SKIP);
  const window = await serve(t, { workDir: root });

  const refused = await window.remove();
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /\.mousecrew\/avatars/);
  assert.match(refused.body.error, /symbolic link/);
  assert.deepEqual(tree(elsewhere), before);
  assert.deepEqual(fs.readFileSync(path.join(elsewhere, 'w.png')), theirs);
  assert.equal(window.said.length, 1);
  assert.match(window.said[0].text, /not deleted/);
}

async function workspaceAvatarThroughLinkedAvatars(t, kind) {
  const root = workspaceDir(t);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(root, '.mousecrew'));
  if (!makeLink(kind, elsewhere, path.join(root, '.mousecrew', 'avatars'))) return t.skip(LINK_SKIP);
  const space = await serve(t, { workDir: root, workspace: 'space', workspaceDir: root });

  assert.equal((await space.put()).status, 200);
  assert.deepEqual(fs.readFileSync(path.join(root, '.mousecrew', 'avatar.png')), png(1, 1));
  assert.deepEqual(tree(elsewhere), []);
  assert.equal((await space.remove()).status, 204);
  assert.equal(fs.existsSync(path.join(root, '.mousecrew', 'avatar.png')), false);
}

for (const kind of linkKinds()) {
  test(`a window avatar put is refused through a ${kind} linked .mousecrew, and the link target stays as it was`, (t) => (
    windowPutOutsideLink(t, kind)
  ));

  test(`a window avatar delete is refused through a ${kind} linked .mousecrew, and that file stays as it was`, (t) => (
    windowDeleteOutsideLink(t, kind)
  ));

  test(`a workspace avatar put is refused through a ${kind} linked .mousecrew`, (t) => (
    workspacePutOutsideLink(t, kind)
  ));

  test(`a workspace avatar delete is refused through a ${kind} linked .mousecrew`, (t) => (
    workspaceDeleteOutsideLink(t, kind)
  ));

  test(`a ${kind} linked .mousecrew pointing inside the workspace is refused for put and delete`, async (t) => {
    await windowPutInsideLink(t, kind);
    await windowDeleteInsideLink(t, kind);
  });

  test(`a ${kind} linked avatars level rejects the window avatar put and delete`, async (t) => {
    await windowPutThroughLinkedAvatars(t, kind);
    await windowDeleteThroughLinkedAvatars(t, kind);
  });

  test(`a ${kind} linked avatars level leaves the workspace avatar alone`, (t) => (
    workspaceAvatarThroughLinkedAvatars(t, kind)
  ));
}

test('a .mousecrew that is a regular file is left byte-for-byte and reported', async (t) => {
  const work = workspaceDir(t);
  const file = path.join(work, '.mousecrew');
  fs.writeFileSync(file, 'not a directory');
  const { put, remove, said } = await serve(t, { workDir: work });

  const written = await put();
  assert.equal(written.status, 409);
  assert.equal(written.body.code, 'mousecrew_not_plain_directory');
  assert.match(written.body.error, /is not a folder/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a directory');
  assert.equal(said.length, 1);
  assert.match(said[0].text, /not saved/);
  assert.match(said[0].text, /is not a folder/);

  const removed = await remove();
  assert.equal(removed.status, 409);
  assert.match(removed.body.error, /is not a folder/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a directory');
  assert.equal(said.length, 2);
  assert.match(said[1].text, /not deleted/);
  assert.match(said[1].text, /is not a folder/);
});

test('a .mousecrew that is a link to a file is left byte-for-byte and reported', async (t) => {
  const work = workspaceDir(t);
  const target = path.join(work, 'plain.png');
  fs.writeFileSync(target, 'their bytes');
  if (!makeFileLink(target, path.join(work, '.mousecrew'))) return t.skip(FILE_LINK_SKIP);
  const before = tree(work);
  const { put, remove, said } = await serve(t, { workDir: work });

  const written = await put();
  assert.equal(written.status, 409);
  assert.match(written.body.error, /symbolic link/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'their bytes');
  assert.deepEqual(tree(work), before);
  assert.equal(said.length, 1);
  assert.match(said[0].text, /not saved/);
  assert.match(said[0].text, /symbolic link/);

  const removed = await remove();
  assert.equal(removed.status, 409);
  assert.match(removed.body.error, /symbolic link/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'their bytes');
  assert.deepEqual(tree(work), before);
  assert.equal(said.length, 2);
  assert.match(said[1].text, /not deleted/);
  assert.match(said[1].text, /symbolic link/);
});

for (const kind of linkKinds()) {
  test(`a dangling .mousecrew ${kind} link is refused and its target is never created`, async (t) => {
    const work = workspaceDir(t);
    const missing = path.join(work, 'missing');
    if (!danglingLink(kind, missing, path.join(work, '.mousecrew'))) {
      return t.skip(`this account cannot create a dangling ${kind} link`);
    }
    const { put, remove, said } = await serve(t, { workDir: work });

    const written = await put();
    assert.equal(written.status, 409);
    assert.match(written.body.error, /symbolic link/);
    const removed = await remove();
    assert.equal(removed.status, 409);
    assert.match(removed.body.error, /symbolic link/);
    assert.equal(fs.existsSync(missing), false);
    assert.equal(said.length, 2);
    assert.match(said[0].text, /not saved/);
    assert.match(said[1].text, /not deleted/);
    for (const line of said) {
      assert.equal(line.level, 'warn');
      assert.match(line.text, /symbolic link/);
    }
  });
}

test('a .mousecrew that reads back elsewhere is refused for put and delete', async (t) => {
  const work = workspaceDir(t);
  const directory = path.join(work, '.mousecrew');
  fs.mkdirSync(directory);
  const before = tree(directory);
  const { put, remove, said } = await serve(t, { workDir: work });

  const real = fs.realpathSync;
  fs.realpathSync = (target) => (target === directory ? path.join(work, 'outside') : real(target));
  try {
    const written = await put();
    assert.equal(written.status, 409);
    assert.match(written.body.error, /resolves to a different place/);
    assert.equal(fs.existsSync(path.join(directory, 'avatars', 'w.png')), false);
    assert.deepEqual(tree(directory), before);

    const removed = await remove();
    assert.equal(removed.status, 409);
    assert.match(removed.body.error, /resolves to a different place/);
    assert.equal(fs.existsSync(path.join(directory, 'avatars', 'w.png')), false);
    assert.deepEqual(tree(directory), before);
  } finally {
    fs.realpathSync = real;
  }
  assert.equal(said.length, 2);
  assert.match(said[0].text, /not saved/);
  assert.match(said[0].text, /resolves to a different place/);
  assert.match(said[1].text, /not deleted/);
  assert.match(said[1].text, /resolves to a different place/);
});

test('an unreadable .mousecrew answers 500 without an absolute path in the body', async (t) => {
  const work = workspaceDir(t);
  fs.mkdirSync(path.join(work, '.mousecrew'));
  const { put, remove, said } = await serve(t, { workDir: work });

  perms.restrict(work, 0o000);
  const codes = [];
  try { fs.realpathSync(work); } catch (error) { codes.push(error.code); }
  try { fs.lstatSync(path.join(work, '.mousecrew')); } catch (error) { codes.push(error.code); }
  t.diagnostic(`0o000 workspace: realpath and lstat answered ${codes.join(', ') || 'ok, ok'}`);
  if (!codes.some(code => code !== 'ENOENT')) {
    perms.releaseOnWindows(work);
    fs.chmodSync(work, 0o700);
    return t.skip(`this machine answers ${codes.join(', ') || 'ok, ok'} instead of an unreadable error`);
  }
  try {
    const written = await put();
    assert.equal(written.status, 500);
    assert.match(written.body.error, /cannot be read/);
    const body = JSON.stringify(written.body);
    assert.equal(body.includes(work), false);
    assert.equal(body.includes(path.sep), false);
    const removed = await remove();
    assert.equal(removed.status, 500);
    assert.match(removed.body.error, /cannot be read/);
    const removedBody = JSON.stringify(removed.body);
    assert.equal(removedBody.includes(work), false);
    assert.equal(removedBody.includes(path.sep), false);
  } finally {
    perms.releaseOnWindows(work);
    fs.chmodSync(work, 0o700);
  }
  assert.deepEqual(fs.readdirSync(path.join(work, '.mousecrew')), []);
  assert.equal(said.length, 2);
  assert.match(said[0].text, /not saved/);
  assert.match(said[0].text, /cannot be read/);
  assert.match(said[1].text, /not deleted/);
  assert.match(said[1].text, /cannot be read/);
});

test('a real .mousecrew still takes the avatar and still deletes it', async (t) => {
  const work = workspaceDir(t);
  const { put, remove, said } = await serve(t, { workDir: work });

  assert.equal((await put()).status, 200);
  assert.deepEqual(fs.readFileSync(path.join(work, '.mousecrew', 'avatars', 'w.png')), png(1, 1));
  assert.equal((await remove()).status, 204);
  assert.equal(fs.existsSync(path.join(work, '.mousecrew', 'avatars', 'w.png')), false);
  assert.equal(said.length, 0);
});

test('a delete with no .mousecrew answers 204 and does not create one', async (t) => {
  const work = workspaceDir(t);
  const { remove, said } = await serve(t, { workDir: work });

  assert.equal((await remove()).status, 204);
  assert.equal(fs.existsSync(path.join(work, '.mousecrew')), false);
  assert.equal(said.length, 0);
});

for (const kind of linkKinds()) {
  test(`a workspace reached through a ${kind} link still takes the avatar in the real directory`, async (t) => {
    const root = workspaceDir(t);
    const real = path.join(root, 'real');
    const viaLink = path.join(root, 'via-link');
    fs.mkdirSync(real);
    if (!makeLink(kind, real, viaLink)) return t.skip(LINK_SKIP);
    const { put, said } = await serve(t, { workDir: viaLink });

    assert.equal((await put()).status, 200);
    assert.deepEqual(fs.readFileSync(path.join(real, '.mousecrew', 'avatars', 'w.png')), png(1, 1));
    assert.equal(said.length, 0);
  });
}