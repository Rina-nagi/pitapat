const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'kit', 'tools', 'codemap.py');
const { python: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, skip: PYTHON_SKIP } = require('./system-python');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-test-'));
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

function codemap(args) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, ...args], {
    encoding: 'utf8', env: { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' },
  });
}

function fixture(t) {
  const root = path.join(tmpdir(t), 'repo');
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'cjs.js'),
    "const path = require('path');\nconst a = require('./a');\nfunction foo() { return a; }\nmodule.exports = { foo, bar: 1, baz() { return path.sep; } };\nmodule.exports.extra = 2;\n");
  fs.writeFileSync(path.join(root, 'lib', 'esm.mjs'),
    "import { foo } from './cjs.js';\nimport React from 'react';\nexport default function Main() { return [foo, React]; }\nexport const k = 1, j = 2;\nconst x = 3;\nexport { x as y };\nexport * from './a.js';\n");
  fs.writeFileSync(path.join(root, 'lib', 'a.js'),
    "const b = require('./b');\nmodule.exports = function A() { return b; };\n");
  fs.writeFileSync(path.join(root, 'lib', 'b.js'),
    "const a = require('./a.js');\nexports.B = 1;\n");
  fs.writeFileSync(path.join(root, 'lib', 'missing.js'),
    "const gone = require('./nope');\nconst name = 'b';\nconst lazy = require('./' + name);\nmodule.exports = new Map([[gone, lazy]]);\n");
  fs.writeFileSync(path.join(root, 'lib', 'comment.js'),
    "// const a = require('./a');\n/* const b = require('./b');\n   import x from './cjs.js'; */\nconst s = \"require('./esm.mjs')\";\nconst t = `${s} import y from './b.js'`;\nmodule.exports = 1;\n");
  git(t, os.tmpdir(), 'init', '-q', root);
  git(t, root, 'add', '-A');
  return root;
}

test('codemap：环、?解析不到、注释里的不算、导出、包、--top、--who', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  const LIST = codemap([root]).stdout;
  const CYC = codemap([root, '--cycles']).stdout;
  const WHO_A = codemap([root, '--who', 'lib/a.js']).stdout;
  const WHO_B = codemap([root, '--who', 'lib/b.js']).stdout;
  const TOP = codemap([root, '--top', '2']).stdout;
  const lineOf = (text, s) => text.split('\n').find(l => l.includes(s)) || '';

  // 环
  assert.match(CYC, /共 1 组/);
  assert.match(CYC, /lib\/a\.js → lib\/b\.js → lib\/a\.js/);
  // 不存在的文件
  assert.match(lineOf(LIST, 'lib/missing.js '), /\?\.\/nope/);
  assert.ok(!lineOf(LIST, 'lib/missing.js ').includes('./b'));
  assert.ok(!LIST.split('\n').filter(l => !l.includes('lib/missing.js ')).join('\n').includes('?./'));
  assert.match(lineOf(LIST, 'lib/missing.js '), /导出 \?/);
  // 注释 / 字符串里的不算
  assert.ok(!lineOf(LIST, 'lib/comment.js ').includes('→ 引'));
  assert.match(WHO_A, /被引用（3 个文件/);
  assert.ok(!WHO_A.includes('comment.js'));
  assert.match(WHO_B, /被引用（1 个文件/);
  assert.ok(!WHO_B.includes('comment.js'));
  // 导出
  assert.match(lineOf(LIST, 'lib/cjs.js '), /导出 foo bar baz extra/);
  assert.match(lineOf(LIST, 'lib/esm.mjs '), /导出 default\(Main\) k j y \*\(\.\/a\.js\)/);
  assert.match(lineOf(LIST, 'lib/a.js '), /导出 A/);
  assert.match(lineOf(LIST, 'lib/b.js '), /导出 B/);
  assert.match(lineOf(LIST, 'lib/comment.js '), /导出 \(常量 1\)/);
  // 包
  assert.match(LIST, /用到的包（括号里是几个文件用到）：react\(1\)/);
  assert.match(LIST, /Node 内置：path\(1\)/);
  assert.ok(!lineOf(LIST, 'lib/esm.mjs ').includes('react'));
  // --top
  assert.match(TOP, / {2}2\. /);
  assert.ok(!TOP.includes('  3. '));
});

