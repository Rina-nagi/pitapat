const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PYTHON_SKIP, git, tool, write, fixture, change,
} = require('./tool-affected-tests-helpers');

function preHookOrder(t, order) {
  // 夹具：一层里 pretest:unit + test:unit（带钩子）+ test:all（无钩子，盖 unit 和 integration）
  const make = (order) => {
    const scripts = order === 'all-first'
      ? { 'test:all': 'node --test unit/*.test.js integration/*.test.js', 'pretest:unit': 'node setup.js', 'test:unit': 'node --test unit/*.test.js' }
      : { 'pretest:unit': 'node setup.js', 'test:unit': 'node --test unit/*.test.js', 'test:all': 'node --test unit/*.test.js integration/*.test.js' };
    const root = fixture(t);
    write(root, 'pkg/package.json', JSON.stringify({ name: 'pkg', scripts }));
    write(root, 'pkg/setup.js', "console.log('setup');\n");
    write(root, 'pkg/unit/a.test.js', "require('../lib-unit');\n");
    write(root, 'pkg/integration/b.test.js', "require('../lib-int');\n");
    write(root, 'pkg/lib-unit.js', "module.exports = 1;\n");
    write(root, 'pkg/lib-int.js', "module.exports = 1;\n");
    git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'pkg');
    return root;
  };
  // 只改 unit ⇒ 只列文件，写要先跑 pretest:unit
  let root = make(order);
  change(t, root, 'pkg/lib-unit.js', 'module.exports = 2;\n');
  let r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /test:unit.*跑之前要先跑 pretest:unit/, `order=${order}`);
  assert.doesNotMatch(r.stdout, /test-run -- node --test/);
  // unit + integration 一起改 ⇒ 整层只列文件（⛔ 换 test:all 打命令躲钩子）
  root = make(order);
  write(root, 'pkg/lib-unit.js', 'module.exports = 3;\n');
  write(root, 'pkg/lib-int.js', 'module.exports = 3;\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'both');
  r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /跑之前要先跑 pretest:unit/, `order=${order}`);
  assert.doesNotMatch(r.stdout, /test-run -- node --test/);
  assert.match(r.stdout, /pkg\/integration\/b\.test\.js/);
  // 只改 integration ⇒ test:all 没有钩子，照它打命令
  root = make(order);
  change(t, root, 'pkg/lib-int.js', 'module.exports = 4;\n');
  r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /mousecrew-tool test-run -- node --test integration\/b\.test\.js/, `order=${order}`);
  assert.doesNotMatch(r.stdout, /跑之前要先跑/);
}

test('根层的 pre 钩子同样整层只列（desktop 情形）；同层无钩子的包照旧打命令', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'desktop/package.json', JSON.stringify({
    name: 'desk',
    scripts: { 'pretest:renderer': 'node install-electron.js', 'test:renderer': 'node --test renderer/test/*.test.mjs' },
  }));
  write(root, 'desktop/install-electron.js', "console.log('install');\n");
  write(root, 'desktop/renderer/test/ui.test.mjs', "import '../src/ui.js';\n");
  write(root, 'desktop/renderer/src/ui.js', "export const x = 1;\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'desk');
  // --files 指定：package.json、install-electron.js 是脚本里写着的全局文件，进 diff 会整仓全量（那是另一条验收，不在这里混着测）
  const r = tool([root, '--files', 'lib/b.js', 'desktop/renderer/src/ui.js']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /mousecrew-tool test-run -- node --require=\.\/test\/env\.js --test --test-timeout=20000 test\/a\.test\.js/);
  assert.match(r.stdout, /test:renderer.*跑之前要先跑 pretest:renderer/);
  assert.doesNotMatch(r.stdout, /node --test renderer\/test\/ui\.test\.mjs/);
});

test('pre 钩子按每份测试记：混合改动整层只列文件（C-001 + C-002）：all-first', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  preHookOrder(t, 'all-first');
});

test('pre 钩子按每份测试记：混合改动整层只列文件（C-001 + C-002）：unit-first', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  preHookOrder(t, 'unit-first');
});
