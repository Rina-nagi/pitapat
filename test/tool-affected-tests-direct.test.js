const test = require('node:test');
const assert = require('node:assert/strict');
const { PYTHON_SKIP, git, tool, write, fixture } = require('./tool-affected-tests-helpers');

function directFixture(t) {
  const root = fixture(t);
  write(root, 'ui/Button.jsx', 'export const Button = () => null;\n');
  write(root, 'ui/Page.jsx', "import { Button } from './Button.jsx';\nexport const Page = Button;\n");
  write(root, 'test/page.test.js', "const entry = 'ui/Page.jsx';\nrequire('node:test')('page', () => entry);\n");
  write(root, 'lib/c.js', 'module.exports = 3;\n');
  write(root, 'test/c-helper.js', "module.exports = require('../lib/c.js');\n");
  write(root, 'test/c.test.js', "require('./c-helper.js');\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'ui');
  return root;
}

function list(root, ...args) {
  const r = tool([root, ...args, '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r.stdout.split('\n').filter(Boolean);
}

test('--direct：产品文件只走一跳，测试那一侧照旧走到底；不带 --direct 照整条链', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = directFixture(t);
  assert.deepEqual(list(root, '--direct', '--files', 'lib/b.js'), []);
  assert.deepEqual(list(root, '--files', 'lib/b.js'), ['test/a.test.js']);
  assert.deepEqual(list(root, '--direct', '--files', 'lib/a.js'), ['test/a.test.js']);
  assert.deepEqual(list(root, '--direct', '--files', 'test/helper-utils.js'), ['test/a.test.js']);
  assert.deepEqual(list(root, '--direct', '--files', 'lib/c.js'), ['test/c.test.js']);
  assert.deepEqual(list(root, '--direct', '--files', 'lib/a.js', 'lib/b.js'), ['test/a.test.js']);
});

test('--bundled 的目录顺着引用走到底；只给 --direct 不给它就只走一跳', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = directFixture(t);
  assert.deepEqual(list(root, '--direct', '--bundled', 'ui/', '--files', 'ui/Button.jsx'), ['test/page.test.js']);
  assert.deepEqual(list(root, '--direct', '--bundled', './ui', '--files', 'ui/Button.jsx'), ['test/page.test.js']);
  assert.deepEqual(list(root, '--direct', '--files', 'ui/Button.jsx'), []);
  assert.deepEqual(list(root, '--files', 'ui/Button.jsx'), ['test/page.test.js']);
  assert.deepEqual(list(root, '--direct', '--bundled', 'ui/', '--files', 'lib/b.js'), []);
  assert.deepEqual(list(root, '--direct', '--bundled', 'li', '--files', 'lib/b.js'), []);
});

test('--direct 改样式：只挑列全仓文件的测试，经别的产品文件才连上的读者和会看画面的测试都不挑', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = directFixture(t);
  write(root, 'lib/x.css', '.x { color: red; }\n');
  write(root, 'lib/comp.js', "import './x.css';\nexport const comp = 1;\n");
  write(root, 'lib/page.js', "import { comp } from './comp.js';\nexport default comp;\n");
  write(root, 'test/look.test.js', "require('../lib/page.js');\nglobalThis.getComputedStyle;\n");
  write(root, 'lib/theme.js', "module.exports = require('fs').readFileSync('lib/x.css', 'utf8');\n");
  write(root, 'test/theme.test.js', "require('../lib/theme.js');\n");
  write(root, 'test/list.test.js', "require('child_process').execFileSync('git', ['ls-files']);\n");
  write(root, 'lib/scan.js', "const fs = require('fs');\nconst path = require('path');\n"
    + "module.exports = fs.readdirSync(path.join(__dirname, '..', 'test'));\n");
  write(root, 'test/scan.test.js', "require('../lib/scan.js');\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'styles');
  const whole = list(root, '--files', 'lib/x.css');
  for (const f of ['test/look.test.js', 'test/theme.test.js', 'test/list.test.js', 'test/scan.test.js']) {
    assert.ok(whole.includes(f), `${f} 照整条链挑得上：${whole}`);
  }
  assert.deepEqual(list(root, '--direct', '--files', 'lib/x.css'), ['test/list.test.js']);
});

test('--direct 下 --why 照同一套挑法；改了 JS/TS 以外的代码照旧退 3', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = directFixture(t);
  const why = tool([root, '--direct', '--files', 'lib/b.js', '--why', 'test/a.test.js']);
  assert.equal(why.status, 1, why.stderr + why.stdout);
  assert.match(why.stdout, /test\/a\.test\.js 没被挑上/);
  const chain = tool([root, '--direct', '--bundled', 'ui', '--files', 'ui/Button.jsx', '--why', 'test/page.test.js']);
  assert.equal(chain.status, 0, chain.stderr + chain.stdout);
  assert.match(chain.stdout, /ui\/Page\.jsx/);
  const foreign = tool([root, '--direct', '--files', 'lib/run.py', '--list']);
  assert.equal(foreign.status, 3, foreign.stderr + foreign.stdout);
  assert.equal(foreign.stdout, '');
  assert.match(foreign.stderr, /跑全量：改了 JS\/TS 以外的代码（lib\/run\.py）/);
});

test('--direct 不和 --merge 一起用；--bundled 只和 --direct 一起用', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = directFixture(t);
  const merge = tool([root, '--direct', '--merge', 'HEAD']);
  assert.equal(merge.status, 2, merge.stderr + merge.stdout);
  assert.match(merge.stderr, /--direct 不和 --merge 一起用/);
  const lone = tool([root, '--bundled', 'ui', '--files', 'ui/Button.jsx']);
  assert.equal(lone.status, 2, lone.stderr + lone.stdout);
  assert.match(lone.stderr, /--bundled 只和 --direct 一起用/);
});
