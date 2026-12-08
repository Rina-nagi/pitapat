const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const perms = require('./permission-fixture');

const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'kit', 'tools', 'scrub-scan.py');
const { python: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, skip: PYTHON_SKIP } = require('./system-python');

// 假钥匙和命中样本都是在测试里拼出来的，不是字面量（脱敏扫的是新增行，源码里不能有命中形状）。
const FAKE_KEY = ['sk', '-', 'abcdefghijklmnopqrstuvwx'].join('');
const MACOS_HOME = '/' + 'Users' + '/somebody/x.md';
const LINUX_HOME = '/' + 'home' + '/somebody/y.md';
const NET_SAMPLE = ['100', '66', '206', '78'].join('.');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrub-scan-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(t, cwd, ...args) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8',
    env: {
      PATH: PYTHON_PATH, LANG: 'en_US.UTF-8',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function makeRepo(t, { branch = 'main' } = {}) {
  const repo = path.join(tmpdir(t), 'repo');
  git(t, os.tmpdir(), 'init', '-q', '-b', branch, repo);
  return repo;
}

function scan(t, args, { cwd, env = {} } = {}) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, ...args], {
    cwd, encoding: 'utf8',
    env: {
      PATH: PYTHON_PATH, LANG: 'en_US.UTF-8',
      ...env,
    },
  });
}

// 显式给一份空词表：scan() 不带 HOME，不给 --words 会去读这台机器账户的真词表
function noWords(t) {
  const file = path.join(tmpdir(t), 'empty-words.txt');
  fs.writeFileSync(file, '');
  return file;
}

test('scrub-scan: 干净分支退 0；钥匙类只报种类、输出里没有钥匙串；主目录和内网段命中', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'base');
  const clean = scan(t, ['--words', noWords(t)], { cwd: repo });
  assert.equal(clean.status, 2, `有改动之前该退 2：${clean.stderr}${clean.stdout}`);
  assert.match(clean.stderr, /没扫成|没有任何改动/);

  git(t, repo, 'checkout', '-qb', 'side');
  fs.writeFileSync(path.join(repo, 'key.txt'), `key = "${FAKE_KEY}"\n`);
  fs.writeFileSync(path.join(repo, 'path.txt'), `see ${MACOS_HOME} and ${LINUX_HOME}\n`);
  fs.writeFileSync(path.join(repo, 'net.txt'), `host ${NET_SAMPLE} up\n`);
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'add secrets');
  const hit = scan(t, ['--words', noWords(t)], { cwd: repo });
  assert.equal(hit.status, 1, hit.stderr);
  assert.match(hit.stdout, /key\.txt:1 ［长得像钥匙的（sk- 形状的钥匙）］/);
  assert.equal(hit.stdout.includes(FAKE_KEY), false, hit.stdout);
  assert.equal(hit.stderr.includes(FAKE_KEY), false, hit.stderr);
  assert.match(hit.stdout, /path\.txt:1 ［主目录绝对路径］/);
  assert.match(hit.stdout, /net\.txt:1 ［内网段］/);
  assert.match(hit.stdout, /处命中（[^\n]*；词表 [^\n]*是空的，只查了内置的）$/m);

  // 干净的范围退 0：main 上开一条只有干净文件的 side
  git(t, repo, 'checkout', '-q', 'main');
  git(t, repo, 'checkout', '-qb', 'clean-side');
  fs.writeFileSync(path.join(repo, 'ok.txt'), 'plain\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'plain');
  const clean2 = scan(t, ['main', '--words', noWords(t)], { cwd: repo });
  assert.equal(clean2.status, 0, clean2.stderr + clean2.stdout);
  assert.match(clean2.stdout, /0 命中/);
});

