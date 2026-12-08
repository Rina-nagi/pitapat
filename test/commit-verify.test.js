const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { shellQuote } = require('./shell-quote');
const { execFileSync } = require('child_process');
const {
  verifyCommit,
  verifyCommitForRepo,
  reposForOrder,
  commitInDeployTree,
  makeVerifyBudget,
} = require('../src/lib/commit-verify');

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-git-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  return dir;
}

function commitFile(dir, name, body) {
  fs.writeFileSync(path.join(dir, name), body);
  git(dir, 'add', name);
  git(dir, 'commit', '-q', '-m', `add ${name}`);
  return git(dir, 'rev-parse', 'HEAD');
}

test('a malformed sha is refused before any git runs', () => {
  assert.deepEqual(verifyCommit('not-a-sha', ['/nonexistent']), { verified: false, reason: 'malformed-commit' });
  assert.deepEqual(verifyCommit('', ['/nonexistent']), { verified: false, reason: 'malformed-commit' });
});

test('with no repos configured it says so rather than guessing', () => {
  assert.deepEqual(verifyCommit('abc1234', []), { verified: false, reason: 'no-repos-configured' });
});

test('a missing repo mapping and an explicit empty mapping stay distinct', () => {
  const configured = { desktop: [] };
  assert.deepEqual(
    verifyCommitForRepo('abc1234', 'unknown', configured),
    { verified: false, reason: 'no-repos-configured' },
  );
  assert.deepEqual(
    verifyCommitForRepo('abc1234', 'desktop', configured),
    { verified: false, reason: 'repo-not-cloned-on-this-machine' },
  );
});

test('deployment verification rejects malformed commits before invoking git', () => {
  assert.deepEqual(
    commitInDeployTree('--upload-pack=bad', '/nonexistent'),
    { ok: false, reason: 'malformed-commit' },
  );
});

test('a commit that exists nowhere locally is unverified, never assumed', () => {
  const repo = makeRepo();
  commitFile(repo, 'a.txt', 'hello');
  const r = verifyCommit('0'.repeat(40), [repo], { requireOnOrigin: false });
  assert.equal(r.verified, false);
  assert.equal(r.reason, 'commit-not-found-locally');
});

test('a real commit yields the file list git actually recorded', () => {
  const repo = makeRepo();
  commitFile(repo, 'one.txt', '1');
  const sha = commitFile(repo, 'two.txt', '2');
  const r = verifyCommit(sha, [repo], { requireOnOrigin: false });
  assert.equal(r.verified, true);
  assert.equal(r.commit, sha);
  assert.deepEqual(r.files, ['two.txt']);
});

test('a local commit with no remote keeps its full sha and file list without claiming verification', () => {
  const repo = makeRepo();
  const sha = commitFile(repo, 'local-only.txt', 'x');
  const r = verifyCommit(sha, [repo], { allowNoRemote: true });
  assert.deepEqual(r, {
    verified: false,
    reason: 'no-remote',
    commit: sha,
    repo,
    files: ['local-only.txt'],
  });
});

test('delivery options add no-remote and root files without changing legacy callers', () => {
  const repo = makeRepo();
  const sha = commitFile(repo, 'root.txt', 'root');
  git(repo, 'update-ref', 'refs/remotes/origin/main', sha);

  assert.deepEqual(verifyCommit(sha, [repo]), {
    verified: true,
    commit: sha,
    repo,
    files: [],
  });
  assert.deepEqual(verifyCommit(sha, [repo], { allowNoRemote: true }), {
    verified: false,
    reason: 'no-remote',
    commit: sha,
    repo,
    files: ['root.txt'],
  });
});

