import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NOTICES_FILE, packageRootOf, renderNotices, thirdPartyNotices } from '../third-party-notices.mjs';

function fakeModules(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'third-party-notices-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const add = (relative, manifest, files = {}) => {
    const directory = path.join(root, relative);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      writeFileSync(path.join(directory, name), text);
    }
  };
  const id = relative => path.join(root, relative).split(path.sep).join('/');
  return { root, add, id };
}

const headings = text => text.split('\n').filter(line => /^\S+ \d+\.\d+\.\d+$/.test(line));

test('scoped packages, nested versions, virtual and query ids each land in one section per package directory', t => {
  const { add, id } = fakeModules(t);
  add('node_modules/@scope/pkg', { name: '@scope/pkg', version: '1.0.0', license: 'MIT' }, { LICENSE: 'scoped license text' });
  add('node_modules/a', { name: 'a', version: '1.0.0', license: 'ISC' }, { 'LICENSE.md': 'a one' });
  add('node_modules/b', { name: 'b', version: '1.0.0', license: 'MIT' }, { 'license': 'b text' });
  add('node_modules/b/node_modules/a', { name: 'a', version: '2.0.0', license: 'ISC' }, { 'LICENCE': 'a two' });
  add('node_modules/c', { name: 'c', version: '1.0.0', license: 'BSD-3-Clause' }, { 'COPYING.txt': 'c text', 'NOTICE': 'c notice', 'README.md': 'not a license' });
  add('node_modules/e', { name: 'e', version: '3.0.0', license: 'MIT' }, { 'esm/package.json': '{"type":"module"}', LICENSE: 'e text' });
  const text = renderNotices([
    id('node_modules/@scope/pkg/dist/index.js'), id('node_modules/@scope/pkg/dist/other.js'),
    id('node_modules/a/index.js'), id('node_modules/b/index.js'), id('node_modules/b/node_modules/a/index.js'),
    `\0${id('node_modules/c/index.js')}?commonjs-proxy`, `${id('node_modules/c/style.css')}?url`,
    id('node_modules/e/esm/index.js'), id('src/main.jsx'), '\0vite/preload-helper.js',
  ], 'VENDORED HEAD\n');
  assert.deepEqual(headings(text), ['@scope/pkg 1.0.0', 'a 1.0.0', 'a 2.0.0', 'b 1.0.0', 'c 1.0.0', 'e 3.0.0']);
  assert.ok(text.startsWith('VENDORED HEAD\n'));
  for (const body of ['scoped license text', 'a one', 'a two', 'b text', 'c text', 'c notice', 'e text']) assert.ok(text.includes(body), body);
  assert.ok(!text.includes('not a license'));
  assert.match(text, /\[COPYING\.txt\]\nc text/);
  assert.match(text, /npm 包（6 个）/);
});

test('Windows-style ids resolve to the same package root', t => {
  assert.equal(packageRootOf('C:\\work\\node_modules\\@s\\n\\lib\\x.js'), 'C:/work/node_modules/@s/n');
  assert.equal(packageRootOf('C:\\work\\node_modules\\b\\node_modules\\a\\i.js?v=1'), 'C:/work/node_modules/b/node_modules/a');
  assert.equal(packageRootOf('C:\\work\\src\\main.jsx'), null);
  const { add, id } = fakeModules(t);
  add('node_modules/d', { name: 'd', version: '1.2.3', license: 'MIT' }, { LICENSE: 'd text' });
  const windowsStyle = id('node_modules/d/lib/index.js').replaceAll('/', '\\');
  assert.deepEqual(headings(renderNotices([windowsStyle, id('node_modules/d/index.js')], '')), ['d 1.2.3']);
});

test('license field shapes, missing license files and source addresses are written as found', t => {
  const { add, id } = fakeModules(t);
  add('node_modules/old', { name: 'old', version: '1.0.0', license: { type: 'MIT' }, repository: 'git+https://github.com/x/old.git' });
  add('node_modules/older', { name: 'older', version: '1.0.0', licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }], repository: { url: 'git@github.com:x/older.git' } });
  add('node_modules/short', { name: 'short', version: '1.0.0', license: 'MIT', repository: 'x/short' });
  add('node_modules/home', { name: 'home', version: '1.0.0', homepage: 'https://example.org/home' });
  const text = renderNotices(['old', 'older', 'short', 'home'].map(name => id(`node_modules/${name}/index.js`)), '');
  const block = name => text.slice(text.indexOf(`\n${name} 1.0.0\n`)).split('\n').slice(2, 6).join('\n');
  assert.match(block('old'), /^许可：MIT\n源码：https:\/\/github\.com\/x\/old\n-+\n包里没有许可文件$/);
  assert.match(block('older'), /^许可：MIT OR Apache-2\.0\n源码：https:\/\/github\.com\/x\/older\n/);
  assert.match(block('short'), /^许可：MIT\n源码：https:\/\/github\.com\/x\/short\n/);
  assert.match(block('home'), /^许可：未写明\n源码：https:\/\/example\.org\/home\n/);
});

