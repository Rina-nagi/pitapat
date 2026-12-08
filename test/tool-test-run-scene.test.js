const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { tmpdir, envFor } = require('./tool-test-run-windows-helpers');
const BASE_ENV = { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' };

function run(args, cwd, env) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, ...args], { cwd, env, encoding: 'utf8' });
}

function git(cwd, args, env) {
  const out = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

function makeRepo(t) {
  const repo = tmpdir(t);
  const env = {
    ...envFor(repo), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  git(repo, ['init', '-q', '-b', 'main'], env);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'x'], env);
  return { repo, env };
}

const isWin = process.platform === 'win32';

function makeClaude(directory) {
  fs.mkdirSync(directory);
  if (isWin) {
    fs.writeFileSync(path.join(directory, 'claude.cmd'), '@echo REAL-CLAUDE\r\n');
    return ['cmd', '/d', '/c', 'claude'];
  }
  fs.writeFileSync(path.join(directory, 'claude'), '#!/bin/sh\necho REAL-CLAUDE\nexit 0\n', { mode: 0o755 });
  return ['claude', '-p', 'hi'];
}

test('test-run：现场放假 claude 挡住命令里的 claude；--real-home 不加', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const claudeArgv = makeClaude(path.join(tmp, 'real-bin'));
  const pathParts = [path.join(tmp, 'real-bin'), PYTHON_PATH];
  if (isWin) pathParts.push(path.join(process.env.SystemRoot, 'System32'));
  const env = envFor(tmp, { PATH: pathParts.join(path.delimiter) });
  const probe = ['import os',
    'ccd = os.environ.get("CLAUDE_CONFIG_DIR", "none")',
    'print("ccd=" + ccd)',
    'print("ccd-dir=" + str(ccd != "none" and os.path.isdir(ccd)))'].join('\n');
  let out = run(['--', ...claudeArgv], tmp, env);
  assert.equal(out.status, 97, out.stdout + out.stderr);
  assert.match(out.stdout, isWin ? /FAKE-CLAUDE-BLOCKED/ : /FAKE-CLAUDE-BLOCKED -p hi/);
  out = run(['--', PYTHON, '-c', probe], tmp, env);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const ccdLine = out.stdout.split('\n').find(line => line.startsWith('ccd='));
  const ccd = ccdLine.slice('ccd='.length).trim();
  assert.ok(ccd.endsWith(path.sep + 'claude'), ccd);
  assert.match(out.stdout, /^ccd-dir=True$/m, ccd);

  out = run(['--env', `CLAUDE_CONFIG_DIR=${tmp}/my-conf`, '--', PYTHON, '-c', probe], tmp, env);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, new RegExp(`^ccd=${tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/my-conf$`, 'm'));
  out = run(['--real-home', '--', ...claudeArgv], tmp, env);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /REAL-CLAUDE/);
  out = run(['--real-home', '--', PYTHON, '-c', probe], tmp, env);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /^ccd=none$/m);
});

test('test-run：GIT_* 漏进来也按真工作区算（GIT_DIR 指进仓也不认假改动）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, env } = makeRepo(t);
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub);
  const scratch = tmpdir(t);
  const runEnv = { ...envFor(scratch), GIT_DIR: path.join(repo, '.git'), GIT_WORK_TREE: repo };
  const out = run(['--', PYTHON, '-c', 'pass'], sub, runEnv);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /测的版本：.*没提交的改动：无/);
  assert.doesNotMatch(out.stdout, /不能当交审证据/);
});

test('test-run：日志记「测的树」＝含没提交和没跟踪改动的工作区树；真索引和 status 不动', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo, env } = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  git(repo, ['add', 'tracked.txt'], env);
  git(repo, ['commit', '-qm', 'add'], env);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v2\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
  const statusBefore = git(repo, ['status', '--porcelain'], env);
  const indexBefore = fs.readFileSync(path.join(repo, '.git', 'index'));

  const scratch = tmpdir(t);
  let out = run(['--', PYTHON, '-c', 'pass'], repo, envFor(scratch));
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const treeLine = out.stdout.match(/▶ 测的树：(.+)/);
  assert.ok(treeLine, out.stdout);
  // 真索引始终不碰，下面拿 ls-files 验）
  const copy = path.join(scratch, 'index.copy');
  fs.copyFileSync(path.join(repo, '.git', 'index'), copy);
  const gitEnv = { ...env, GIT_INDEX_FILE: copy };
  git(repo, ['add', '-A'], gitEnv);
  const expected = git(repo, ['write-tree'], gitEnv);
  assert.equal(treeLine[1].trim(), expected);
  assert.equal(git(repo, ['status', '--porcelain'], env), statusBefore);
  assert.ok(fs.readFileSync(path.join(repo, '.git', 'index')).equals(indexBefore), '真索引被动了');

  const plain = tmpdir(t);
  out = run(['--', PYTHON, '-c', 'pass'], plain, envFor(plain));
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.doesNotMatch(out.stdout, /▶ 测的树：/);
});