test('scrub-scan: 用户词表命中文件名和内容；必须不误报的边界；词表读不了退 2', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = makeRepo(t);
  const words = path.join(repo, '..', 'words.txt');
  fs.writeFileSync(words, '# 注释一行\nprojectX-internal\n\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'base');
  git(t, repo, 'checkout', '-qb', 'side');
  fs.writeFileSync(path.join(repo, 'has-projectx-internal.txt'), 'nothing\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'refs projectX-Internal in a body\n');
  fs.writeFileSync(path.join(repo, 'c.txt'),
    `a lizard and host ${['100', '63', '1', '1'].join('.')} and crew-task-board-reply-attachment-tool\n`);
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'add');
  const hit = scan(t, ['--words', words], { cwd: repo });
  assert.equal(hit.status, 1, hit.stderr);
  assert.match(hit.stdout, /文件名 has-projectx-internal\.txt ［词表/);
  assert.match(hit.stdout, /b\.txt:1 ［词表 'projectX-internal'］/);
  assert.equal(hit.stdout.includes('lizard'), false, hit.stdout);
  assert.equal(hit.stdout.includes(['100', '63', '1', '1'].join('.')), false, hit.stdout);
  assert.equal(hit.stdout.includes('attachment-tool'), false, hit.stdout);

  const asDir = scan(t, ['--words', repo], { cwd: repo });
  assert.equal(asDir.status, 2, asDir.stderr);
  const unreadable = path.join(repo, 'noperm.txt');
  fs.writeFileSync(unreadable, 'x\n', { mode: 0o000 });
  const denied = perms.restricting(unreadable, 0o000, 0o644, () => scan(t, ['--words', unreadable], { cwd: repo }));
  assert.equal(denied.status, 2, denied.stderr);
  assert.match(denied.stderr, /读不了|权限/);
});

test('scrub-scan: 删掉的文件名不算命中；只删文件的范围照常退 0；同一范围新加的文件名照扫', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = makeRepo(t);
  const words = path.join(repo, '..', 'words.txt');
  fs.writeFileSync(words, 'projectX-internal\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, 'old-projectx-internal.png'), 'img\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'base');
  git(t, repo, 'checkout', '-qb', 'side');
  git(t, repo, 'rm', '-q', 'old-projectx-internal.png');
  git(t, repo, 'commit', '-qm', 'drop');
  const dropped = scan(t, ['main', '--words', words], { cwd: repo });
  assert.equal(dropped.status, 0, dropped.stderr + dropped.stdout);
  assert.match(dropped.stdout, /0 命中（.*1 个文件、0 行新增）/);

  fs.writeFileSync(path.join(repo, 'new-projectx-internal.png'), 'img\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'add');
  const added = scan(t, ['main', '--words', words], { cwd: repo });
  assert.equal(added.status, 1, added.stderr + added.stdout);
  assert.match(added.stdout, /文件名 new-projectx-internal\.png ［词表/);
  assert.equal(added.stdout.includes('old-projectx-internal'), false, added.stdout);
});

