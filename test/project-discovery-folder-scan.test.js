const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gitMainRepo } = require('../src/lib/git-main-repo');
const perms = require('./permission-fixture');
const { git, createRepo, folderScanService, createProjectFolderScan } = require('./project-discovery-helpers.cjs');

test('folder scan finds repositories three levels down but not four, and never descends past .git', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-depth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deep3 = createRepo(path.join(root, 'a', 'b', 'c'));
  createRepo(path.join(root, 'x', 'y', 'z', 'w'));
  const shallow = createRepo(path.join(root, 'top'));
  const nested = createRepo(path.join(root, 'outer'));
  createRepo(path.join(nested, 'inner'));
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);

  const result = await folderScanService(root).scan(root);
  assert.equal(result.rootIsRepo, false);
  assert.deepEqual(result.candidates.map(candidate => candidate.repo).sort(),
    [deep3, shallow, nested].sort());
  const dirs = Object.fromEntries(result.candidates.map(candidate => [candidate.repo, candidate.dirs]));
  assert.deepEqual(dirs[deep3], [deep3]);
  assert.equal(result.candidates.every(candidate => Array.isArray(candidate.dirs)
    && Array.isArray(candidate.sources) && candidate.sources.length === 0), true);
});

test('folder scan merges worktrees into their main repository and counts attached ones', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-worktree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = createRepo(path.join(root, 'main'));
  const worktree = path.join(root, 'worktree');
  git(main, 'worktree', 'add', '-q', '-b', 'scan-worktree', worktree);
  const attached = createRepo(path.join(root, 'attached'));
  const attachedWorktree = path.join(root, 'attached-wt');
  git(attached, 'worktree', 'add', '-q', '-b', 'scan-attached', attachedWorktree);

  const result = await folderScanService(root, {
    projects: { attachedRepos: () => [gitMainRepo(attached)] },
  }).scan(root);
  assert.equal(result.attachedCount, 1);
  assert.deepEqual(result.candidates.map(candidate => candidate.repo), [main]);
  assert.deepEqual(result.candidates[0].dirs, [main, fs.realpathSync(worktree)].sort());
  assert.equal(result.truncated, false);
});

test('folder scan skips symlinks, dot-directories, and skip-list directories', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-skip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  createRepo(path.join(root, 'node_modules', 'dep'));
  createRepo(path.join(root, '.hidden', 'secret'));
  createRepo(path.join(root, 'Library', 'lib'));
  createRepo(path.join(root, 'vendor', 'vendored'));
  const real = createRepo(path.join(root, 'real'));
  const elsewhere = path.join(root, '..', `${path.basename(root)}-elsewhere`);
  const outside = createRepo(path.join(elsewhere, 'outside'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  fs.symlinkSync(real, path.join(root, 'linked'), 'dir');
  fs.symlinkSync(path.join(root, 'linked'), path.join(root, 'double'), 'dir');
  fs.symlinkSync(elsewhere, path.join(root, 'escape'), 'dir');

  const result = await folderScanService(root).scan(root);
  assert.deepEqual(result.candidates.map(candidate => candidate.repo), [real]);
  assert.equal(result.candidates.some(candidate => candidate.repo === outside), false);
});

test('folder scan treats a root inside a repository as that repository only', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-inside-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = createRepo(path.join(root, 'project'));
  const subdir = path.join(repo, 'src', 'deep');
  fs.mkdirSync(subdir, { recursive: true });
  createRepo(path.join(root, 'sibling'));

  const result = await folderScanService(root).scan(subdir);
  assert.equal(result.rootIsRepo, true);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].repo, repo);
  assert.deepEqual(result.candidates[0].dirs, [subdir]);
  assert.equal(result.truncated, false);
});