test('failure to list remotes is treated as having a remote', (t) => {
  const repo = makeRepo();
  const sha = commitFile(repo, 'tracked.txt', 'tracked');
  git(repo, 'update-ref', 'refs/remotes/origin/main', sha);
  const realGit = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
    .split(/\r?\n/)[0].trim();
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-fake-git-'));
  const fakeGit = path.join(fakeBin, 'git');
  const previousPath = process.env.PATH;
  const previousNodeOptions = process.env.NODE_OPTIONS;
  if (process.platform === 'win32') {
    // execFile only starts real executables, never .cmd/.bat (libuv appends .exe/.com), so the
    // fake is node.exe itself (hard link) plus a preload that rewrites argv before node parses it.
    const fakeGitExe = `${fakeGit}.exe`;
    try { fs.linkSync(process.execPath, fakeGitExe); } catch { fs.copyFileSync(process.execPath, fakeGitExe); }
    const preload = path.join(fakeBin, 'fake-git.js');
    // node parses the leading `-C <repo>` as its own --conditions flag and swaps the
    // first remaining token for its resolved path, so rebuild what production passed.
    fs.writeFileSync(preload, [
      "const path = require('node:path');",
      "const { execFileSync } = require('node:child_process');",
      'const args = process.argv.slice(1);',
      'args[0] = path.basename(args[0]);',
      `if (args[0] !== '-C') args.unshift('-C', ${JSON.stringify(repo)});`,
      "if (args[2] === 'remote') process.exit(2);",
      'try {',
      `  execFileSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });`,
      '  process.exit(0);',
      '} catch (error) {',
      "  process.exit(typeof error.status === 'number' ? error.status : 1);",
      '}',
      '',
    ].join('\n'));
    // NODE_OPTIONS parsing eats backslashes inside the quotes, so hand node a
    // forward-slash path (Windows module resolution accepts it).
    process.env.NODE_OPTIONS = `${previousNodeOptions ? `${previousNodeOptions} ` : ''}--require "${preload.replaceAll('\\', '/')}"`;
  } else {
    fs.writeFileSync(fakeGit, [
      '#!/bin/sh',
      'if [ "$3" = "remote" ]; then exit 2; fi',
      `exec ${shellQuote(realGit)} "$@"`,
      '',
    ].join('\n'));
    fs.chmodSync(fakeGit, 0o755);
  }
  process.env.PATH = `${fakeBin}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
    // Windows 上刚被起的假 git.exe 映像和扫描句柄释放得比 rmSync 慢一拍：删它的目录会 EBUSY。
    // 重试到它退干净；真删不掉照样抛。
    fs.rmSync(fakeBin, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  const r = verifyCommit(sha, [repo], { allowNoRemote: true, timeoutMs: 10000 });
  assert.equal(r.verified, true, JSON.stringify(r));
  assert.equal(r.reason, undefined);
});

test('project repositories are a fallback when the order has no verifyRepos mapping', () => {
  const projects = {
    find: id => id === 'project-one' ? { id } : null,
    present: row => ({ ...row, repos: ['/tmp/one', '/tmp/two'] }),
  };
  assert.deepEqual(reposForOrder(
    { project_id: 'project-one', repo: 'legacy' },
    { legacy: ['/tmp/legacy'] },
    projects,
  ), {
    paths: ['/tmp/legacy'], known: true,
  });
  assert.deepEqual(reposForOrder({ project_id: 'project-one' }, {}, projects), {
    paths: ['/tmp/one', '/tmp/two'], known: true,
  });
  assert.deepEqual(reposForOrder({ project_id: 'missing' }, {}, projects), {
    paths: [], reason: 'no-repos-configured', known: false,
  });
});

test('existing locally is not the same as pushed', () => {
  // A dev clone can hold commits nobody else can see. Reporting those as verified would
  // be a lie with a receipt attached.
  const repo = makeRepo();
  const sha = commitFile(repo, 'local-only.txt', 'x');
  const r = verifyCommit(sha, [repo]);   // requireOnOrigin defaults to true
  assert.equal(r.verified, false);
  assert.equal(r.reason, 'commit-not-on-origin');
});

test('a merge commit does not report zero files', () => {
  // diff-tree in its single-argument form prints nothing for a merge, which would quietly
  // record "this merge changed no files" — the most convincing kind of wrong.
  const repo = makeRepo();
  commitFile(repo, 'base.txt', 'base');
  git(repo, 'checkout', '-q', '-b', 'side');
  commitFile(repo, 'from-side.txt', 'side');
  git(repo, 'checkout', '-q', 'main');
  commitFile(repo, 'from-main.txt', 'main');
  git(repo, 'merge', '--no-ff', '-q', 'side', '-m', 'merge side');
  const sha = git(repo, 'rev-parse', 'HEAD');

  const r = verifyCommit(sha, [repo], { requireOnOrigin: false });
  assert.equal(r.verified, true);
  assert.ok(r.files.length > 0, 'a merge that brought in a file must not report an empty list');
  assert.ok(r.files.includes('from-side.txt'));
});

test('it searches the configured clones in order and reports which one hit', () => {
  const empty = makeRepo();
  commitFile(empty, 'unrelated.txt', 'x');
  const real = makeRepo();
  const sha = commitFile(real, 'target.txt', 'y');
  const r = verifyCommit(sha, [empty, real], { requireOnOrigin: false });
  assert.equal(r.verified, true);
  assert.equal(r.repo, real);
});

test('the verification budget limits how often git may be forked', () => {
  // The transition endpoint is reachable by anyone with the token, and two legal edges
  // can be pushed back and forth forever. Each verification forks git synchronously, so
  // an unbounded loop stalls the whole event loop.
  const take = makeVerifyBudget({ limit: 3, windowMs: 1000 });
  assert.equal(take(1000), true);
  assert.equal(take(1000), true);
  assert.equal(take(1000), true);
  assert.equal(take(1000), false, 'over budget');
  assert.equal(take(2500), true, 'window has rolled');
});