test('scrub-scan: base 决议按 origin/HEAD > main > master > 本地；错误输入退 2；--all 扫零提交仓', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const dir = tmpdir(t);

  // 不是 git 仓
  const notRepo = scan(t, ['--words', noWords(t)], { cwd: dir });
  assert.equal(notRepo.status, 2);
  assert.match(notRepo.stderr, /不是.*git 仓|没扫成/);

  // base 不存在
  const repo = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'base');
  const badBase = scan(t, ['deadbeef'.repeat(5), '--words', noWords(t)], { cwd: repo });
  assert.equal(badBase.status, 2);

  // 第一个提交：没有 base，明说用 --all
  const rootOnly = scan(t, ['--words', noWords(t)], { cwd: repo });
  assert.equal(rootOnly.status, 2, rootOnly.stderr);
  assert.match(rootOnly.stderr, /--all/);

  // 没有远端、本地 main 在 ⇒ 用本地 main 当 base；分支不叫 main 也一样（变异：写死 origin/main 会红）
  fs.writeFileSync(path.join(repo, 'b.txt'), 'more\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'more');
  git(t, repo, 'checkout', '-qb', 'topic');
  fs.writeFileSync(path.join(repo, 'c.txt'), 'more\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'on topic');
  const resolved = scan(t, ['--words', noWords(t)], { cwd: repo });
  assert.equal(resolved.status, 0, resolved.stderr);
  git(t, repo, 'branch', '-qD', 'main');
  const noBase = scan(t, ['--words', noWords(t)], { cwd: repo });
  assert.equal(noBase.status, 2, noBase.stderr);
  assert.match(noBase.stderr, /--base/);

  // --all：零提交仓扫暂存的文件和文件名（词表先空着、后写进词也读得到）
  const zero = path.join(dir, 'zero');
  git(t, dir, 'init', '-q', '-b', 'main', zero);
  fs.writeFileSync(path.join(zero, 'name-projectx-internal.txt'), `content ${FAKE_KEY}\n`);
  git(t, zero, 'add', '.');
  fs.writeFileSync(path.join(dir, 'zero-words.txt'), '');
  const all = scan(t, ['--all', '--words', path.join(dir, 'zero-words.txt')], { cwd: zero });
  fs.writeFileSync(path.join(dir, 'zero-words.txt'), 'projectx-internal\n');
  const allWords = scan(t, ['--all', '--words', path.join(dir, 'zero-words.txt')], { cwd: zero });
  assert.equal(all.status, 1, all.stderr);
  assert.match(all.stdout, /长得像钥匙的/);
  assert.equal(all.stdout.includes(FAKE_KEY), false, all.stdout);
  assert.equal(allWords.status, 1, allWords.stderr);
  assert.match(allWords.stdout, /文件名 name-projectx-internal\.txt ［词表/);
});

test('scrub-scan: 同一行多类命中隐整行；文件名带钥匙路径脱敏；词表词撞负样本不拒跑（B2/B5）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = makeRepo(t);
  const dir = path.dirname(repo);
  const words = path.join(dir, 'words.txt');
  fs.writeFileSync(words, `lizard\n${FAKE_KEY}\n`);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'base');
  git(t, repo, 'checkout', '-qb', 'side');
  // 同一行：钥匙 + 主目录两个类别——主目录那一类也不能把这行打出来
  fs.writeFileSync(path.join(repo, 'mixed.txt'), `see ${MACOS_HOME} key="${FAKE_KEY}"\n`);
  // 文件名带钥匙（含空格）：正文是主目录命中，来源路径不能把钥匙带出来
  fs.writeFileSync(path.join(repo, `safe ${FAKE_KEY}.txt`), `see ${MACOS_HOME}\n`);
  // 正文命中：来源「路径:行号」里也有钥匙——不是「文件名 」开头的记录也要遮
  fs.writeFileSync(path.join(repo, `${FAKE_KEY}-body.txt`), `see ${LINUX_HOME}\n`);
  fs.writeFileSync(path.join(repo, 'plain.txt'), 'a lizard lives here\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'mixed');
  const hit = scan(t, ['--words', words], { cwd: repo });
  assert.equal(hit.status, 1, hit.stderr);
  assert.equal(hit.stdout.includes(FAKE_KEY), false, `输出不能带钥匙：${hit.stdout}`);
  assert.equal(hit.stderr.includes(FAKE_KEY), false, `stderr 也不能带钥匙：${hit.stderr}`);
  assert.match(hit.stdout, /mixed\.txt:1 ［主目录绝对路径］\s*$/m);
  // 带空格文件名：整段都被遮住（不能只有 safe 换成占位、钥匙原样留下）
  assert.match(hit.stdout, new RegExp(`safe ${'<隐去>'}\\.txt`));
  assert.match(hit.stdout, new RegExp(`${'<隐去>'}[^\\n]*\\.txt:1`));
  // 词表词本身是钥匙形状：类别标签也不能把钥匙打出来
  assert.match(hit.stdout, /［词表 '<隐去>'］/);
  // 词表词「lizard」和内置负样本字面一样：合法词表不能把工具拒了（B5），命中正文照报
  assert.match(hit.stdout, /plain\.txt:1 ［词表 'lizard'］/);
});

