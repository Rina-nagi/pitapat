const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  PYTHON, PYTHON_FLAGS, PYTHON_SKIP, SPAWN_PATH, TOOL,
  regexEscape, printedCd, tmpdir, git, tool, write, fixture, change,
} = require('./tool-affected-tests-helpers');

test('复合命令不是自己写的 node --test ⇒ 只列文件（B1）', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t, { test: 'node setup.js && node --test test/*.test.js' });
  write(root, 'setup.js', "console.log('x');\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'setup');
  change(t, root, 'lib/b.js', 'module.exports = 12;\n');
  const r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /照项目自己的测试命令跑这几份/);
  assert.doesNotMatch(r.stdout, /test-run -- node setup/);
  // 复合成分在 --test 后面同样不认（C-003）：&& / 第二个 node 不能混进命令
  const root5 = fixture(t, { test: 'node --test test/*.test.js && node after.js' });
  write(root5, 'after.js', "console.log('after');\n");
  git(t, root5, 'add', '-A'); git(t, root5, 'commit', '-qm', 'after');
  change(t, root5, 'lib/b.js', 'module.exports = 13;\n');
  const r5 = tool([root5, '--base', 'HEAD~1']);
  assert.equal(r5.status, 0, r5.stderr + r5.stdout);
  assert.match(r5.stdout, /照项目自己的测试命令跑这几份/);
  assert.doesNotMatch(r5.stdout, /test-run -- node/);
});

test('参数边界照原样带回；脚本目录相对调用处打；带引号通配认不出只列文件；通配盖不住的组只列文件', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t, { test: 'node --test --test-name-pattern="alpha beta" test/*.test.js' });
  change(t, root, 'lib/b.js', 'module.exports = 8;\n');
  // 从别的目录调：<repo> 打出来的 cd 得真进得去
  const elsewhere = tmpdir(t);
  const r = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, root, '--base', 'HEAD~1'], {
    encoding: 'utf8', cwd: elsewhere, env: { PATH: SPAWN_PATH, LANG: 'en_US.UTF-8' },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  // cd 是相对调用处的路径；--test-name-pattern 带空格照引号带回；通配换成挑出来的
  // cd 是相对调用处能真走到的路径；带空格的参数整个带引号，不拆成两个词
  const rel = printedCd(path.relative(elsewhere, root));
  assert.match(r.stdout, new RegExp(`cd ${regexEscape(rel)} && mousecrew-tool test-run --`));
  assert.match(r.stdout, /'--test-name-pattern=alpha beta'/);
  assert.doesNotMatch(r.stdout, /cd \. &&/);

  // 带引号的通配 ⇒ 认不出，只列文件
  const root2 = fixture(t, { test: 'node --test "test/*.test.js"' });
  change(t, root2, 'lib/b.js', 'module.exports = 9;\n');
  const r2 = tool([root2, '--base', 'HEAD~1']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /照项目自己的测试命令跑这几份/);
  assert.doesNotMatch(r2.stdout, /test-run -- node/);

  // 脚本只盖 test/*，别的目录的测试不能被它打包
  const root3 = fixture(t, { test: 'node --test test/*.test.js' });
  write(root3, 'other/second.test.js', "require('../lib/b');\n");
  git(t, root3, 'add', '-A'); git(t, root3, 'commit', '-qm', 'other');
  change(t, root3, 'lib/b.js', 'module.exports = 10;\n');
  const r3 = tool([root3, '--base', 'HEAD~1']);
  assert.equal(r3.status, 0, r3.stderr + r3.stdout);
  // test/* 盖不住 other/ ⇒ 整条只列文件，不打一个把 other 也塞进去的命令
  assert.doesNotMatch(r3.stdout, /test-run -- node --test test\/a\.test\.js other/);
  assert.match(r3.stdout, /照项目自己的测试命令跑这几份/);
});