test('folder scan reports unreadable children and validates the root', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-errors-'));
  const sealed = path.join(root, 'sealed');
  t.after(() => {
    for (const directory of [sealed, path.join(root, 'locked')]) {
      try { perms.allow(directory, 0o755); } catch { /* missing */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const locked = path.join(root, 'locked');
  fs.mkdirSync(locked);
  perms.restrict(locked, 0o000);
  createRepo(path.join(root, 'ok'));

  const service = folderScanService(root);
  const result = await service.scan(root);
  if (process.getuid && process.getuid() === 0) {
    assert.equal(result.unreadableCount, 0);
  } else {
    assert.equal(result.unreadableCount, 1);
    assert.deepEqual(result.candidates.map(candidate => candidate.repo), [fs.realpathSync(path.join(root, 'ok'))]);
  }

  await assert.rejects(service.scan('relative/path'), { code: 'invalid_root', statusCode: 400 });
  await assert.rejects(service.scan(42), { code: 'invalid_root', statusCode: 400 });
  await assert.rejects(service.scan(path.join(root, 'missing')), { code: 'root_not_found', statusCode: 404 });
  await assert.rejects(service.scan(path.join(root, 'ok', 'tracked.txt')), { code: 'root_not_directory', statusCode: 400 });
  fs.mkdirSync(sealed);
  perms.restrict(sealed, 0o000);
  if (!(process.getuid && process.getuid() === 0)) {
    await assert.rejects(service.scan(sealed), { code: 'root_unreadable', statusCode: 403 });

    // A subdirectory inside a repository can still be git-resolved (execute-only
    // is enough for rev-parse) while being unlistable: the root read check must
    // fire before the rootIsRepo answer.
    const repo = createRepo(path.join(root, 'sealed-in-repo'));
    const sealedSub = path.join(repo, 'sub');
    fs.mkdirSync(sealedSub);
    perms.restrict(sealedSub, 0o111);
    try {
      await assert.rejects(service.scan(sealedSub), { code: 'root_unreadable', statusCode: 403 });
    } finally {
      perms.allow(sealedSub, 0o755);
    }
  }

  // A deadline spent INSIDE root handling is truncation, not a permission
  // fault: stat / realpath / readdir each exhausted on a fully readable
  // directory must answer truncated:true, never 403 root_unreadable.
  const timedRoot = path.join(root, 'timed-root');
  fs.mkdirSync(timedRoot);
  const ops = [
    ['stat', 'stat'],
    ['realpath', 'realpath'],
    ['readdir', 'readdir'],
  ];
  for (const [label, method] of ops) {
    const original = fs.promises[method];
    fs.promises[method] = (...args) => new Promise(
      resolve => setTimeout(() => resolve(original(...args)), 120),
    );
    try {
      const timedOut = await folderScanService(root, { requestTimeoutMs: 40 }).scan(timedRoot);
      assert.deepEqual(
        {
          rootIsRepo: timedOut.rootIsRepo,
          candidates: timedOut.candidates,
          truncated: timedOut.truncated,
        },
        { rootIsRepo: false, candidates: [], truncated: true },
        `${method} spending the deadline must truncate, not pretend 403`,
      );
    } finally {
      fs.promises[method] = original;
    }
  }
});

test('folder scan reports missing git once and does not list candidates', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-nogit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'looks-like-repo', '.git'), { recursive: true });

  const result = await folderScanService(root, {
    resolveRepo: async () => {
      const error = new Error('missing');
      error.code = 'git_unavailable';
      throw error;
    },
  }).scan(root);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.skipped, [{ source: 'git', reason: 'no-git', count: 1 }]);
});

test('folder scan excludes the app home and the home directory itself', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-owned-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const workspaceRoot = path.join(root, 'ws');
  const dataDir = path.join(root, 'data');
  createRepo(path.join(workspaceRoot, 'internal'));
  createRepo(path.join(dataDir, 'internal'));
  const kept = createRepo(path.join(root, 'kept'));

  const result = await createProjectFolderScan({
    projects: { attachedRepos: () => [] },
    homeDir, workspaceRoot, dataDir,
  }).scan(root);
  assert.deepEqual(result.candidates.map(candidate => candidate.repo), [kept]);

  const fromHome = await createProjectFolderScan({
    projects: { attachedRepos: () => [] }, homeDir: kept,
  }).scan(path.dirname(kept));
  assert.equal(fromHome.candidates.every(candidate => candidate.repo !== kept), true);
});

test('folder scan from the home directory still finds repositories inside it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const underHome = createRepo(path.join(homeDir, 'code', 'project'));

  const service = createProjectFolderScan({
    projects: { attachedRepos: () => [] }, homeDir,
  });
  const result = await service.scan(homeDir);
  assert.equal(result.rootIsRepo, false);
  assert.deepEqual(result.candidates.map(candidate => candidate.repo), [underHome]);

  // A home that IS a repository still answers rootIsRepo but lists no candidate:
  // the exact home path is barred, repositories under it are not.
  const repoHome = createRepo(path.join(root, 'repo-home'));
  const repoHomeScan = await createProjectFolderScan({
    projects: { attachedRepos: () => [] }, homeDir: repoHome,
  }).scan(repoHome);
  assert.equal(repoHomeScan.rootIsRepo, true);
  assert.deepEqual(repoHomeScan.candidates, []);
});
