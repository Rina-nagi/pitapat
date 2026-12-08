const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'kit', 'tools', 'affected-tests.py');
// Which Python and which PATH:单在 test/system-python.js 一处判（Windows 上 PATH 上的 python + 宿主 PATH，POSIX 照旧）。
const { python: PYTHON, spawnPath: SPAWN_PATH, flags: PYTHON_FLAGS, skip: PYTHON_SKIP } = require('./system-python');
const {
  regexEscape, printedCd, tmpdir, git, tool, write, fixture, change,
} = require('./tool-affected-tests-helpers');

test('改了谁都不读的文件 ⇒ 不用跑', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'docs/lonely.md', 'nobody reads me\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'lonely');
  const r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /没有测试读得到这些改动，不用跑测试/);
});

test('--base 给的名字照原样打，不截', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  git(t, root, 'tag', 'before-lonely');
  write(root, 'docs/lonely.md', 'nobody reads me\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'lonely');
  const r = tool([root, '--base', 'before-lonely']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /改到的（比 before-lonely，1 份）/);
});

test('路径字连上的数据文件也挑得上', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  change(t, root, 'docs/note.md', 'bye\n');
  // lib/reader.js 写着 'docs/note.md'，test/reader.test.js 引 lib/reader ⇒ 路径字正例到测试终点
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n'), ['test/reader.test.js']);
});

test('test/ 下的帮手不列成测试、改它挑得上引它的测试', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  change(t, root, 'test/helper-utils.js', 'module.exports = function help() { return 1; };\n');
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0);
  assert.deepEqual(r.stdout.trim().split('\n'), ['test/a.test.js']);
});

test('仓里没有 JS 测试 ⇒ 退 3', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = path.join(tmpdir(t), 'py-repo');
  fs.mkdirSync(root, { recursive: true });
  write(root, 'main.py', 'print(1)\n');
  write(root, 'README.md', 'x\n');
  git(t, root, 'init', '-q', '-b', 'main');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'init');
  write(root, 'README.md', 'y\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'c');
  const r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /没有.*JS\/TS 测试|JS\/TS 测试都没有/);
});

test('脚本里 ../ 相对路径引用真存在 ⇒ 改它跑全量（B2）', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'pkg/package.json', JSON.stringify({
    name: 'pkg',
    scripts: { test: 'node --require=../shared/setup.js --test test/*.test.js' },
  }));
  write(root, 'pkg/test/p.test.js', "require('../lib');\n");
  write(root, 'pkg/lib.js', "module.exports = 1;\n");
  write(root, 'shared/setup.js', "// shared preload\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'pkg');
  change(t, root, 'shared/setup.js', '// changed\n');
  const r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /^跑全量：改了全局的东西.*shared\/setup\.js/);
});

test('__tests__/ 下的 JS 算测试', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  // 普通名（不是 *.test.*）也要认成测试
  write(root, 'src/__tests__/x.js', "require('../y');\n");
  write(root, 'src/y.js', "module.exports = 9;\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'add');
  change(t, root, 'src/y.js', 'module.exports = 10;\n');
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^src\/__tests__\/x\.js$/m);
});