test('scrub-scan: --all 暂存区和工作树两版都扫；读不了退 2；+++ 开头的新增行照扫（B3/B4）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = makeRepo(t);

  // 暂存了带钥匙的一版，工作树又改干净了：index 里的钥匙还是要报
  fs.writeFileSync(path.join(repo, 'a.txt'), `key="${FAKE_KEY}"\n`);
  git(t, repo, 'add', 'a.txt');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'clean now\n');
  const staged = scan(t, ['--all', '--words', noWords(t)], { cwd: repo });
  assert.equal(staged.status, 1, `暂存区还有钥匙不能报干净：${staged.stdout}`);
  assert.match(staged.stdout, /a\.txt:1 ［长得像钥匙的/);
  assert.equal(staged.stdout.includes(FAKE_KEY), false, staged.stdout);

  // 反向（B3）：index 里是干净文本、工作树改成了带钥匙但没 add——已跟踪文件的工作树版也要扫
  fs.writeFileSync(path.join(repo, 'a.txt'), 'clean staged\n');
  git(t, repo, 'add', 'a.txt');
  git(t, repo, 'commit', '-qm', 'clean index');
  fs.writeFileSync(path.join(repo, 'a.txt'), `key="${FAKE_KEY}"\n`);
  const working = scan(t, ['--all', '--words', noWords(t)], { cwd: repo });
  assert.equal(working.status, 1, `工作树里的钥匙不能报干净：${working.stdout}`);
  assert.match(working.stdout, /a\.txt:1 ［长得像钥匙的/);
  assert.equal(working.stdout.includes(FAKE_KEY), false, working.stdout);
  git(t, repo, 'checkout', '-q', 'a.txt');
  // 已跟踪文件 chmod 000：暂存清单里有、工作树读不了，必须退 2 不能当干净
  fs.writeFileSync(path.join(repo, 'b.txt'), 'clean\n');
  git(t, repo, 'add', 'b.txt');
  git(t, repo, 'commit', '-qm', 'clean file');
  const intent = perms.restricting(path.join(repo, 'b.txt'), 0o000, 0o644, () => scan(t, ['--all', '--words', noWords(t)], { cwd: repo }));
  assert.equal(intent.status, 2, `读不了的文件不能当干净：${intent.stdout}`);
  assert.match(intent.stderr, /读不了/);
  git(t, repo, 'reset', '-q');

  // 提交后：正文行以 ++ 开头（diff 里自然成 +++ xxx）不能被当成文件头吃掉
  fs.writeFileSync(path.join(repo, 'plus.txt'), `++ key="${FAKE_KEY}"\n`);
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'plus');
  const plus = scan(t, ['--all', '--words', noWords(t)], { cwd: repo });
  assert.equal(plus.status, 1, plus.stderr);
  assert.match(plus.stdout, /plus\.txt:1 ［长得像钥匙的/);
  // base 模式：main 就是 HEAD，diff 是空的 ⇒ 退 2 说没改动（不走 --all）
  const diffScan = scan(t, ['--words', noWords(t)], { cwd: repo });
  assert.equal(diffScan.status, 2, `main 上没改动该退 2：${diffScan.stderr}`);

  // diff 模式同一枚：side 分支新增一行以 ++ 开头，diff 里是 +++ 行不能被当文件头吃掉
  git(t, repo, 'checkout', '-qb', 'plus-side');
  fs.writeFileSync(path.join(repo, 'b.txt'), `++ "${FAKE_KEY}"\n`);
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'plus on side');
  const diffHit = scan(t, ['--words', noWords(t)], { cwd: repo });
  assert.equal(diffHit.status, 1, `++ 开头的新增行要扫到：${diffHit.stdout}${diffHit.stderr}`);
  assert.match(diffHit.stdout, /b\.txt:1 ［长得像钥匙的/);
  assert.equal(diffHit.stdout.includes(FAKE_KEY), false, diffHit.stdout);
});

