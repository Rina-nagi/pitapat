const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { toolPython: PYTHON, flags: PYTHON_FLAGS } = require('./system-python');

// 「排队先挂号」两份测试共用的现场：同命令等待文件的门禁、名额/锁目录、几份真 git 仓。

const ROOT = path.resolve(__dirname, '..');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');

function tmpdir(t, prefix = 'tool-test-run-yield-', cleanup = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (cleanup) t.after(() => removeTree(dir));
  return dir;
}

async function removeTree(dir) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 40) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

async function waitFor(check, message, turns = 500) {
  for (let i = 0; i < turns; i += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

function git(cwd, args, env) {
  const out = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
}

// 名额目录、同命令锁目录共用一份；每个仓一个真 git 仓（同命令钥匙按项目根提交认）。
function makeScene(t, count, env0) {
  const tmp = tmpdir(t, 'tool-test-run-yield-', false);
  const env = {
    ...env0,
    HOME: path.join(tmp, 'outer-home'),
    TMPDIR: path.join(tmp, 'locks'),
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
    // 这两份测的是普通队的让名额排法，把快车道钉死（小份阈值 0：历史再短也只走普通道）。
    // 不钉的话同命令的前一份一跑完写下历史，让着的那份下轮排号就被判成小份绕走快车道，
    // 别的命令那份立刻拿到空名额——合法、但「别命令的没起来」这类断言就变机率红。
    // 快车道的排法（含让着的小份不占位）tool-test-run-fast-lane.test.js 自己有一整套。
    MOUSECREW_TEST_RUN_SMALL_SECONDS: '0',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  fs.mkdirSync(env.HOME);
  fs.mkdirSync(env.TMPDIR);
  fs.mkdirSync(env.MOUSECREW_TEST_RUN_SLOT_DIR);
  if (process.platform === 'win32') {
    Object.assign(env, {
      USERPROFILE: env.HOME, APPDATA: env.HOME, LOCALAPPDATA: env.HOME,
      TEMP: env.TMPDIR, TMP: env.TMPDIR, SystemRoot: process.env.SystemRoot,
    });
  }
  const repos = [];
  for (let i = 0; i < count; i += 1) {
    const repo = path.join(tmp, `repo-${i}`);
    fs.mkdirSync(repo);
    git(repo, ['init', '-q', '-b', 'main'], env);
    fs.writeFileSync(path.join(repo, 'a.txt'), `repo-${i}\n`);
    git(repo, ['add', 'a.txt'], env);
    git(repo, ['commit', '-qm', 'init'], env);
    repos.push(repo);
  }
  const scene = { tmp, env, repos, abort: path.join(tmp, 'abort'), processes: [] };
  t.after(async () => {
    try { fs.writeFileSync(scene.abort, 'abort'); } catch {}
    for (const run of scene.processes) {
      for (const pid of startedPids(run.repo)) releasePid(run.repo, pid);
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
    }
    await Promise.allSettled(scene.processes.map(run => run.closed));
    await removeTree(tmp);
  });
  return scene;
}

// 每份跑着的命令写 started-<pid>、等自己的 release-<pid>（命令里带 repo 路径：同一 repo 里两次
// 起跑是同一条命令，不同 repo 是不同的钥匙）
function gatedRun(t, scene, index) {
  const repo = scene.repos[index];
  // 第三个退出条件：场景目录没了（t.after 删完）也退——wrapper 被强收在 abort 写之前、
  // 命令起在删目录之后时，少了这一条它就轮询到永远。
  const script = [
    'import os,time',
    'pid = os.getpid()',
    `open(os.path.join(${JSON.stringify(repo)}, 'started-%d' % pid), 'w').write(str(pid))`,
    `while not os.path.exists(os.path.join(${JSON.stringify(repo)}, 'release-%d' % pid)) and not os.path.exists(${JSON.stringify(scene.abort)}) and os.path.isdir(${JSON.stringify(repo)}): time.sleep(0.01)`,
  ].join('\n');
  const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', script], {
    cwd: repo, env: scene.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, repo, output: '' };
  child.stdout.on('data', chunk => { run.output += chunk; });
  child.stderr.on('data', chunk => { run.output += chunk; });
  run.closed = once(child, 'close');
  scene.processes.push(run);
  return run;
}

const startedPids = repo => fs.readdirSync(repo)
  .filter(name => /^started-\d+$/.test(name))
  .map(name => Number(name.slice('started-'.length)));

const releasePid = (repo, pid) =>
  fs.writeFileSync(path.join(repo, `release-${pid}`), 'release');

const releaseAll = repo => startedPids(repo).forEach(pid => releasePid(repo, pid));

const entriesOf = scene => fs.readdirSync(scene.env.MOUSECREW_TEST_RUN_SLOT_DIR)
  .filter(name => /^queue-\d{12}\.wait$/.test(name)).sort();

// 挂号时 .wait 里写着「钥匙 时刻 cwd 命令」：cwd 是 repo 路径，照它认谁的号。
// Windows 上别人锁着的文件可能读不出内容，读不出的跳过（那几格断言只在 POSIX 上打）。
const entriesFor = (scene, repo) => entriesOf(scene).filter(name => {
  try {
    const fd = fs.openSync(path.join(scene.env.MOUSECREW_TEST_RUN_SLOT_DIR, name), 'r');
    try {
      const text = Buffer.alloc(4096);
      const n = fs.readSync(fd, text, 0, text.length, 1);
      return text.toString('utf8', 0, n).includes(repo);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
});

module.exports = {
  ROOT, TEST_RUN, tmpdir, removeTree, waitFor,
  makeScene, gatedRun, startedPids, releasePid, releaseAll, entriesOf, entriesFor,
};
