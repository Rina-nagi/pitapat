const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skip: PYTHON_SKIP } = require('./system-python');
const {
  tmpdir, git, tool, write, fixture, change,
} = require('./tool-affected-tests-helpers');

test('new URL 的第二个参数不是 import.meta.url ⇒ 不算相对引用', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'lib/loose.mjs', "export const one = new URL('./target.cjs', location.href);\nexport const two = new URL('./target.cjs', base);\n");
  write(root, 'lib/target.cjs', 'module.exports = 1;\n');
  write(root, 'test/loose.test.js', "require('../lib/loose.mjs');\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'loose');
  change(t, root, 'lib/target.cjs', 'module.exports = 2;\n');
  const w = tool([root, '--base', 'HEAD~1', '--why', 'test/loose.test.js']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.doesNotMatch(w.stdout, /引用 \.\/target\.cjs/);
});

test('new URL 指到仓里没有的文件 ⇒ 不连、不报错', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'lib/ghost.mjs', "export const missing = new URL('./nowhere.cjs', import.meta.url);\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'ghost');
  change(t, root, 'lib/b.js', 'module.exports = 7;\n');
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n'), ['test/a.test.js']);
});

test('祖先目录是软链 ⇒ index 里的仓外文件不进图、不被当测试读', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  const outside = tmpdir(t);
  fs.mkdirSync(path.join(outside, 'realdir'), { recursive: true });
  // 仓外那份内容和下面普通目录对照一字不差：它被当测试读进来就一定会挑上 lib/b.js 的改动
  write(outside, 'realdir/secret.test.js', "require('../lib/b');\n");
  // src 先当真目录把 secret.test.js 提交进 index，再把整个目录换成指向仓外的软链
  write(root, 'src/secret.test.js', "require('../lib/b');\n");
  write(root, 'src/normal.js', "module.exports = 0;\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'real-src');
  fs.rmSync(path.join(root, 'src'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'realdir'), path.join(root, 'src'));
  // 末级文件软链对照（不提交，ls-files --others 看得见）
  fs.symlinkSync(path.join(outside, 'realdir', 'secret.test.js'), path.join(root, 'lib', 'linked.js'));
  // 用 --files 指定改动（绕开 git diff 的类型变化，只看读取边界）
  const r = tool([root, '--files', 'lib/b.js', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  // 若读了仓外 secret.test.js，它会以测试身份出现在结果里
  assert.deepEqual(r.stdout.trim().split('\n'), ['test/a.test.js']);

  // 普通目录对照：src 是真实目录时，index 里那份 secret.test.js 挑得上
  const root2 = fixture(t);
  write(root2, 'src/secret.test.js', "require('../lib/b');\n");
  write(root2, 'src/normal.js', "module.exports = 0;\n");
  git(t, root2, 'add', '-A'); git(t, root2, 'commit', '-qm', 'real-src');
  const r2 = tool([root2, '--files', 'lib/b.js', '--list']);
  assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  assert.deepEqual(r2.stdout.trim().split('\n').sort(), ['src/secret.test.js', 'test/a.test.js']);
});

test('new URL(相对路径, import.meta.url) 算相对引用：改了样张驱动挑得上引它的测试', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  // 路径里带 sub/../：路径字那条线对不上它（仓里没有 sub/），只有引用那条线连得上
  write(root, 'renderer/sample-samples.mjs', "export const url = new URL('./sub/../sample-driver.cjs', import.meta.url);\n");
  write(root, 'renderer/sample-driver.cjs', 'module.exports = () => 1;\n');
  write(root, 'renderer/sample-layout.test.mjs', "require('./sample-samples.mjs');\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'samples');
  change(t, root, 'renderer/sample-driver.cjs', 'module.exports = () => 2;\n');
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n'), ['renderer/sample-layout.test.mjs']);
  const w = tool([root, '--base', 'HEAD~1', '--why', 'renderer/sample-layout.test.mjs']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /引用 \.\/sub\/\.\.\/sample-driver\.cjs/);
});

test('会扫目录的测试写 new URL(\'.\', import.meta.url) ⇒ 同层和下面各层的文件改了都挑上它', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'checks/launch-guard.test.mjs', "import { readdirSync } from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nreaddirSync(fileURLToPath(new URL('.', import.meta.url)));\n");
  write(root, 'checks/driver.cjs', 'module.exports = 1;\n');
  write(root, 'checks/deep/more.cjs', 'module.exports = 1;\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'guard');
  for (const rel of ['checks/driver.cjs', 'checks/deep/more.cjs']) {
    const r = tool([root, '--files', rel, '--list']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual(r.stdout.trim().split('\n'), ['checks/launch-guard.test.mjs'], rel);
  }
  const w = tool([root, '--files', 'checks/driver.cjs', '--why', 'checks/launch-guard.test.mjs']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /扫目录 '\.'/);
});

test('会扫目录的测试把多段目录路径先写进常量再拼模板串 ⇒ 下面各层改了挑上它；只有一段的不写在 join 里照旧不挑', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'test/app-gate.test.js', "const fs = require('node:fs');\nconst app = 'ui/app';\nconst runner = 'pi';\n"
    + "fs.readdirSync(`${app}/src/deep`);\nfs.readdirSync(`${runner}/deep`);\n");
  write(root, 'ui/app/src/deep/view.jsx', 'export const view = 1;\n');
  write(root, 'pi/deep/x.js', 'module.exports = 1;\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'gate');
  const r = tool([root, '--files', 'ui/app/src/deep/view.jsx', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n'), ['test/app-gate.test.js'], '多段路径字不在 join 里也该挑上');
  const w = tool([root, '--files', 'ui/app/src/deep/view.jsx', '--why', 'test/app-gate.test.js']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /扫目录 'ui\/app'/);
  const single = tool([root, '--files', 'pi/deep/x.js', '--list']);
  assert.equal(single.status, 0, single.stderr + single.stdout);
  assert.equal(single.stdout.trim(), '', '只有一段的不写在 join 里不该挑');
});

test('会扫目录的帮手写 new URL(\'../\', import.meta.url) ⇒ 上一层里别的目录的文件改了，挑得上引这份帮手的测试', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'ui/test/scan-contract.mjs', "import { readdirSync } from 'node:fs';\nexport const files = readdirSync(new URL('../', import.meta.url), { recursive: true });\n");
  write(root, 'ui/test/scan-contract.test.mjs', "import './scan-contract.mjs';\n");
  write(root, 'ui/src/view.jsx', 'export const view = 1;\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'contract');
  const r = tool([root, '--files', 'ui/src/view.jsx', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n'), ['ui/test/scan-contract.test.mjs']);
});

test('new URL 拼出来是仓库根或仓外 ⇒ 不当扫目录（扫全仓只认 git ls-files）', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'tools/test/root-scan.test.mjs', "import { readdirSync } from 'node:fs';\nreaddirSync(new URL('../../', import.meta.url));\nreaddirSync(new URL('../../..', import.meta.url));\n");
  write(root, 'misc/loose.cjs', 'module.exports = 1;\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'root-scan');
  const r = tool([root, '--files', 'misc/loose.cjs', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stdout.trim(), '');
});

test('写了 new URL(\'.\', import.meta.url) 但不扫目录 ⇒ 不连', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'cfg/root.test.mjs', "export const here = new URL('.', import.meta.url);\n");
  write(root, 'cfg/other.cjs', 'module.exports = 1;\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'no-walk');
  const r = tool([root, '--files', 'cfg/other.cjs', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stdout.trim(), '');
});

test('改样式：不穿过把 .css 换成空的帮手，被 import 连上的只留看画面的，直接读原文的照挑', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = path.join(tmpdir(t), 'repo');
  fs.mkdirSync(root, { recursive: true });
  write(root, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test test/*.test.js' } }));
  write(root, 'src/app.js', "import './app.css';\nexport const x = 1;\n");
  write(root, 'src/app.css', '.a { color: red; }\n');
  write(root, 'test/stub-harness.js', "module.exports = { entry: 'src/app.js', loader: { '.css': 'empty' } };\n");
  write(root, 'test/logic.test.js', "require('./stub-harness');\n");
  write(root, 'test/plain.test.js', "const entry = 'src/app.js';\n");
  write(root, 'test/visual.test.js', "const entry = 'src/app.js';\nconst look = 'getComputedStyle';\n");
  write(root, 'test/reads-css.test.js', "require('fs').readFileSync('src/app.css', 'utf8');\n");
  write(root, 'test/sampled.test.js', "const entry = 'src/app.js';\nrequire('fs').readFileSync('out/after-computed.json', 'utf8');\n");
  write(root, 'src/tokens.css', ':root { --limit: 2; }\n');
  write(root, 'src/reader.js', "require('./app.css');\nexports.tokens = require('fs').readFileSync(require('path').join(__dirname, './tokens.css'), 'utf8');\n");
  write(root, 'test/reader.test.js', "require('../src/reader.js');\n");
  write(root, 'src/both.js', "require('./tokens.css');\nexports.tokens = require('fs').readFileSync(require('path').join(__dirname, './tokens.css'), 'utf8');\n");
  write(root, 'test/both.test.js', "require('../src/both.js');\n");
  write(root, 'src/one-line.js', "require('./tokens.css'); exports.tokens = require('fs').readFileSync(new URL('./tokens.css', 'file:///fixture/src/'), 'utf8');\n");
  write(root, 'test/one-line.test.js', "require('../src/one-line.js');\n");
  write(root, 'src/css-stub.js', "module.exports = { loader: { '.css': 'empty' }, tokens: require('fs').readFileSync(require('path').join(__dirname, 'tokens.css'), 'utf8') };\n");
  write(root, 'test/css-stub.test.js', "require('../src/css-stub.js');\n");
  git(t, root, 'init', '-q', '-b', 'main');
  git(t, root, 'add', '-A');
  git(t, root, 'commit', '-qm', 'init');

  const style = tool([root, '--files', 'src/app.css', '--list']);
  assert.equal(style.status, 0, style.stderr + style.stdout);
  assert.deepEqual(style.stdout.trim().split('\n').sort(),
    ['test/reads-css.test.js', 'test/sampled.test.js', 'test/visual.test.js']);
  const why = tool([root, '--files', 'src/app.css', '--why', 'test/plain.test.js']);
  assert.match(why.stdout, /没被挑上/);
  // 同一个模块 import 了一份样式、又直接读另一份：两份一起改，读原文的那条线照挑
  const both = tool([root, '--files', 'src/tokens.css', 'src/app.css', '--list']);
  assert.equal(both.status, 0, both.stderr + both.stdout);
  assert.ok(both.stdout.split('\n').includes('test/reader.test.js'), both.stdout);
  // 同一个模块既 import 又直接读同一份：抹掉 import 那一串以后还写着它，照挑
  const same = tool([root, '--files', 'src/tokens.css', '--list']);
  assert.equal(same.status, 0, same.stderr + same.stdout);
  assert.ok(same.stdout.split('\n').includes('test/both.test.js'), same.stdout);
  assert.ok(same.stdout.split('\n').includes('test/one-line.test.js'), same.stdout);  // import 和读取写在同一行
  // 把 .css 换成空的帮手自己直接读了某份样式：它照样是那一份的读者
  assert.ok(same.stdout.split('\n').includes('test/css-stub.test.js'), same.stdout);

  const code = tool([root, '--files', 'src/app.js', '--list']);
  assert.equal(code.status, 0, code.stderr + code.stdout);
  assert.deepEqual(code.stdout.trim().split('\n').sort(),
    ['test/logic.test.js', 'test/plain.test.js', 'test/sampled.test.js', 'test/visual.test.js']);
});

test('require 链和路径字两种线都挑得上，--why 打得出链', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  change(t, root, 'lib/b.js', 'module.exports = 2;\n');
  const r = tool([root, '--base', 'HEAD~1']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /test\/a\.test\.js/);
  assert.match(r.stdout, /牵到的测试 1\/2/);
  assert.match(r.stdout, /mousecrew-tool test-run -- node --require=\.\/test\/env\.js --test --test-timeout=20000 test\/a\.test\.js/);
  const w = tool([root, '--base', 'HEAD~1', '--why', 'test/a.test.js']);
  assert.equal(w.status, 0);
  assert.match(w.stdout, /a\.test\.js/);
  assert.match(w.stdout, /lib\/b\.js（改到的）/);
  const w2 = tool([root, '--base', 'HEAD~1', '--why', 'test/none.test.js']);
  assert.equal(w2.status, 1);
});

test('require.resolve(相对路径) 算相对引用：先拿路径再 require 变量、后面再拼东西的都挑得上，只写变量的挑不上', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'lib/pi-tree.js', 'module.exports = 1;\n');
  // 路径不写扩展名：路径字那条线对不上 lib/pi-tree.js，只有引用那条线连得上
  write(root, 'test/resolve.test.js', "const modulePath = require.resolve('../lib/pi-tree');\nrequire(modulePath);\n");
  write(root, 'test/dynamic.test.js', 'const target = process.argv[2];\nrequire(require.resolve(target));\n');
  // 开头是相对路径字面量、后面再拼东西：跟 require('../lib/pi-tree' + s) 一样认
  write(root, 'test/concat.test.js', "const s = process.argv[2];\nrequire(require.resolve('../lib/pi-tree' + s));\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'resolve');
  change(t, root, 'lib/pi-tree.js', 'module.exports = 2;\n');
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n').sort(), ['test/concat.test.js', 'test/resolve.test.js']);
  const w = tool([root, '--base', 'HEAD~1', '--why', 'test/resolve.test.js']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /引用 \.\.\/lib\/pi-tree/);
});

test('测试和 test/ 下的帮手调了 git ls-files 算读全仓：改哪份文件、改别的测试都挑得上用它的测试；只在注释里写着的、产品代码里调的不算', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  const lsFilesSpelledApart = ['ls', 'files'].join('-');
  write(root, 'test/list-helper.js', `const { execFileSync } = require('child_process');\nmodule.exports = () => execFileSync('git', ['${lsFilesSpelledApart}', '-z']);\n`);
  write(root, 'test/gate.test.js', "require('./list-helper')();\n");
  write(root, 'test/shell-gate.test.js', `require('child_process').execSync('git ${lsFilesSpelledApart} --cached');\n`);
  write(root, 'test/comment-only.test.js', `// git ${lsFilesSpelledApart} --others 看得见\nmodule.exports = 1;\n`);
  write(root, 'test/comment-helper.js', `// see \`git ${lsFilesSpelledApart}\` in another test\n/* execFileSync('git', ['${lsFilesSpelledApart}']) */\nmodule.exports = () => 1;\n`);
  write(root, 'test/comment.test.js', "require('./comment-helper')();\n");
  write(root, 'lib/sweep.js', `module.exports = (dir) => require('child_process').execFileSync('git', ['-C', dir, '${lsFilesSpelledApart}']);\n`);
  write(root, 'test/sweep.test.js', "require('../lib/sweep');\n");
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'gates');
  change(t, root, 'docs.md', 'changed\n');
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n').sort(), ['test/gate.test.js', 'test/shell-gate.test.js']);
  const w = tool([root, '--base', 'HEAD~1', '--why', 'test/gate.test.js']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /test\/list-helper\.js {2}←扫目录（git ls-files 列全仓）— {2}docs\.md/);
  assert.match(w.stdout, /docs\.md（改到的）/);
  change(t, root, 'test/a.test.js', "const a = require('../lib/a');\nconst help = require('./helper-utils');\nhelp();\nhelp();\n");
  const fromTest = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(fromTest.status, 0, fromTest.stderr + fromTest.stdout);
  assert.deepEqual(fromTest.stdout.trim().split('\n').sort(), ['test/a.test.js', 'test/gate.test.js', 'test/shell-gate.test.js']);
});

test('只删了文件也挑得上读全仓的测试；删掉的测试自己不列', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  const lsFilesSpelledApart = ['ls', 'files'].join('-');
  write(root, 'test/list-helper.js', `const { execFileSync } = require('child_process');\nmodule.exports = () => execFileSync('git', ['${lsFilesSpelledApart}', '-z']);\n`);
  write(root, 'test/gate.test.js', "require('./list-helper')();\n");
  write(root, 'retired.md', 'old\n');
  write(root, 'test/old.test.js', 'module.exports = 1;\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'gate');
  git(t, root, 'rm', '-q', 'retired.md'); git(t, root, 'commit', '-qm', 'retire');
  const w = tool([root, '--base', 'HEAD~1', '--why', 'test/gate.test.js']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /test\/list-helper\.js {2}←扫目录（git ls-files 列全仓）— {2}retired\.md\n/);
  assert.match(w.stdout, /retired\.md（改到的）/);
  git(t, root, 'rm', '-q', 'test/old.test.js'); git(t, root, 'commit', '-qm', 'drop old test');
  const r = tool([root, '--base', 'HEAD~2', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n'), ['test/gate.test.js']);
});

test('认列全仓：同一行有正则里的 // 照认，只有 ls-files 字样没有 git 命令的不认，整段块注释里的不认，块注释后面的代码照认', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  const lsFilesSpelledApart = ['ls', 'files'].join('-');
  const call = `execFileSync('git', ['${lsFilesSpelledApart}', '-z'])`;
  write(root, 'test/url-helper.js', `const { execFileSync } = require('child_process');\nmodule.exports = (input = '') => /https?:\\/\\//.test(input) ? [] : ${call};\n`);
  write(root, 'test/label-helper.js', `const subcommandLabel = '${lsFilesSpelledApart}';\nmodule.exports = () => subcommandLabel;\n`);
  write(root, 'test/block-helper.js', `/*\n  ${call}\n*/\nmodule.exports = () => 1;\n`);
  write(root, 'test/after-block-helper.js', `const { execFileSync } = require('child_process');\n/* list */ module.exports = () => ${call};\n`);
  for (const name of ['url', 'label', 'block', 'after-block']) write(root, `test/${name}.test.js`, `require('./${name}-helper')();\n`);
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'readers');
  change(t, root, 'docs.md', 'changed\n');
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n').sort(), ['test/after-block.test.js', 'test/url.test.js']);
});

test('只改样式：经把 .css 换成空的帮手用到读全仓的，照样挑上', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  const lsFilesSpelledApart = ['ls', 'files'].join('-');
  write(root, 'test/read-tracked.js', `const { execFileSync } = require('child_process');\nmodule.exports = () => execFileSync('git', ['${lsFilesSpelledApart}']);\n`);
  write(root, 'test/pack.js', "module.exports = { loader: { '.css': 'empty' }, list: require('./read-tracked') };\n");
  write(root, 'test/pack.test.js', "require('./pack').list();\n");
  write(root, 'view.css', 'a {}\n');
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'pack');
  change(t, root, 'view.css', 'a { color: red; }\n');
  const w = tool([root, '--base', 'HEAD~1', '--why', 'test/pack.test.js']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /test\/read-tracked\.js {2}←扫目录（git ls-files 列全仓）— {2}view\.css/);
});

test('夹具里的帮手自己 require 的产品代码照样连；夹具里只写着的路径字不算', (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  write(root, 'src/x.js', 'module.exports = 1;\n');
  write(root, 'test/fixtures/harness.js', "const x = require('../../src/x.js');\nmodule.exports = () => x;\n");
  write(root, 'test/harness-user.test.js', "require('./fixtures/harness')();\n");
  write(root, 'test/fixtures/fake/y.js', "module.exports = 'src/x.js';\n");
  const listDir = ['readdir', 'Sync'].join('');
  write(root, 'test/fake-reader.test.js', `const fs = require('fs');\nconst path = require('path');\nfs.${listDir}(path.join(__dirname, 'fixtures', 'fake'));\n`);
  git(t, root, 'add', '-A'); git(t, root, 'commit', '-qm', 'fixtures');
  change(t, root, 'src/x.js', 'module.exports = 2;\n');
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.stdout.trim().split('\n'), ['test/harness-user.test.js']);
  const w = tool([root, '--base', 'HEAD~1', '--why', 'test/harness-user.test.js']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /test\/fixtures\/harness\.js {2}←引用 \.\.\/\.\.\/src\/x\.js— {2}src\/x\.js/);
});
