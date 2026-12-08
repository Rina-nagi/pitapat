const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { tmpdir, removeTree, waitFor, envFor } = require('./tool-test-run-windows-helpers');

function git(cwd, args, env) {
  const out = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

function gitEnv(env) {
  return {
    ...env, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
}

function initRepo(t, dir, env, content) {
  fs.mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main'], gitEnv(env));
  fs.writeFileSync(path.join(dir, 'a.txt'), content);
  git(dir, ['add', 'a.txt'], gitEnv(env));
  git(dir, ['commit', '-qm', 'init'], gitEnv(env));
}

test('test-run：同项目不同克隆的同一条命令互排，放掉才接上', { timeout: 30_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t, 'tool-test-run-clone-', false);
  const env = envFor(tmp);
  const src = path.join(tmp, 'src');
  const clone = path.join(tmp, 'clone');
  initRepo(t, src, env, 'same-project\n');
  git(tmp, ['clone', '-q', src, clone], gitEnv(env));
  const release = path.join(tmp, 'release');
  const children = [];
  const closed = [];
  t.after(async () => {
    try { fs.writeFileSync(release, 'release'); } catch {}
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.allSettled(closed);
    await removeTree(tmp);
  });
  const spawnAt = (repo, argv) => {
    const child = spawn(PYTHON, argv, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    closed.push(once(child, 'close').then(([code]) => code));
    return child;
  };
  const script = [
    'import os,time',
    `open(${JSON.stringify('started')},'w').write(str(os.getpid()))`,
    `while not os.path.exists(${JSON.stringify(release)}): time.sleep(0.01)`,
  ].join('\n');
  const args = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', script];
  spawnAt(src, args);
  await waitFor(() => fs.existsSync(path.join(src, 'started')), '第一份同命令没起', 400);
  const second = spawnAt(clone, args);
  let secondOut = '';
  second.stdout.on('data', chunk => { secondOut += chunk; });
  second.stderr.on('data', chunk => { secondOut += chunk; });
  await waitFor(() => secondOut.includes('同项目同命令'), '克隆里的同命令没报排队：' + secondOut);
  assert.ok(!fs.existsSync(path.join(clone, 'started')), '克隆里的同命令没等就起了');
  fs.writeFileSync(release, 'release');
  await waitFor(() => fs.existsSync(path.join(clone, 'started')), '放掉以后克隆里那份没接上', 400);
  assert.deepEqual(await Promise.all(closed), [0, 0], secondOut);
});

test('test-run：不同项目（根提交不同）的同一条命令不互排', { timeout: 30_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t, 'tool-test-run-proj-', false);
  const env = envFor(tmp);
  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');
  initRepo(t, repoA, env, 'project-a\n');
  initRepo(t, repoB, env, 'project-b\n');
  const release = path.join(tmp, 'release');
  const script = [
    'import os,time',
    `open(${JSON.stringify('started')},'w').write(str(os.getpid()))`,
    `while not os.path.exists(${JSON.stringify(release)}): time.sleep(0.01)`,
  ].join('\n');
  const args = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', script];
  const children = [];
  const closed = [];
  t.after(async () => {
    try { fs.writeFileSync(release, 'release'); } catch {}
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.allSettled(closed);
    await removeTree(tmp);
  });
  const spawnAt = repo => {
    const child = spawn(PYTHON, args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    closed.push(once(child, 'close').then(([code]) => code));
    return child;
  };
  spawnAt(repoA);
  await waitFor(() => fs.existsSync(path.join(repoA, 'started')), '第一份没起', 400);
  const second = spawnAt(repoB);
  let secondOut = '';
  second.stdout.on('data', chunk => { secondOut += chunk; });
  second.stderr.on('data', chunk => { secondOut += chunk; });
  await waitFor(() => fs.existsSync(path.join(repoB, 'started')), '不同项目的同命令被同命令锁挡住了：' + secondOut, 400);
  assert.doesNotMatch(secondOut, /同项目同命令/);
  fs.writeFileSync(release, 'release');
  assert.deepEqual(await Promise.all(closed), [0, 0], secondOut);
});

test('test-run：repo_identity——多根仓和它合并前的克隆是同一个项目', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const env = envFor(tmp);
  const src = path.join(tmp, 'src');
  const clone = path.join(tmp, 'clone');
  const other = path.join(tmp, 'other');
  initRepo(t, src, env, 'main-line\n');
  git(tmp, ['clone', '-q', src, clone], gitEnv(env));
  initRepo(t, other, env, 'unrelated\n');
  fs.renameSync(path.join(other, 'a.txt'), path.join(other, 'b.txt'));
  git(other, ['add', '-A'], gitEnv(env));
  git(other, ['commit', '-qm', 'rename'], gitEnv(env));
  git(src, ['remote', 'add', 'other', other], gitEnv(env));
  git(src, ['fetch', '-q', 'other'], gitEnv(env));
  git(src, ['merge', '-q', '--allow-unrelated-histories', '-m', 'merge', 'other/main'], gitEnv(env));
  const probe = [
    'import importlib.util, json, sys',
    `spec = importlib.util.spec_from_file_location('tr', ${JSON.stringify(TEST_RUN)})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'print(json.dumps([mod.repo_identity(d) for d in sys.argv[1:]]))',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe, src, clone], {
    cwd: tmp, env, encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stderr);
  const [merged, cloned] = JSON.parse(out.stdout);
  assert.equal(merged, cloned, `多根仓和克隆不该是两把锁：${merged} vs ${cloned}`);
  assert.match(merged, /^project:/);

  const unborn = path.join(tmp, 'unborn');
  const unbornClone = path.join(tmp, 'unborn-clone');
  fs.mkdirSync(unborn);
  git(unborn, ['init', '-q', '-b', 'main'], gitEnv(env));
  git(tmp, ['clone', '-q', unborn, unbornClone], gitEnv(env));
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  const out2 = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe, unborn, unbornClone, plain], {
    cwd: tmp, env, encoding: 'utf8',
  });
  assert.equal(out2.status, 0, out2.stderr);
  const [unbornId, unbornCloneId, plainId] = JSON.parse(out2.stdout);
  assert.match(unbornId, /^common:/);
  assert.match(plainId, /^dir:/);
  assert.notEqual(unbornId, plainId);
});
