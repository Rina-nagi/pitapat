const test = require('node:test');
const assert = require('node:assert/strict');

const { skip: PYTHON_SKIP } = require('./system-python');
const { git, tool, write, fixture, change } = require('./tool-affected-tests-helpers');

const UI_PACKAGE = JSON.stringify({ name: 'ui', scripts: { test: 'node --test test/' } });

// 交给 esbuild 的字符串按 resolveDir 解析，不按测试自己的目录：ui/test 下的串里写 './A.jsx'，指的是 ui/src/A.jsx
function scene(t, files) {
  const root = fixture(t);
  write(root, 'ui/package.json', UI_PACKAGE);
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  git(t, root, 'add', '-A');
  git(t, root, 'commit', '-qm', 'scene');
  return root;
}

function picked(t, root, rel, text) {
  change(t, root, rel, text);
  const r = tool([root, '--base', 'HEAD~1', '--list']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r.stdout.trim().split('\n').filter(Boolean);
}

function skipped(t) {
  return process.platform === 'win32' && PYTHON_SKIP;
}

test('resolveDir 写成 fileURLToPath(new URL(…, import.meta.url)) ⇒ 串里的 ./A.jsx 按它解析，改 ui/src/A.jsx 挑上', (t) => {
  if (skipped(t)) return t.skip(PYTHON_SKIP);
  const root = scene(t, {
    'ui/src/A.jsx': 'export default 1;\n',
    'ui/test/a.test.mjs': "import { build } from 'esbuild';\nimport { fileURLToPath } from 'node:url';\n"
      + "await build({ stdin: { contents: \"import React from 'react';import A from './A.jsx';render(A);\", loader: 'jsx', "
      + "resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }, bundle: true });\n",
  });
  assert.ok(picked(t, root, 'ui/src/A.jsx', 'export default 2;\n').includes('ui/test/a.test.mjs'));
});

test('resolveDir 是本文件 const 的名字、contents 是另一个 const ⇒ 照样挑上', (t) => {
  if (skipped(t)) return t.skip(PYTHON_SKIP);
  const root = scene(t, {
    'ui/src/B.jsx': 'export default 1;\n',
    'ui/test/b.test.mjs': "import { buildSync } from 'esbuild';\nimport { fileURLToPath } from 'node:url';\n"
      + "const renderer = fileURLToPath(new URL('..', import.meta.url));\n"
      + "const ENTRY = `import B from './src/B.jsx';\nrender(B);`;\n"
      + "buildSync({ stdin: { contents: ENTRY, loader: 'jsx', resolveDir: renderer }, bundle: true });\n",
  });
  assert.ok(picked(t, root, 'ui/src/B.jsx', 'export default 2;\n').includes('ui/test/b.test.mjs'));
});

test('resolveDir 写成 path.join(<名字>, \'src\') ⇒ 照样挑上', (t) => {
  if (skipped(t)) return t.skip(PYTHON_SKIP);
  // 'src' 在真仓里出现远超三处，「写着 'src'」那条线不认；假仓里也放够，⛔ 让那条线替它挑上
  const root = scene(t, {
    'a/src/x.js': '', 'b/src/x.js': '', 'c/src/x.js': '',
    'ui/src/C.js': 'export default 1;\n',
    'ui/test/c.test.mjs': "import path from 'node:path';\nimport { buildSync } from 'esbuild';\nimport { fileURLToPath } from 'node:url';\n"
      + "const renderer = fileURLToPath(new URL('..', import.meta.url));\n"
      + "buildSync({ stdin: { contents: \"import React from 'react';import C from './C.js';\", resolveDir: path.join(renderer, 'src') }, bundle: true });\n",
  });
  assert.ok(picked(t, root, 'ui/src/C.js', 'export default 2;\n').includes('ui/test/c.test.mjs'));
});

for (const [label, field] of [['简写 { resolveDir }', 'resolveDir'], ["带单引号的键 'resolveDir': resolveDir", "'resolveDir': resolveDir"], ['带双引号的键 "resolveDir": resolveDir', '"resolveDir": resolveDir']]) {
  test(`resolveDir 写成${label} ⇒ 照样按它解析、挑上`, (t) => {
    if (skipped(t)) return t.skip(PYTHON_SKIP);
    const root = scene(t, {
      'ui/src/A.jsx': 'export default 1;\n',
      'ui/test/a.test.mjs': "import { buildSync } from 'esbuild';\nimport { fileURLToPath } from 'node:url';\n"
        + "const resolveDir = fileURLToPath(new URL('../src', import.meta.url));\n"
        + "const ENTRY = \"import React from 'react';import A from './A.jsx';render(A);\";\n"
        + `buildSync({ stdin: { contents: ENTRY, ${field} }, bundle: true });\n`,
    });
    change(t, root, 'ui/src/A.jsx', 'export default 2;\n');
    const w = tool([root, '--base', 'HEAD~1', '--why', 'ui/test/a.test.mjs']);
    assert.equal(w.status, 0, w.stderr + w.stdout);
    assert.match(w.stdout, /引用 \.\/A\.jsx（按 resolveDir）/);
  });
}

test('CSS 的 @import 按 resolveDir 解析 ⇒ 改 ui/mobile/m.css 挑上', (t) => {
  if (skipped(t)) return t.skip(PYTHON_SKIP);
  const root = scene(t, {
    'ui/mobile/m.css': '.a { color: red; }\n',
    'ui/test/m.test.mjs': "import { buildSync } from 'esbuild';\nimport { fileURLToPath } from 'node:url';\n"
      + "buildSync({ stdin: { contents: \"@import './m.css';\", loader: 'css', "
      + "resolveDir: fileURLToPath(new URL('../mobile', import.meta.url)) }, bundle: true });\n",
  });
  assert.ok(picked(t, root, 'ui/mobile/m.css', '.a { color: blue; }\n').includes('ui/test/m.test.mjs'));
});

test('resolveDir 是帮手函数的参数、算不出来 ⇒ 按尾段在同一个包里认，别的包里同名的不挑', (t) => {
  if (skipped(t)) return t.skip(PYTHON_SKIP);
  const files = {
    'ui/src/D.jsx': 'export default 1;\n',
    'other/package.json': JSON.stringify({ name: 'other' }),
    'other/src/D.jsx': 'export default 1;\n',
    'ui/test/harness.mjs': "import { buildSync } from 'esbuild';\n"
      + "export function bundle(dir) {\n  return buildSync({ stdin: { contents: \"import D from './D.jsx';\", resolveDir: dir }, bundle: true });\n}\n",
    'ui/test/d.test.mjs': "import { bundle } from './harness.mjs';\nbundle(process.argv[2]);\n",
  };
  const root = scene(t, files);
  assert.ok(picked(t, root, 'ui/src/D.jsx', 'export default 2;\n').includes('ui/test/d.test.mjs'));
  const other = scene(t, files);
  assert.ok(!picked(t, other, 'other/src/D.jsx', 'export default 2;\n').includes('ui/test/d.test.mjs'));
});

test('不带 resolveDir 的文件：串里写 ./E.jsx 照旧按自己的目录认，不连到 ui/src/E.jsx', (t) => {
  if (skipped(t)) return t.skip(PYTHON_SKIP);
  const root = scene(t, {
    'ui/src/E.jsx': 'export default 1;\n',
    'ui/test/e.test.mjs': "const source = \"import E from './E.jsx';\";\nconsole.log(source.length);\n",
  });
  assert.ok(!picked(t, root, 'ui/src/E.jsx', 'export default 2;\n').includes('ui/test/e.test.mjs'));
});

test('--why 说清这条线是按 resolveDir 认的', (t) => {
  if (skipped(t)) return t.skip(PYTHON_SKIP);
  const root = scene(t, {
    'ui/src/A.jsx': 'export default 1;\n',
    'ui/test/a.test.mjs': "import { build } from 'esbuild';\nimport { fileURLToPath } from 'node:url';\n"
      + "await build({ stdin: { contents: \"import A from './A.jsx';\", loader: 'jsx', "
      + "resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }, bundle: true });\n",
  });
  change(t, root, 'ui/src/A.jsx', 'export default 2;\n');
  const w = tool([root, '--base', 'HEAD~1', '--why', 'ui/test/a.test.mjs']);
  assert.equal(w.status, 0, w.stderr + w.stdout);
  assert.match(w.stdout, /引用 \.\/A\.jsx（按 resolveDir）/);
});