test('scrub-scan: 没有改动退 2；origin/master 也能当 base；非 UTF-8 文件不崩', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const dir = tmpdir(t);
  const origin = path.join(dir, 'origin.git');
  git(t, dir, 'init', '-q', '--bare', '-b', 'master', origin);
  const repo = path.join(dir, 'work');
  git(t, dir, 'clone', '-q', origin, repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'base');
  git(t, repo, 'push', '-q', 'origin', 'HEAD:master');
  git(t, repo, 'checkout', '-qb', 'side');
  fs.writeFileSync(path.join(repo, 'latin.txt'), Buffer.from([0x6c, 0x61, 0x74, 0xe9, 0x0a]));
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'latin');
  const r = scan(t, ['--words', noWords(t)], { cwd: repo });
  assert.equal(r.status, 0, `master 作 base、Latin-1 文件不崩：${r.stderr}`);
});

test('scrub-scan: 错误输出也是同一个口——读不了的报错 / base 是钥匙形状 / 词表路径带钥匙 / argparse（C-003）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = makeRepo(t);
  const dir = path.dirname(repo);
  // 文件名带钥匙 + chmod 000：fail() 把文件名拼进 ToolError 写 stderr，不能带出来
  fs.writeFileSync(path.join(repo, `${FAKE_KEY}.txt`), 'x\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'named-key');
  const unreadable = perms.restricting(path.join(repo, `${FAKE_KEY}.txt`), 0o000, 0o644, () => scan(t, ['--all', '--words', noWords(t)], { cwd: repo }));
  assert.equal(unreadable.status, 2, unreadable.stdout);
  assert.equal(unreadable.stderr.includes(FAKE_KEY), false, `报错不能带钥匙：${unreadable.stderr}`);
  assert.match(unreadable.stderr, /读不了/);

  // base 给成钥匙形状：git merge-base 报错里的 ref 原文进 stderr，不能带出来
  const badBase = scan(t, ['--words', noWords(t), FAKE_KEY], { cwd: repo });
  assert.equal(badBase.status, 2, badBase.stdout);
  assert.equal(badBase.stderr.includes(FAKE_KEY), false, `git 报错不能带钥匙：${badBase.stderr}`);

  // 词表路径本身带钥匙：不存在退 2，报错不能把路径原样打出来
  const keyWords = scan(t, ['--words', path.join(dir, `${FAKE_KEY}-words.txt`)], { cwd: repo });
  assert.equal(keyWords.status, 2, keyWords.stdout);
  assert.equal(keyWords.stderr.includes(FAKE_KEY), false, `提示不能带钥匙：${keyWords.stderr}`);
  assert.match(keyWords.stderr, /<隐去>/);

  // argparse 报错（--words 没给值）也走同一个口
  const argErr = scan(t, ['--words'], { cwd: repo });
  assert.equal(argErr.status, 2, argErr.stdout);
  // argparse 本身不带钥匙；给的是带钥匙的词表名
  const argKey = scan(t, ['--words', `${FAKE_KEY}`], { cwd: repo });
  assert.equal(argKey.status, 2);
  assert.equal(argKey.stderr.includes(FAKE_KEY), false, `词表名带钥匙不能原样打出：${argKey.stderr}`);
});

test('safe_output：非数字退出值（sys.exit("…")）也走缓冲，不能绕过遮（B8）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  // run_masked 兜底层自己的测试：main 里 sys.exit(钥匙)、return 钥匙形状字符串，都该被遮
  const driver = path.join(tmpdir(t), 'driver.py');
  fs.writeFileSync(driver, `
import sys, os
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})
from lib.safe_output import run_masked
def main():
    sys.exit('sk' + '-abcdefghijklmnopqrstuvwx')
sys.exit(run_masked(main))
`);
  const r = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', driver], { encoding: 'utf8', env: { PATH: PYTHON_PATH } });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr.includes(FAKE_KEY), false, `退出值不能带钥匙：${r.stderr}`);
  assert.match(r.stderr, /<隐去>/);
  // 第二种形状：main 返回字符串（不走 SystemExit）
  fs.writeFileSync(driver, `
import sys, os
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})
from lib.safe_output import run_masked
def main():
    print('work ' + 'sk' + '-abcdefghijklmnopqrstuvwx')
    return 'sk' + '-abcdefghijklmnopqrstuvwx'
sys.exit(run_masked(main))
`);
  const r2 = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', driver], { encoding: 'utf8', env: { PATH: PYTHON_PATH } });
  assert.equal(r2.status, 1, r2.stderr);
  assert.equal(r2.stdout.includes(FAKE_KEY), false, `stdout 不能带钥匙：${r2.stdout}`);
  assert.equal(r2.stderr.includes(FAKE_KEY), false, `stderr 不能带钥匙：${r2.stderr}`);
});