test('the build plugin emits one notices file from every chunk, starting with the hand-written third-party section', t => {
  const { add, id } = fakeModules(t);
  add('node_modules/x', { name: 'x', version: '1.0.0', license: 'MIT' }, { LICENSE: 'x text' });
  add('node_modules/y', { name: 'y', version: '1.0.0', license: 'MIT' }, { LICENSE: 'y text' });
  const emitted = [];
  const bundle = {
    'a.js': { type: 'chunk', moduleIds: [id('node_modules/x/index.js')] },
    'b.js': { type: 'chunk', moduleIds: [id('node_modules/y/index.js'), id('node_modules/x/more.js')] },
    'a.css': { type: 'asset', source: 'body{}' },
  };
  thirdPartyNotices().generateBundle.call({ emitFile: file => emitted.push(file) }, {}, bundle);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, 'asset');
  assert.equal(emitted[0].fileName, NOTICES_FILE);
  assert.deepEqual(headings(emitted[0].source), ['x 1.0.0', 'y 1.0.0']);
  const head = emitted[0].source.slice(0, emitted[0].source.indexOf('npm 包（'));
  for (const piece of ['https://github.com/getpaseo/paseo', 'Copyright (c) 2025-present Mohamed Boudra', 'Apache License',
    'https://github.com/microsoft/vscode', 'Copyright (c) 2015 - present Microsoft Corporation', 'MIT License',
    'Copyright (c) 2009 Kazuhiko Arase',
    'Copyright 2015 The Cormorant Project Authors', 'Copyright 2010 The Allura Project Authors', 'SIL OPEN FONT LICENSE Version 1.1']) {
    assert.ok(head.includes(piece), piece);
  }
});

test('copyright comments that exist only in the bundled source files are kept in that package section, once each', t => {
  const { add, id } = fakeModules(t);
  const kiel2017 = '/*******************************************************************************\n * Copyright (c) 2017 Kiel University and others.\n *\n * SPDX-License-Identifier: EPL-2.0\n *******************************************************************************/';
  const kiel2021 = '/*\n * Copyright (c) 2021 Kiel University and others.\n */';
  const lineNotice = '// (c) 2019 Line Author\n// Released under the MIT license.';
  const bundled = [
    '/* a plain note about the build */', kiel2017, 'var label = "Copyright"; var url = "https://example.org/a";',
    'function f() { return 1; }', kiel2021, lineNotice, 'const g = 2;', '/** © 2020 Symbol Holder */',
  ].join('\n');
  add('node_modules/kiel', { name: 'kiel', version: '0.9.3', license: 'EPL-2.0' }, {
    'LICENSE.md': 'Eclipse Public License - v 2.0', 'lib/bundled.js': bundled, 'lib/other.js': `${kiel2017}\nvar x = 1;\r\n`,
    'lib/logo.png': 'Copyright (c) 2001 Not A Comment',
  });
  add('node_modules/bare', { name: 'bare', version: '1.0.0', license: 'MIT' }, { 'index.js': '/*! Copyright 2018 Bare Holder */\nexport default 1;' });
  const text = renderNotices([
    id('node_modules/kiel/lib/bundled.js'), `\0${id('node_modules/kiel/lib/other.js')}?commonjs-proxy`,
    `${id('node_modules/kiel/lib/logo.png')}?url`, id('node_modules/kiel/lib/virtual-missing.js'), id('node_modules/bare/index.js'),
  ], '');
  assert.deepEqual(headings(text), ['bare 1.0.0', 'kiel 0.9.3']);
  const kiel = text.slice(text.indexOf('\nkiel 0.9.3\n'));
  for (const notice of [kiel2017, kiel2021, lineNotice, '/** © 2020 Symbol Holder */']) assert.ok(kiel.includes(notice), notice);
  assert.equal(kiel.split('Copyright (c) 2017 Kiel University').length - 1, 1);
  for (const absent of ['a plain note', 'var label', 'function f', 'const g', 'Not A Comment']) assert.ok(!kiel.includes(absent), absent);
  assert.match(kiel, /\[LICENSE\.md\]\nEclipse Public License - v 2\.0/);
  assert.match(kiel, /\[源码里的版权声明 lib\/bundled\.js\]\n\/\*{10}/);
  assert.match(text, /包里没有许可文件\n\n\[源码里的版权声明 index\.js\]\n\/\*! Copyright 2018 Bare Holder \*\/\n/);
});