test('test-run：日志头前三行照旧，「测的版本」下有负载行，负载行下面是排队用了几秒', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { repo } = makeRepo(t);
  const scratch = tmpdir(t);
  const out = run(['--', PYTHON, '-c', 'pass'], repo, envFor(scratch));
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const log = fs.readFileSync(out.stdout.match(/▶ 日志：(.+)/)[1].trim(), 'utf8');
  const lines = log.split('\n');
  assert.match(lines[0], /^▶ 命令原文/);
  assert.match(lines[2], /^▶ \d{2}-\d{2} \d{2}:\d{2}:\d{2} 起/);
  const loadIndex = lines.findIndex(line => line.startsWith('▶ 起跑时负载：'));
  assert.ok(loadIndex > 2, log);
  assert.match(lines[loadIndex - 1], /^▶ 测的树：/);
  assert.match(lines[loadIndex], /（\d+ 核）· 交换区：/);
  assert.match(lines[loadIndex + 1], /^▶ 排队用了 \d+\.\d 秒（不算进 --secs）\r?$/);
  if (process.platform === 'win32') {
    assert.match(lines[loadIndex], /Windows 不报（\d+ 核）· 交换区：Windows 不报/);
  } else {
    assert.doesNotMatch(lines[loadIndex], /交换区：读不到/);
    assert.match(lines[loadIndex], /交换区：用了 \d+M \/ \d+M/);
  }
});

test('test-run：过了的和满一天的现场连 bin、claude 一起删，只留 run.log', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const old = path.join(tmp, 'mousecrew-test-run-old');
  for (const sub of ['home', 'tmp', 'bin', 'claude']) {
    fs.mkdirSync(path.join(old, sub), { recursive: true });
    fs.writeFileSync(path.join(old, sub, 'kept.txt'), 'x');
  }
  fs.writeFileSync(path.join(old, 'run.log'), 'log');
  const dayAgo = new Date(Date.now() - 26 * 3600 * 1000);
  fs.utimesSync(path.join(old, 'run.log'), dayAgo, dayAgo);

  const out = run(['--', PYTHON, '-c', 'pass'], tmp, envFor(tmp));
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const scene = path.dirname(out.stdout.match(/▶ 日志：(.+)/)[1].trim());
  assert.ok(fs.existsSync(path.join(scene, 'run.log')));
  for (const sub of ['home', 'tmp', 'bin', 'claude']) {
    assert.ok(!fs.existsSync(path.join(scene, sub)), `${scene}/${sub} 还在`);
    assert.ok(!fs.existsSync(path.join(old, sub)), `${old}/${sub} 还在`);
  }
  assert.ok(fs.existsSync(path.join(old, 'run.log')));
});

test('test-run：跑完的红现场整份最多十份，子任务收尾不算完成，自己这份保留', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const subs = ['home', 'tmp', 'bin', 'claude'];
  const scene = (name, minutes, ending = true) => {
    const root = path.join(tmp, `mousecrew-test-run-${name}`);
    for (const sub of subs) fs.mkdirSync(path.join(root, sub), { recursive: true });
    const log = path.join(root, 'run.log');
    const childLog = path.join(root, 'tmp', 'mousecrew-test-run-child', 'run.log');
    const footer = `▶ 12-05 06:00:00 完，退出码 143\n▶ 汇总行（贴进交付「跑过了」）：\n（没认出汇总行，去日志里找）\n▶ 日志：${ending ? log : childLog}\n`;
    fs.writeFileSync(log, 'output\n'.repeat(3000) + footer);
    const modified = new Date(Date.now() - minutes * 60 * 1000);
    fs.utimesSync(log, modified, modified);
    const directoryTime = new Date(Date.now() - (100 - minutes) * 60 * 1000);
    fs.utimesSync(root, directoryTime, directoryTime);
    return root;
  };
  const reds = Array.from({ length: 12 }, (_, index) => scene(`red-${index}`, index + 1));
  const unfinished = scene('unfinished', 0, false);
  const dayOld = scene('day-old', 26 * 60);
  const weekOld = scene('week-old', 8 * 24 * 60);
  const out = run(['--', PYTHON, '-c', 'pass'], tmp, envFor(tmp));
  assert.equal(out.status, 0, out.stdout + out.stderr);
  for (const root of reds.slice(0, 10)) {
    for (const sub of subs) assert.ok(fs.existsSync(path.join(root, sub)), `${root}/${sub} 应保留`);
  }
  for (const root of reds.slice(10)) {
    assert.deepEqual(fs.readdirSync(root), ['run.log'], '更早 2 份只剩 run.log');
  }
  for (const sub of subs) assert.ok(fs.existsSync(path.join(unfinished, sub)), `未完成现场/${sub} 应保留`);
  assert.deepEqual(fs.readdirSync(dayOld), ['run.log']);
  assert.ok(!fs.existsSync(weekOld));
  const green = path.dirname(out.stdout.match(/▶ 日志：(.+)/)[1].trim());
  assert.deepEqual(fs.readdirSync(green), ['run.log']);

  const failed = run(['--', PYTHON, '-c', 'import sys; sys.stdout.write("partial"); raise SystemExit(23)'], tmp, envFor(tmp));
  assert.equal(failed.status, 23, failed.stdout + failed.stderr);
  const own = path.dirname(failed.stdout.match(/▶ 日志：(.+)/)[1].trim());
  for (const sub of subs) assert.ok(fs.existsSync(path.join(own, sub)), `自己这份/${sub} 应保留`);
  assert.deepEqual(fs.readdirSync(reds[9]), ['run.log'], '自己这份红现场也算在十份内');
});