test('safe_output：真流是 Windows 那样的代码页和 \\r\\n 时，出口照样写 UTF-8、只写 LF（W7）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const driver = path.join(tmpdir(t), 'encoding.py');
  fs.writeFileSync(driver, `
import sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})
# Windows 上 stdout 接管道时就是这个样子：系统代码页（cp1252）+ 文本模式把 \\n 写成 \\r\\n
sys.stdout.reconfigure(encoding='cp1252', newline='\\r\\n')
from lib.safe_output import run_masked
def main():
    # test-run 的 live / MaskedTee 不走缓冲，直接往真流写，早于 run_masked 的 finally
    sys.__stdout__.write('实时一行\\n')
    print('中文一行')
    print('work ' + 'sk' + '-abcdefghijklmnopqrstuvwx')
    return 0
sys.exit(run_masked(main))
`);
  const run = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', driver], { env: { PATH: PYTHON_PATH } });
  assert.equal(run.status, 0, String(run.stderr));
  // 按字节看：cp1252 里没有中文，写不出去就会当场崩；带 \r 说明还在按系统的行尾写
  assert.equal(run.stdout.includes(0x0d), false, `行尾不能带 \\r：${run.stdout}`);
  assert.equal(run.stdout.toString('utf8'), '实时一行\n中文一行\nwork <隐去>\n', `要 UTF-8 且遮过：${run.stdout}`);
});

test('scrub-scan: 钥匙前面贴控制字符的文件名用原名扫、出口宽遮也漏不出去（C-004）', (t) => {
  if (process.platform === 'win32') return t.skip('Windows 的文件名不允许带换行/制表符（CreateFile 直接拒绝，fs.writeFileSync 报 ENOENT），造不出这种夹具；扫描这种文件名归 W7e/重档');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = makeRepo(t);
  const dir = path.dirname(repo);
  const words = path.join(dir, 'words.txt');
  fs.writeFileSync(words, 'lizard\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'base');
  git(t, repo, 'checkout', '-qb', 'side');
  // 三种控制字符各一个文件名：git 显示转义（\t→t）但扫描认原名 ⇒ \b 成立、中「长得像钥匙」
  for (const [i, ch] of [['tab', '\t'], ['nl', '\n'], ['ctrl', '\x01']]) {
    fs.writeFileSync(path.join(repo, `n${ch}${FAKE_KEY}-${i}.txt`), `see ${MACOS_HOME}\n`);
  }
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'ctrl names');
  const hit = scan(t, ['--words', words], { cwd: repo });
  assert.equal(hit.status, 1, `控制字符文件名要报命中，不能报干净：${hit.stdout}`);
  assert.equal(hit.stdout.includes(FAKE_KEY), false, `输出不能带钥匙：${hit.stdout}`);
  assert.equal(hit.stderr.includes(FAKE_KEY), false, hit.stderr);
  assert.match(hit.stdout, /［长得像钥匙的（sk- 形状的钥匙）］/);
  // 贴 _、字母、汉字：扫描不认（词边界），但出口遮得比扫描宽也不能漏
  const repo2 = makeRepo(t);
  fs.writeFileSync(path.join(repo2, 'a.txt'), 'base\n');
  git(t, repo2, 'add', '.');
  git(t, repo2, 'commit', '-qm', 'base');
  git(t, repo2, 'checkout', '-qb', 'side');
  fs.writeFileSync(path.join(repo2, `test_${FAKE_KEY}.py`), `see ${MACOS_HOME}\n`);
  fs.writeFileSync(path.join(repo2, `x${FAKE_KEY}.txt`), `see ${LINUX_HOME}\n`);
  fs.writeFileSync(path.join(repo2, `密${FAKE_KEY}.txt`), `see ${MACOS_HOME}\n`);
  git(t, repo2, 'add', '.');
  git(t, repo2, 'commit', '-qm', 'glued names');
  const hit2 = scan(t, ['--words', words], { cwd: repo2 });
  assert.equal(hit2.status, 1, hit2.stdout);
  assert.equal(hit2.stdout.includes(FAKE_KEY), false, `贴 _/字母/汉字也不能漏：${hit2.stdout}`);
  assert.equal(hit2.stderr.includes(FAKE_KEY), false, hit2.stderr);
});

