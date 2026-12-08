const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  PYTHON, PYTHON_FLAGS, PYTHON_SKIP, SPAWN_PATH, TOOL,
  regexEscape, printedCd, tmpdir, git, tool, write, fixture, change,
} = require('./tool-affected-tests-helpers');

test('认不出命令的脚本只列文件；没有远端又没 --base 退 2', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t, { test: 'make test' });
  change(t, root, 'lib/b.js', 'module.exports = 3;\n');
  const r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /照项目自己的测试命令跑这几份/);
  assert.doesNotMatch(r.stdout, /mousecrew-tool test-run -- node/);
  const r2 = tool([root]);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr + r2.stdout, /--base/);
});

test('改 package.json / 测试脚本里写着的帮手 / 非 JS 代码 ⇒ 退 3 写明哪一种', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  // package.json
  change(t, root, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test test/*.test.js' } }));
  let r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 3, r.stdout);
  assert.match(r.stdout, /^跑全量：/);   // 第一行就是「跑全量：…」，不是「改到的」
  assert.match(r.stdout, /package\.json/);
  // 测试脚本里写着的文件（env.js 在 --require=./ 等号形式里）
  const root2 = fixture(t);
  change(t, root2, 'test/env.js', '// changed\n');
  r = tool([root2, '--base', 'HEAD~1']);
  assert.equal(r.status, 3, r.stdout);
  assert.match(r.stdout, /^跑全量：改了全局的东西.*test\/env\.js/);
  // 非 JS 代码
  const root3 = fixture(t);
  write(root3, 'tools/x.go', 'package main\n');
  git(t, root3, 'add', '-A'); git(t, root3, 'commit', '-qm', 'go');
  r = tool([root3, '--base', 'HEAD~1']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /JS\/TS 以外的代码/);
  // 全量分支不打脚本原文（C-003，原文跳过 pre 钩子）：pretest 的包改 package.json ⇒ 退3、打 npm test、没有一行 test-run -- node
  const root4 = fixture(t, { pretest: 'node setup.js', test: 'node --test test/*.test.js' });
  write(root4, 'setup.js', "console.log('x');\n");
  git(t, root4, 'add', '-A'); git(t, root4, 'commit', '-qm', 'setup');
  change(t, root4, 'package.json', JSON.stringify({ name: 'fixture2', scripts: { pretest: 'node setup.js', test: 'node --test test/*.test.js' } }));
  r = tool([root4, '--base', 'HEAD~1']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /^跑全量：/);
  assert.match(r.stdout, /mousecrew-tool test-run -- npm test$/m);
  assert.doesNotMatch(r.stdout, /test-run -- node/);
  // --list 碰上跑全量：stdout 空、原因在 stderr
  r = tool([root3, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 3);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /跑全量/);
});

test('跑全量时每一层每条测试脚本各打一行 npm 命令；一层脚本都没有才打那句泛话', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const fromRoot = (root) => spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, root, '--base', 'HEAD~1'], {
    encoding: 'utf8', cwd: root, env: { PATH: SPAWN_PATH, LANG: 'en_US.UTF-8' },
  });
  const commands = (stdout) => stdout.split('\n').filter((line) => line.includes('mousecrew-tool test-run --'));
  const goFile = (root) => {
    write(root, 'tools/x.go', 'package main\n');
    git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'go');
  };

  // 两层：根 test + ui/ 下 test:ui（带 pretest:ui）、test:smoke
  const two = fixture(t);
  write(two, 'ui/package.json', JSON.stringify({
    name: 'ui', scripts: { 'pretest:ui': 'node setup.js', 'test:ui': 'node --test test/*.test.mjs', 'test:smoke': 'node --test smoke/*.test.mjs', build: 'node build.js' },
  }));
  git(t, two, 'add', '-A'); git(t, two, 'commit', '-qm', 'ui');
  goFile(two);
  let r = fromRoot(two);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.deepEqual(commands(r.stdout), [
    '  mousecrew-tool test-run -- npm test',
    '  cd ui && mousecrew-tool test-run -- npm run test:ui',
    '  cd ui && mousecrew-tool test-run -- npm run test:smoke',
  ]);
  assert.doesNotMatch(r.stdout, /照项目自己的全量测试命令/);

  // 一层：只有根上的 test
  const one = fixture(t);
  goFile(one);
  r = fromRoot(one);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.deepEqual(commands(r.stdout), ['  mousecrew-tool test-run -- npm test']);

  // 一层测试脚本都没有 ⇒ 照旧那句泛话
  const none = fixture(t, { build: 'node build.js' });
  goFile(none);
  r = fromRoot(none);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.deepEqual(commands(r.stdout), []);
  assert.match(r.stdout, /照项目自己的全量测试命令、经 mousecrew-tool test-run 跑。/);
});

// 两种顺序各跑一遍同一组改动：只改 unit ⇒ 只列文件并要先跑 pretest:unit；
// unit + integration 一起改 ⇒ 整层只列文件（⛔ 换 test:all 打命令躲钩子）；
// 只改 integration ⇒ test:all 没钩子，照它打命令。