test('codemap：退出码', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = fixture(t);
  const rc = (args) => codemap(args).status;
  assert.equal(rc([root]), 0);
  assert.equal(rc(['--help']), 0);
  assert.equal(rc([]), 2);
  assert.equal(rc([root, '--top', 'abc']), 2);
  assert.equal(rc([root, '--bogus']), 2);
  assert.equal(rc([root, '--who', 'lib/nope.js']), 2);
  assert.equal(rc([root, 'nosuchdir']), 2);
  assert.equal(rc([os.tmpdir()]), 2);
});

test('codemap：扫到 0 个源码文件时说它只认 JS / TS，退 0', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = path.join(tmpdir(t), 'repo');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'hi\n');
  git(t, os.tmpdir(), 'init', '-q', root);
  git(t, root, 'add', '-A');
  const out = codemap([root]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /只认 JS \/ TS|\.js \.mjs \.cjs \.ts \.tsx \.jsx/);
});

test('codemap：--who 非源码文件说「不是扫描范围里的源码文件」，退 0', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = path.join(tmpdir(t), 'repo');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'hi\n');
  fs.writeFileSync(path.join(root, 'b.js'), 'module.exports = 1\n');
  git(t, os.tmpdir(), 'init', '-q', root);
  git(t, root, 'add', '-A');
  const out = codemap([root, '--who', 'a.txt']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /不是扫描范围里的源码文件/);
});

test('codemap：仓里有一份坏的 src/ARCHITECTURE.md，--who 不打 ⚠️（通用版不读它）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = path.join(tmpdir(t), 'repo');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'down.js'), "const u = require('./up');\nmodule.exports = 1;\n");
  fs.writeFileSync(path.join(root, 'src', 'up.js'), "module.exports = 1;\n");
  fs.writeFileSync(path.join(root, 'src', 'ARCHITECTURE.md'), '## 方向\n\n上块 → 下块\n');   // 写坏的（不是「A > B」）
  git(t, os.tmpdir(), 'init', '-q', root);
  git(t, root, 'add', '-A');
  const out = codemap([root, '--who', 'src/down.js']);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(!out.stdout.includes('⚠'), out.stdout);
  assert.ok(!/块：/.test(out.stdout), out.stdout);
});

test('codemap：--who 末尾按字面量猜拼路径读它的，已是引用边的那行不重复', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const root = path.join(tmpdir(t), 'repo');
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  put('desktop/main/index.js', 'module.exports = 1;\n');
  put('other/main/index.js', 'module.exports = 2;\n');
  put('desktop/renderer/test/driver.cjs',
    "const path = require('path');\nconst INDEX = path.join(__dirname, '..', '..', 'main', 'index.js');\n");
  put('test/vm.test.js',
    "const src = fs.readFileSync(path.join(ROOT, 'desktop', 'main', 'index.js'), 'utf8');\nconst real = require('../desktop/main/index');\n");
  put('test/elsewhere.test.js',
    "const other = fs.readFileSync(path.join(ROOT, 'other', 'boot', 'index.js'), 'utf8');\nconst mention = 'index.js';\n");
  git(t, os.tmpdir(), 'init', '-q', root);
  git(t, root, 'add', '-A');
  const out = codemap([root, '--who', 'desktop/main/index.js']);
  assert.equal(out.status, 0, out.stderr);
  const at = out.stdout.indexOf('按字面量猜的');
  assert.ok(at > 0, out.stdout);
  const guessed = out.stdout.slice(at);
  assert.match(guessed, /^按字面量猜的（拼路径读它的，不是引用边；自己核）：2 处$/m);
  assert.match(guessed, /^ {2}desktop\/renderer\/test\/driver\.cjs:2 {2}const INDEX/m);
  assert.match(guessed, /^ {2}test\/vm\.test\.js:1 {2}const src/m);
  assert.match(out.stdout.slice(0, at), /test\/vm\.test\.js:2 {2}require/);
  assert.ok(!guessed.includes('vm.test.js:2'), guessed);
  assert.ok(!out.stdout.includes('elsewhere.test.js'), out.stdout);
});
