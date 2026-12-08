const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { gitMainRepo, gitMainRepoAsync } = require('../src/lib/git-main-repo');

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

test('git main repo accepts a normal repository subdirectory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-git-main-nested-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'main');
  const nested = path.join(main, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });
  git(main, 'init', '-q', '-b', 'main');

  assert.equal(gitMainRepo(nested), fs.realpathSync(main));
});

test('sync and async git owners fold a linked worktree and its subdirectory back to the main worktree', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-git-main-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'main');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'test@example.com');
  git(main, 'config', 'user.name', 'test');
  fs.writeFileSync(path.join(main, 'one.txt'), 'one');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'one');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', worktree);
  const nested = path.join(worktree, 'nested');
  fs.mkdirSync(nested);

  assert.equal(gitMainRepo(nested), fs.realpathSync(main));
  assert.equal(await gitMainRepoAsync(nested), fs.realpathSync(main));
});

test('the asynchronous git owner does not block the event loop and reports deadline timeout', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-git-timeout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const directory = path.join(root, 'repo');
  fs.mkdirSync(bin);
  fs.mkdirSync(directory);
  const fakeGit = path.join(bin, 'git');
  const originalPath = process.env.PATH;
  const originalNodeOptions = process.env.NODE_OPTIONS;
  if (process.platform === 'win32') {
    // execFile only starts real executables (.exe/.com, never .cmd), so the slow fake git is
    // node.exe itself plus a preload that blocks before node parses the fake argv.
    const slow = path.join(bin, 'slow-git.js');
    fs.writeFileSync(slow, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);\n');
    try { fs.linkSync(process.execPath, `${fakeGit}.exe`); } catch { fs.copyFileSync(process.execPath, `${fakeGit}.exe`); }
    // NODE_OPTIONS parsing eats backslashes inside the quotes, so hand node a
    // forward-slash path (Windows module resolution accepts it).
    process.env.NODE_OPTIONS = `${originalNodeOptions ? `${originalNodeOptions} ` : ''}--require "${slow.replaceAll('\\', '/')}"`;
  } else {
    fs.writeFileSync(fakeGit, '#!/bin/sh\n/bin/sleep 1\n');
    fs.chmodSync(fakeGit, 0o755);
  }
  process.env.PATH = bin;
  try {
    let ticked = false;
    setTimeout(() => { ticked = true; }, 10);
    const pending = gitMainRepoAsync(directory, { deadline: Date.now() + 50 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(ticked, true);
    await assert.rejects(pending, { code: 'git_timeout' });
    fs.unlinkSync(process.platform === 'win32' ? `${fakeGit}.exe` : fakeGit);
    await assert.rejects(gitMainRepoAsync(directory), { code: 'git_unavailable' });
  } finally {
    process.env.PATH = originalPath;
    if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = originalNodeOptions;
  }
});

test('sync and async git owners return the on-disk spelling when the caller writes another case', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-git-case-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'RealCase', 'Repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  const swapped = path.join(root, 'realcase', 'repo');
  if (!fs.existsSync(swapped)) {
    t.skip(`这个文件系统分大小写（${root} 下换了大小写的写法找不到），造不出这一格`);
    return;
  }
  const onDisk = fs.realpathSync.native(repo);
  assert.equal(gitMainRepo(swapped), onDisk);
  assert.equal(await gitMainRepoAsync(swapped), onDisk);
});

test('git main repo rejects missing paths and ordinary directories', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-git-invalid-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const candidate of [path.join(root, 'missing'), root]) {
    assert.throws(() => gitMainRepo(candidate), error => (
      error.code === 'invalid_repo' && error.statusCode === 400
    ));
  }
});