test('safe_output：Ctrl-C 缓冲照样遮完写出、一行「中断了」退 130、没有 traceback（C-004）', (t) => {
  if (process.platform === 'win32') return t.skip('Windows 上没有把 SIGINT 递给子进程这回事（Node 的 kill 走 TerminateProcess），产品那段是 POSIX 信号处理（kit/tools/lib/safe_output.py，这张 ⛔ 碰）⇒ 归重档');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const dir = tmpdir(t);
  const driver = path.join(dir, 'ctrlc.py');
  const ready = path.join(dir, 'ctrlc.ready');
  fs.writeFileSync(driver, `
import sys, time
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})
from lib.safe_output import run_masked
def main():
    print('before ' + 'sk' + '-abcdefghijklmnopqrstuvwx')
    sys.stdout.flush()
    open(${JSON.stringify(ready)}, 'w').close()
    time.sleep(30)
sys.exit(run_masked(main))
`);
  const { execFile } = require('node:child_process');
  const READY_LIMIT_MS = 15000;
  const done = new Promise((resolve) => {
    let reachedMain = false;
    let poll = null;
    const p = execFile(PYTHON, [...PYTHON_FLAGS, '-B', '-E', driver], { env: { PATH: PYTHON_PATH } },
      (error, stdout, stderr) => {
        clearInterval(poll);
        resolve({ reachedMain, signal: error && error.signal, code: error && error.code, stdout, stderr });
      });
    const started = Date.now();
    poll = setInterval(() => {
      if (fs.existsSync(ready)) {
        clearInterval(poll);
        reachedMain = true;
        p.kill('SIGINT');
      } else if (Date.now() - started > READY_LIMIT_MS) {
        clearInterval(poll);
        p.kill('SIGKILL');
      }
    }, 20);
  });
  return done.then(({ reachedMain, code, stdout, stderr }) => {
    assert.equal(reachedMain, true, `子进程 ${READY_LIMIT_MS / 1000} 秒内没进 main()（没等到就绪文件），没发 Ctrl-C：${stderr}`);
    assert.equal(code, 130, `Ctrl-C 要退 130：${stderr}`);
    assert.equal(stdout.includes(FAKE_KEY), false, `缓冲照样遮完：${stdout}`);
    assert.match(stderr, /中断了/);
    assert.doesNotMatch(stderr, /Traceback|KeyboardInterrupt/, stderr);
  });
});

function sideRepo(t, files) {
  const repo = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'base');
  git(t, repo, 'checkout', '-qb', 'side');
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), body);
  git(t, repo, 'add', '.');
  git(t, repo, 'commit', '-qm', 'side');
  return repo;
}

