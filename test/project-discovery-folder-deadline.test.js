const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, createRepo, folderScanService } = require('./project-discovery-helpers.cjs');
const { gitMainRepoAsync } = require('../src/lib/git-main-repo');

function settlesWithin(promise, ms) {
  let timer;
  return Promise.race([
    promise.then(() => true),
    new Promise(resolve => { timer = setTimeout(resolve, ms, false); }),
  ]).finally(() => clearTimeout(timer));
}

test('folder scan honors the deadline and the directory limit with truncated results', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-folder-scan-limits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let index = 0; index < 10; index += 1) {
    createRepo(path.join(root, `repo-${index}`));
    fs.mkdirSync(path.join(root, `flat-${index}`));
  }
  const fakeResolve = async directory => {
    if (!fs.existsSync(path.join(directory, '.git'))) {
      const error = new Error('not a repo');
      error.code = 'invalid_repo';
      throw error;
    }
    return fs.promises.realpath(directory);
  };

  // dirLimit counts directories read, not repos found. With 20 depth-1 entries
  // and a cap of 13 reads (root + 12 children) the scan stops mid-walk: whatever
  // repos were found so far come back with truncated: true.
  const limited = await folderScanService(root, { dirLimit: 13, resolveRepo: fakeResolve }).scan(root);
  assert.equal(limited.truncated, true);
  assert.ok(limited.candidates.length > 0 && limited.candidates.length < 10);

  const timedRoot = path.join(root, 'timed');
  fs.mkdirSync(path.join(timedRoot, 'nested', 'deeper'), { recursive: true });
  createRepo(path.join(timedRoot, 'nested', 'deeper', 'repo'));
  const originalReadDir = fs.promises.readdir;
  fs.promises.readdir = (directory, ...args) => new Promise(
    resolve => setTimeout(() => resolve(originalReadDir(directory, ...args)), 25),
  );
  t.after(() => { fs.promises.readdir = originalReadDir; });
  const timed = await folderScanService(timedRoot, {
    requestTimeoutMs: 30,
    resolveRepo: fakeResolve,
  }).scan(timedRoot);
  assert.equal(timed.truncated, true);
  assert.deepEqual(timed.candidates, []);

  // Repos found before the deadline still come back, with the REAL git main-repo
  // resolver: the walk (in name order) holds at 'zzy-gate' until one repo has
  // resolved, then the clock moves to 50 ms before the deadline, so only the
  // 3 s read of 'zzz-slow' trips it — the already-folded repos come back with
  // truncated instead of being thrown away, however slow git starts here.
  // The deadline is the one scan() computed from its own first clock read, so
  // a pause before the scan starts cannot leave extra time on it.
  const kept = path.join(root, 'kept');
  for (let index = 0; index < 10; index += 1) createRepo(path.join(kept, `r-${index}`));
  fs.mkdirSync(path.join(kept, 'zzy-gate'));
  fs.mkdirSync(path.join(kept, 'zzz-slow'));
  const requestTimeoutMs = 60_000;
  let skew = 0;
  let scanStart = null;
  const now = () => {
    const at = Date.now() + skew;
    scanStart ??= at;
    return at;
  };
  let markResolved;
  const firstResolved = new Promise(resolve => { markResolved = resolve; });
  const resolveRepo = async (directory, options) => {
    const repo = await gitMainRepoAsync(directory, options);
    markResolved();
    return repo;
  };
  let gate = 'never reached';
  const byName = (left, right) => {
    const a = typeof left === 'string' ? left : left.name;
    const b = typeof right === 'string' ? right : right.name;
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const originalReadDir2 = fs.promises.readdir;
  fs.promises.readdir = async (directory, ...args) => {
    const name = path.basename(String(directory));
    if (name === 'zzy-gate') {
      gate = await settlesWithin(firstResolved, 20_000)
        ? 'a repo resolved first' : 'no repo resolved within 20 s';
      skew = scanStart + requestTimeoutMs - 50 - Date.now();
    }
    if (name === 'zzz-slow') await new Promise(resolve => setTimeout(resolve, 3000));
    return [...await originalReadDir2(directory, ...args)].sort(byName);
  };
  t.after(() => { fs.promises.readdir = originalReadDir2; });
  const partial = await folderScanService(kept, { requestTimeoutMs, now, resolveRepo }).scan(kept);
  assert.equal(gate, 'a repo resolved first', 'a repo resolved before the walk passed zzy-gate');
  assert.equal(partial.truncated, true);
  assert.ok(partial.candidates.length >= 1, 'repos found before the limit still come back');

  // A deadline that lands during the RESOLVE phase (walk already finished) is
  // also truncation, not a silent full answer: timed-out resolves drop out and
  // the truncated flag still reports the scan was cut short.
  const resolveRoot = path.join(root, 'resolve-timed');
  createRepo(path.join(resolveRoot, 'one'));
  createRepo(path.join(resolveRoot, 'two'));
  let resolved = 0;
  const timedOut = await folderScanService(resolveRoot, {
    resolveRepo: async directory => {
      resolved += 1;
      if (resolved === 1) {
        const error = new Error('git timed out');
        error.code = 'git_timeout';
        throw error;
      }
      return fs.promises.realpath(directory);
    },
  }).scan(resolveRoot);
  assert.equal(timedOut.truncated, true);
  assert.deepEqual(
    timedOut.skipped,
    [{ source: 'git', reason: 'timeout', count: 1 }],
  );
});
