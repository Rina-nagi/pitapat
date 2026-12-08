const test = require('node:test');
const assert = require('node:assert/strict');
const { PYTHON_SKIP, git, tool, write, fixture } = require('./tool-affected-tests-helpers');

function commitAll(t, root, message) {
  git(t, root, 'add', '-A');
  git(t, root, 'commit', '-qm', message);
}

test('「改到的」行首带「· 」，挑上的测试行首两个空格', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  const r = tool([root, '--files', 'lib/b.js', 'test/a.test.js']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^ {2}· lib\/b\.js$/m);
  assert.match(r.stdout, /^ {2}· test\/a\.test\.js$/m);
  assert.match(r.stdout, /^ {2}test\/a\.test\.js$/m);
});

test('--help 里讲三段各长什么样、脚本要名单用 --list、--merge', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const r = tool(['--help']);
  assert.equal(r.status, 0, r.stderr);
  const text = r.stdout.replace(/\s+/g, '');
  assert.match(text, /改到的文件（行首带·）/);
  assert.match(text, /挑上的测试（行首两个空格）/);
  assert.match(text, /脚本要名单用--list/);
  assert.match(text, /--merge合并提交/);
  assert.match(text, /--merge合并提交[^-]*不叫全量：哪一边改了全局的东西或JS\/TS以外的代码，那一边算牵到全部测试，再取交集/);
});

test('--merge：main 改过的测试 ∩ 候选牵到的，加上候选改过的测试 ∩ main 产品改动牵到的；只一边碰到的不列', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  git(t, root, 'checkout', '-q', '-b', 'cand');
  write(root, 'lib/b.js', 'module.exports = 2;\n');
  write(root, 'test/reader.test.js', "require('../lib/reader');\n// cand\n");
  write(root, 'test/lonely.test.js', "require('../lib/b');\n");
  commitAll(t, root, 'cand');
  git(t, root, 'checkout', '-q', 'main');
  write(root, 'test/helper-utils.js', 'module.exports = function help() { return 1; };\n');
  write(root, 'docs/note.md', 'hello\n');
  commitAll(t, root, 'main moved');
  git(t, root, 'merge', '-q', '--no-ff', '-m', 'merge cand', 'cand');

  const list = tool([root, '--merge', 'HEAD', '--list']);
  assert.equal(list.status, 0, list.stderr + list.stdout);
  assert.equal(list.stdout, 'test/a.test.js\ntest/reader.test.js\n');
  const shown = tool([root, '--merge', 'HEAD']);
  assert.equal(shown.status, 0, shown.stderr + shown.stdout);
  assert.match(shown.stdout, /main 这段改过的测试 ∩ 候选牵到的：1 份；候选改过的测试 ∩ main 这段产品改动牵到的：1 份/);
  assert.match(shown.stdout, /两边交集 2 份/);
  assert.match(shown.stdout, /mousecrew-tool test-run -- .*test\/a\.test\.js test\/reader\.test\.js/);
  assert.doesNotMatch(shown.stdout, /lonely/);
});

test('--merge：第一个父提交就是共同起点 ⇒ 什么都不打；不是合并提交、树不干净、和 --base 一起 ⇒ 退 2', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  git(t, root, 'checkout', '-q', '-b', 'cand');
  write(root, 'lib/b.js', 'module.exports = 2;\n');
  commitAll(t, root, 'cand');
  git(t, root, 'checkout', '-q', 'main');
  git(t, root, 'merge', '-q', '--no-ff', '-m', 'merge cand', 'cand');

  const list = tool([root, '--merge', 'HEAD', '--list']);
  assert.equal(list.status, 0, list.stderr + list.stdout);
  assert.equal(list.stdout, '');
  assert.match(tool([root, '--merge', 'HEAD']).stdout, /就是共同起点/);
  assert.equal(tool([root, '--merge', 'HEAD^']).status, 2);
  assert.equal(tool([root, '--merge', 'HEAD', '--base', 'HEAD^']).status, 2);
  write(root, 'lib/b.js', 'module.exports = 3;\n');
  const dirty = tool([root, '--merge', 'HEAD']);
  assert.equal(dirty.status, 2, dirty.stdout);
  assert.match(dirty.stdout + dirty.stderr, /干净的树/);
});

// 一边改了平常会判跑全量的东西：那一边算牵到全部测试，再取交集（不叫全量、不退 3）
function mergeWithMainMoved(t, onCand, onMain) {
  const root = fixture(t);
  git(t, root, 'checkout', '-q', '-b', 'cand');
  onCand(root);
  commitAll(t, root, 'cand');
  git(t, root, 'checkout', '-q', 'main');
  onMain(root);
  commitAll(t, root, 'main moved');
  git(t, root, 'merge', '-q', '--no-ff', '-m', 'merge cand', 'cand');
  return root;
}

function mergeList(root) {
  const r = tool([root, '--merge', 'HEAD', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r.stdout.split('\n').filter(Boolean);
}

test('--merge：main 改了测试脚本预载的 test/env.js ⇒ 候选改的那份谁都不引的测试在名单里', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = mergeWithMainMoved(t,
    (r) => write(r, 'test/reader.test.js', "require('../lib/reader');\n// cand\n"),
    (r) => write(r, 'test/env.js', '// preloaded, main moved\n'));
  assert.ok(mergeList(root).includes('test/reader.test.js'));
});

test('--merge：候选改了预载的 test/env.js、main 改了 lib/b.js ⇒ 用 lib/b.js 的测试在名单里', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = mergeWithMainMoved(t,
    (r) => write(r, 'test/env.js', '// preloaded, cand\n'),
    (r) => write(r, 'lib/b.js', 'module.exports = 3;\n'));
  assert.ok(mergeList(root).includes('test/a.test.js'));
});

test('--merge：main 改了 package.json、候选改了一份测试 ⇒ 那份测试在名单里', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = mergeWithMainMoved(t,
    (r) => write(r, 'test/reader.test.js', "require('../lib/reader');\n// cand\n"),
    (r) => write(r, 'package.json', JSON.stringify({
      name: 'fixture', version: '0.0.2',
      scripts: { test: 'node --require=./test/env.js --test --test-timeout=20000 test/*.test.js' },
    })));
  assert.ok(mergeList(root).includes('test/reader.test.js'));
});

test('--merge：main 加了一份 .py、候选改了一份测试 ⇒ 那份测试在名单里', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = mergeWithMainMoved(t,
    (r) => write(r, 'test/reader.test.js', "require('../lib/reader');\n// cand\n"),
    (r) => write(r, 'tools/gen.py', 'print(1)\n'));
  assert.ok(mergeList(root).includes('test/reader.test.js'));
});

test('--merge 不带 --list：写清是 main 这段、因为 test/env.js 算牵到全部测试，退 0', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = mergeWithMainMoved(t,
    (r) => write(r, 'test/reader.test.js', "require('../lib/reader');\n// cand\n"),
    (r) => write(r, 'test/env.js', '// preloaded, main moved\n'));
  const r = tool([root, '--merge', 'HEAD']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^main 这段.*test\/env\.js.*⇒ 这一边算牵到全部测试/m);
  assert.match(r.stdout, /^ {2}test\/reader\.test\.js$/m);
  assert.doesNotMatch(r.stdout, /跑全量/);
});