test('scrub-scan: 词表行首 re: 是正则（不分大小写），别的行照旧是字面量；re: 空的、写坏的退 2 报第几行', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = sideRepo(t, { 'b.txt': 'Ask KIWI first\nkiwisaurus\nre:\\bkiwi\\b as text\nprojectX-internal\n' });
  const words = path.join(tmpdir(t), 'words.txt');
  fs.writeFileSync(words, '# 注释\nre:\\bkiwi\\b\nprojectX-internal\n');
  const hit = scan(t, ['main', '--words', words], { cwd: repo });
  assert.equal(hit.status, 1, hit.stderr + hit.stdout);
  assert.match(hit.stdout, /b\.txt:1 ［词表 're:\\\\bkiwi\\\\b'］ Ask KIWI first/);
  assert.match(hit.stdout, /b\.txt:4 ［词表 'projectX-internal'］/);
  assert.doesNotMatch(hit.stdout, /b\.txt:[23] /);
  assert.match(hit.stdout, /⛔ 2 处命中/);

  const nested = '('.repeat(5000) + ')'.repeat(5000);
  for (const [body, line, why] of [
    ['ok\nre:\n', 2, /re: 后面是空的/],
    ['re:(unclosed\n', 1, /正则写坏了/],
    ['ok\nre:a{4294967295}\n', 2, /正则写坏了/],
    [`ok\nre:${nested}\n`, 2, /正则写坏了/],
  ]) {
    fs.writeFileSync(words, body);
    const bad = scan(t, ['main', '--words', words], { cwd: repo });
    assert.equal(bad.status, 2, bad.stdout);
    assert.match(bad.stderr, new RegExp(`词表 .*words\\.txt 第 ${line} 行`));
    assert.match(bad.stderr, why);
    assert.equal(bad.stdout, '');
  }
});

test('scrub-scan: --help 里讲 re:、多次 --words、显式给的读不到退 2', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const help = scan(t, ['--help'], { cwd: tmpdir(t), env: { NO_COLOR: '1' } });
  assert.equal(help.status, 0, help.stderr);
  const text = help.stdout.replace(/\s+/g, '');
  assert.match(text, /行首re:是正则/);
  assert.match(text, /能给多次/);
  assert.match(text, /显式给的不在、哪份读不了、re:那行写坏都退2/);
});

test('scrub-scan: --words 能给多次、几份都扫；给了就不读默认那份，不给读 ~/mousecrew/scrub-words.txt', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = sideRepo(t, { 'b.txt': 'alpha-word here\nbeta-42 here\ngamma-word here\n' });
  const dir = tmpdir(t);
  const one = path.join(dir, 'one.txt');
  const two = path.join(dir, 'two.txt');
  fs.writeFileSync(one, 'alpha-word\n');
  fs.writeFileSync(two, 're:beta-\\d+\n');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'mousecrew'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mousecrew', 'scrub-words.txt'), 'gamma-word\n');
  const env = { HOME: home, USERPROFILE: home };

  const both = scan(t, ['main', '--words', one, '--words', two], { cwd: repo, env });
  assert.equal(both.status, 1, both.stderr + both.stdout);
  assert.match(both.stdout, /b\.txt:1 ［词表 'alpha-word'］/);
  assert.match(both.stdout, /b\.txt:2 ［词表 're:beta-\\\\d\+'］/);
  assert.doesNotMatch(both.stdout, /gamma-word/);

  const byDefault = scan(t, ['main'], { cwd: repo, env });
  assert.equal(byDefault.status, 1, byDefault.stderr + byDefault.stdout);
  assert.match(byDefault.stdout, /b\.txt:3 ［词表 'gamma-word'］/);
  assert.doesNotMatch(byDefault.stdout, /alpha-word|beta-42/);
});

test('scrub-scan: 显式给的词表不在退 2；默认那份不在照扫，说明写进结果那一行、不写 stderr', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = sideRepo(t, { 'b.txt': 'plain\n' });
  const dir = tmpdir(t);
  const missing = scan(t, ['main', '--words', path.join(dir, 'no-such-words.txt')], { cwd: repo });
  assert.equal(missing.status, 2, missing.stdout);
  assert.match(missing.stderr, /词表 .*no-such-words\.txt 不存在/);
  assert.match(missing.stderr, /这不是 0 命中/);
  assert.equal(missing.stdout, '');

  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const byDefault = scan(t, ['main'], { cwd: repo, env: { HOME: home, USERPROFILE: home } });
  assert.equal(byDefault.status, 0, byDefault.stderr + byDefault.stdout);
  assert.match(byDefault.stdout, /^✅ 0 命中（[^\n]*；没有词表 ~\/mousecrew\/scrub-words\.txt，只查了内置的）$/m);
  assert.equal(byDefault.stderr, '');
});
