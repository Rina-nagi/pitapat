'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const { assertLedgerShrinks, countEntries } = require('./ledger-fork-point');

const ROOT = path.resolve(__dirname, '..');
const desktop = createRequire(path.join(ROOT, 'desktop/package.json'));
const { parseAst } = desktop('rollup/parseAst');
const DIR = 'desktop/renderer/test';
const RENDERER = 'desktop/renderer';
const LEDGER = 'test/fixtures/renderer-fake-hooks-legacy.tsv';
const HOOKS = new Set(Object.keys(desktop('react')).filter(name => /^use[A-Z]/.test(name)));
const SHARED = new Map([
  [`${DIR}/device-harness.mjs`, 'deviceHarness'],
  [`${DIR}/board-test-harness.mjs`, 'mounted'],
  [`${DIR}/login-import-fixture.mjs`, 'mountLoginImport'],
  [`${DIR}/control-fixture.mjs`, 'controlReact'],
  [`${DIR}/overlay-fixture.mjs`, 'overlayFixture'],
]);
const STEMS = new Map([...SHARED].map(([file, kind]) => [path.posix.basename(file, '.mjs'), kind]));
const HANDWRITTEN = '手写钩子';
const KINDS = new Set([HANDWRITTEN, ...SHARED.values()]);
const KEYED = new Set(['Property', 'MethodDefinition', 'PropertyDefinition']);
const MODULES = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression']);

function files() {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', DIR],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
  return listed.split('\0').filter(file => /\.(?:[cm]?js|jsx)$/.test(file) && fs.existsSync(path.join(ROOT, file)));
}
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

function* nodes(node, parent) {
  if (!node?.type) return;
  yield [node, parent];
  for (const child of Object.values(node)) for (const item of [child].flat()) yield* nodes(item, node);
}

const text = node => node?.type === 'Literal' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked
  : undefined;
const nameOf = node => node?.type === 'Identifier' ? node.name : text(node);
const keyOf = node => {
  const key = node.key ?? node.property;
  return node.computed || key?.type !== 'Identifier' ? text(key) : key.name;
};
const slotOf = node => node?.type === 'Identifier' ? node.name : node?.type === 'MemberExpression' ? keyOf(node) : undefined;
const isHook = name => typeof name === 'string' && HOOKS.has(name);
const forwards = (name, value) => {
  if (value && 'read' in value) return value.read === name;
  const plain = value?.type === 'ChainExpression' ? value.expression : value;
  return ['Identifier', 'MemberExpression'].includes(plain?.type) && slotOf(plain) === name;
};
const namedBy = (parent, node) => KEYED.has(parent?.type) && parent.key === node
  || parent?.type === 'MemberExpression' && parent.property === node
  || ['ImportSpecifier', 'ExportSpecifier', 'JSXAttribute'].includes(parent?.type);

function* written(target, values) {
  if (target?.type === 'Identifier' || target?.type === 'MemberExpression') {
    const name = slotOf(target);
    if (isHook(name) && values.some(value => !forwards(name, value))) yield target;
  } else if (target?.type === 'ObjectPattern') {
    for (const prop of target.properties) {
      yield* prop.type === 'RestElement' ? written(prop.argument, [null]) : written(prop.value, values.map(() => ({ read: keyOf(prop) })));
    }
  } else if (target?.type === 'ArrayPattern') {
    for (const [i, element] of target.elements.entries()) {
      if (!element) continue;
      const rest = element.type === 'RestElement';
      yield* written(rest ? element.argument : element,
        values.map(value => !rest && value?.type === 'ArrayExpression' ? value.elements[i] ?? null : null));
    }
  } else if (target?.type === 'AssignmentPattern') {
    yield* written(target.left, [...values, target.right]);
  } else if (target?.type === 'RestElement') {
    yield* written(target.argument, values.map(() => null));
  }
}

const slotFor = (parent, node) => KEYED.has(parent?.type) && parent.value === node ? keyOf(parent)
  : parent?.type === 'VariableDeclarator' && parent.init === node ? slotOf(parent.id)
  : parent?.type === 'AssignmentExpression' && parent.right === node ? slotOf(parent.left)
  : parent?.type === 'AssignmentPattern' && parent.right === node ? slotOf(parent.left)
  : undefined;

function* handwritten(node, parent) {
  if (KEYED.has(node.type)) {
    if (parent?.type !== 'ObjectPattern' && isHook(keyOf(node)) && !forwards(keyOf(node), node.value)) yield node;
  } else if (node.type === 'VariableDeclarator') {
    if (node.init) yield* written(node.id, [node.init]);
  } else if (node.type === 'AssignmentExpression') {
    yield* written(node.left, [node.right]);
  } else if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
    const left = node.left.type === 'VariableDeclaration' ? node.left.declarations.map(declarator => declarator.id) : [node.left];
    for (const target of left) yield* written(target, [null]);
  } else if (/Function|^Class(?:Declaration|Expression)$/.test(node.type)) {
    if (isHook(node.id?.name) && slotFor(parent, node) !== node.id.name) yield node;
    for (const param of node.params ?? []) yield* written(param, []);
  } else if (node.type === 'ImportSpecifier') {
    if (isHook(node.local.name) && nameOf(node.imported) !== node.local.name) yield node;
  } else if (node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
    if (isHook(node.local.name)) yield node;
  } else if (node.type === 'ExportSpecifier') {
    if (isHook(nameOf(node.exported)) && nameOf(node.local) !== nameOf(node.exported)) yield node;
  } else if ((node.type === 'Literal' || node.type === 'TemplateLiteral') && isHook(text(node)) && !namedBy(parent, node)) {
    yield node;
  }
}

const resolve = (file, spec) => {
  const bare = spec.replace(/[?#][^]*$/, '');
  const at = /^\.\.?\//.test(bare) ? path.posix.join(path.posix.dirname(file), bare)
    : bare.startsWith('/') ? path.posix.join(RENDERER, bare)
    : undefined;
  return at && (SHARED.get(at) ?? (path.posix.extname(at) ? undefined : SHARED.get(`${at}.mjs`)));
};

function* shared(node, file) {
  const kind = resolve(file, String(text(node.source) ?? ''));
  if (!kind) return;
  if (!node.specifiers?.length) yield [node, kind];
  for (const spec of node.specifiers ?? []) {
    const taken = spec.type === 'ImportSpecifier' ? spec.imported : spec.type === 'ExportSpecifier' ? spec.local : null;
    if (!taken || nameOf(taken) === kind) yield [spec, kind];
  }
}

function* computed(node, file) {
  const kinds = new Set();
  for (const [inner] of nodes(node.source)) {
    const pieces = inner.type === 'Literal' ? [[inner.value, true]]
      : inner.type === 'TemplateLiteral' ? inner.quasis.map((quasi, i) => [quasi.value.cooked, i === 0])
      : [];
    for (const [piece, whole] of pieces) {
      if (typeof piece !== 'string') continue;
      const bare = piece.replace(/[?#][^]*$/, '');
      const kind = STEMS.get(path.posix.basename(bare).replace(/\.m?js$/, ''));
      if (!kind) continue;
      const relative = whole && /^\.{0,2}\//.test(bare) && !bare.startsWith('//');
      if (!relative || resolve(file, bare) === kind) kinds.add(kind);
    }
  }
  for (const kind of kinds) yield [node, kind];
}

function scan(file, source) {
  const found = [];
  for (const [node, parent] of nodes(parseAst(source, { jsx: true, allowReturnOutsideFunction: true }))) {
    for (const at of handwritten(node, parent)) found.push([at, HANDWRITTEN]);
    if (MODULES.has(node.type) && node.source) found.push(...shared(node, file));
    if (node.type === 'ImportExpression' && text(node.source) === undefined) found.push(...computed(node, file));
  }
  return found.map(([at, kind]) => ({ file, kind, line: source.slice(0, at.start).split('\n').length }));
}

function readLedger(source) {
  const rows = new Map();
  const issues = [];
  source.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    const cells = line.split('\t');
    const where = `${LEDGER}:${i + 1}`;
    const key = cells.slice(0, 2).join('\t');
    if (cells.length !== 3) issues.push(`${where} 名单写坏了：要三列（文件、种类、处数），这行 ${cells.length} 列`);
    else if (!KINDS.has(cells[1])) issues.push(`${where} 名单写坏了：种类「${cells[1]}」不认得，只有 ${[...KINDS].join('、')}`);
    else if (!/^[1-9]\d*$/.test(cells[2])) issues.push(`${where} 名单写坏了：处数「${cells[2]}」不是正整数`);
    else if (rows.has(key)) issues.push(`${where} 名单写坏了：这一格第 ${rows.get(key).line} 行已经写过`);
    else rows.set(key, { line: i + 1, count: Number(cells[2]) });
  });
  return { rows, issues };
}

function countLedger(source) {
  const { rows, issues } = readLedger(source);
  if (issues.length) throw Error(issues.join('\n'));
  return countEntries(new Map([...rows].map(([key, row]) => [key, row.count])));
}

const HINT = '新写的界面测试挂真 React（dom-harness 的 mount / load、crew-harness、app-harness），不再手写钩子、不再从共用假钩子拿';

function check({ list = files(), load = read, ledger = read(LEDGER) } = {}) {
  const { rows, issues } = readLedger(ledger);
  const known = new Set(list);
  for (const [key, row] of rows) {
    const [file] = key.split('\t');
    if (!known.has(file)) issues.push(`${LEDGER}:${row.line} 名单写坏了：${file} 不在 ${DIR} 里（git 认得的 js / mjs / cjs / jsx）`);
  }
  if (issues.length) return issues;
  const seen = new Map();
  for (const file of list) for (const hit of scan(file, load(file))) {
    const key = `${file}\t${hit.kind}`;
    seen.set(key, [...seen.get(key) ?? [], `${file}:${hit.line}`]);
  }
  const out = [];
  for (const [key, at] of seen) {
    const [file, kind] = key.split('\t');
    const row = rows.get(key);
    if (!row) out.push(`${at.join('、')} ${kind}：${HINT}`);
    else if (at.length > row.count) out.push(`${file} ${kind} 名单 ${row.count} 处、现在 ${at.length} 处（${at.join('、')}）：${HINT}`);
    else if (at.length < row.count) out.push(`${LEDGER}:${row.line} ${file} ${kind} 只剩 ${at.length} 处：这一格改成 ${at.length}`);
  }
  for (const [key, row] of rows) {
    if (!seen.has(key)) out.push(`${LEDGER}:${row.line} ${key.replace('\t', ' ')} 已经扫不出了：删掉这一行`);
  }
  return out;
}

const CASE = `${DIR}/case.test.mjs`;
const one = (source, ledger = '') => check({ list: [CASE], load: () => source, ledger });

test('renderer tests take no fake React hooks beyond the legacy ledger, row by row and count by count', () => {
  const issues = check();
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('假钩子旧账只许减：行数和总次数不超过合并基点', t => {
  assertLedgerShrinks(t, ROOT, LEDGER, countLedger);
});

test('every way of writing a fake hook or taking one from a shared fake is reported at its line', () => {
  const missed = [];
  for (const [source, kind] of [
    ['const hooks = {\n  useState(value) { return [value, () => {}]; } };', HANDWRITTEN],
    ['const hooks = {\n  useEffect: effect => effect() };', HANDWRITTEN],
    ["const hooks = {\n  ['useRef']: value => ({ current: value }) };", HANDWRITTEN],
    ["const hooks = {\n  'useMemo': make => make() };", HANDWRITTEN],
    ['const hooks = {\n  [`useId`]: () => "id" };', HANDWRITTEN],
    ['const ok = 1;\nfunction useState(value) { return [value]; }', HANDWRITTEN],
    ['const ok = 1;\nconst useCallback = fn => fn;', HANDWRITTEN],
    ['const ok = 1;\nhooks.useLayoutEffect = () => {};', HANDWRITTEN],
    ["import React from 'react';\nReact['useState'] = fake;", HANDWRITTEN],
    ['const ok = 1;\nclass FakeReact { useReducer() {} }', HANDWRITTEN],
    ["const ok = 1;\nt.mock.method(React, 'useEffect', () => {});", HANDWRITTEN],
    ['const ok = 1;\nconst name = `useSyncExternalStore`;', HANDWRITTEN],
    ["const ok = 1;\nconst react = new Proxy(React, { get: (target, key) => key === 'useState' ? fake : target[key] });", HANDWRITTEN],
    ['const ok = 1;\nconst fake = function useState(value) { return [value, () => {}]; };', HANDWRITTEN],
    ['const ok = 1;\nconst hooks = { useState: function useState() {} };', HANDWRITTEN],
    ['const Fake = 1;\nconst Other = class useReducer {};', HANDWRITTEN],
    ['const box = {};\n[box.useRef] = [value => ({ current: value })];', HANDWRITTEN],
    ['const ok = 1;\nconst [useMemo] = [make => make()];', HANDWRITTEN],
    ['const ok = 1;\n({ fakeState: hooks.useState } = fakes);', HANDWRITTEN],
    ['const ok = 1;\nconst { fakeEffect: useEffect } = fakes;', HANDWRITTEN],
    ['const ok = 1;\nconst { useState = () => [] } = props;', HANDWRITTEN],
    ['const ok = 1;\nfunction render(useState = value => [value]) {}', HANDWRITTEN],
    ['const ok = 1;\nfor (const useRef of fakes) {}', HANDWRITTEN],
    ['let useState;\nuseState = value => [value];', HANDWRITTEN],
    ['const ok = 1;\nhooks.useState ??= value => [value];', HANDWRITTEN],
    ['const ok = 1;\nconst hooks = { ...React, useState: fake };', HANDWRITTEN],
    ['const ok = 1;\nconst hooks = { get useEffect() { return fake; } };', HANDWRITTEN],
    ["const ok = 1;\nswitch (key) { case 'useLayoutEffect': return fake; }", HANDWRITTEN],
    ["const ok = 1;\nimport { fakeState as useState } from './fakes.mjs';", HANDWRITTEN],
    ["const ok = 1;\nimport useState from './fakes.mjs';", HANDWRITTEN],
    ["import React from 'react';\nexport { useEffect as useLayoutEffect } from 'react';", HANDWRITTEN],
    ['const fake = () => [];\nexport { fake as useState };', HANDWRITTEN],
    ["const ok = 1;\nimport { deviceHarness } from './device-harness.mjs';", 'deviceHarness'],
    ["const ok = 1;\nimport { flush, mounted as mountBoard } from './board-test-harness.mjs';", 'mounted'],
    ["const ok = 1;\nimport * as login from './login-import-fixture.mjs';", 'mountLoginImport'],
    ["const ok = 1;\nconst { overlayFixture } = await import('./overlay-fixture.mjs');", 'overlayFixture'],
    ["const ok = 1;\nexport { controlReact } from './control-fixture.mjs';", 'controlReact'],
    ["const ok = 1;\nexport * from './device-harness.mjs';", 'deviceHarness'],
    ["const ok = 1;\nimport { deviceHarness } from './device-harness';", 'deviceHarness'],
    ["const ok = 1;\nimport { mounted } from './board-test-harness.mjs?fresh';", 'mounted'],
    ["const ok = 1;\nimport { controlReact } from '../test/sub/../control-fixture.mjs';", 'controlReact'],
    ["const ok = 1;\nimport { overlayFixture } from '/test/overlay-fixture.mjs';", 'overlayFixture'],
    ["const ok = 1;\nimport './overlay-fixture.mjs';", 'overlayFixture'],
    ['const ok = 1;\nconst { deviceHarness } = await import(`./device-harness.mjs?t=${Date.now()}`);', 'deviceHarness'],
    ["const ok = 1;\nconst login = await import(new URL('./login-import-fixture.mjs', import.meta.url).href);", 'mountLoginImport'],
    ["const ok = 1;\nconst board = await import(pathToFileURL(path.join(here, 'board-test-harness.mjs')).href);", 'mounted'],
    ['const ok = 1;\nconst device = await import(`${here}/device-harness`);', 'deviceHarness'],
  ]) {
    const issues = one(source);
    if (issues.length !== 1 || !issues[0].startsWith(`${CASE}:2 ${kind}：${HINT}`)) missed.push(`${source} ⇒ ${issues.join(' | ') || '没报'}`);
  }
  assert.deepEqual(missed, []);
});

test('real React handed through, longer names, comments, JSX text and the harmless exports of shared fakes pass', () => {
  assert.deepEqual([
    "import React, { useState, useEffect as effect } from 'react';",
    "import React from 'react';\nconst { useState, useRef: ref } = React;",
    "import React from 'react';\nconst hooks = { ...React, useState: React.useState, useEffect };",
    "import React from 'react';\nconst hooks = {}; hooks.useMemo = React.useMemo;",
    "import React from 'react';\nconst [value] = React.useState(0);",
    "const use = button(root, '用这份'); use.click();",
    "test('useState is called twice', () => {}); // useState(value) { return [] }",
    'const view = <p title="useState">useState</p>;',
    'const hooks = { useStateLike() {}, useEffects: [] };',
    "import { flush, nodes, load } from './board-test-harness.mjs';\nimport { flush as settle } from './device-harness.mjs';",
    "import { overlayDocument } from './overlay-dom-fixture.mjs';",
    "import React from 'react';\nlet useState;\nuseState = React.useState;",
    "import React from 'react';\nconst { useState: useState } = React; ({ useEffect: hooks.useEffect } = React);",
    "import React from 'react';\n[hooks.useRef] = [React.useRef]; const hooks = { useState: React?.useState };",
    'function View({ useState }) {}\nfunction other(useEffect, [useRef]) {}',
    "export { useState } from 'react';\nimport { useEffect as useEffect } from 'react';",
    "import { controlReact } from './sub/control-fixture.mjs';\nconst host = document.getElementById('overlay-fixture');",
    "const name = 'device-harness.test.mjs';\nimport('./board-test-harness.test.mjs');",
  ].filter(source => one(source).length), []);
});

test('a shared fake is the file itself, not any file with the same name somewhere else', () => {
  const sub = `${DIR}/sub/ordinary.test.mjs`;
  for (const source of [
    "import { controlReact } from './control-fixture.mjs';",
    "import { deviceHarness } from './device-harness';",
    "const { mounted } = await import(new URL('./board-test-harness.mjs', import.meta.url).href);",
  ]) assert.deepEqual(check({ list: [sub], load: () => source, ledger: '' }), [], source);
  assert.deepEqual(check({ list: [sub], load: () => "import { controlReact } from '../control-fixture.mjs';", ledger: '' }),
    [`${sub}:1 controlReact：${HINT}`]);
});

test('only an import takes a shared fake: reading its source, require() and a path in a string are not counted', () => {
  const sub = `${DIR}/sub/read-source.test.mjs`;
  for (const [file, source] of [
    [sub, "import { readFileSync } from 'node:fs';\nconst source = readFileSync(new URL('../control-fixture.mjs', import.meta.url), 'utf8');"],
    [`${DIR}/sub/require-outside-contract.cjs`, "const { controlReact } = require('../control-fixture.mjs');"],
    [CASE, "const fixture = './device-harness.mjs';\nconst text = fs.readFileSync(path.join(here, 'board-test-harness.mjs'), 'utf8');"],
    [CASE, "const url = new URL('./overlay-fixture.mjs', import.meta.url);\nconst where = `${here}/login-import-fixture.mjs`;"],
  ]) assert.deepEqual(check({ list: [file], load: () => source, ledger: '' }), [], source);
  assert.deepEqual(check({ list: [sub], load: () => "const ok = 1;\nconst fake = await import(new URL('../control-fixture.mjs', import.meta.url));", ledger: '' }),
    [`${sub}:2 controlReact：${HINT}`]);
});

test('a listed file may keep what it has but not one more, and a lookalike added to it is not counted', () => {
  const base = "const hooks = {\n  useState(value) { return [value]; } };\n";
  const ledger = `${CASE}\t${HANDWRITTEN}\t1\n`;
  assert.deepEqual(one(base, ledger), []);
  const more = one(`${base}hooks.useRef = value => ({ current: value });\n`, ledger);
  assert.equal(more.length, 1);
  assert.match(more[0], /手写钩子 名单 1 处、现在 2 处（desktop\/renderer\/test\/case\.test\.mjs:2、desktop\/renderer\/test\/case\.test\.mjs:3）/);
  assert.deepEqual(one(`${base}const extra = { useStateLike() {}, useRef: React.useRef }; // 'useState 调了两次'\n`, ledger), []);
  const kind = one(`${base}import { deviceHarness } from './device-harness.mjs';\n`, ledger);
  assert.deepEqual(kind, [`${CASE}:3 deviceHarness：新写的界面测试挂真 React（dom-harness 的 mount / load、crew-harness、app-harness），不再手写钩子、不再从共用假钩子拿`]);
});

test('a lower count and a row that no longer scans are each reported', () => {
  const two = "const hooks = {\n  useState() {},\n  useEffect() {} };\n";
  assert.deepEqual(one(two, `${CASE}\t${HANDWRITTEN}\t2\n`), []);
  assert.deepEqual(one(two, `${CASE}\t${HANDWRITTEN}\t3\n`),
    [`${LEDGER}:1 ${CASE} ${HANDWRITTEN} 只剩 2 处：这一格改成 2`]);
  assert.deepEqual(one('const clean = 1;\n', `${CASE}\t${HANDWRITTEN}\t2\n`),
    [`${LEDGER}:1 ${CASE} ${HANDWRITTEN} 已经扫不出了：删掉这一行`]);
});

test('the fork point ledger is counted from its own lines: a file deleted since still counts, a broken line throws', () => {
  assert.deepEqual(countLedger(`${DIR}/gone.test.mjs\t${HANDWRITTEN}\t2\n\n${CASE}\tdeviceHarness\t1\n`), { 行数: 2, 总次数: 3 });
  for (const [ledger, problem] of [
    [`${CASE}\t${HANDWRITTEN}`, '要三列（文件、种类、处数），这行 2 列'],
    [`${CASE}\tuseHarness\t1`, '种类「useHarness」不认得'],
    [`${CASE}\t${HANDWRITTEN}\t0`, '处数「0」不是正整数'],
    [`${CASE}\tdeviceHarness\t1\n${CASE}\tdeviceHarness\t1`, '这一格第 1 行已经写过'],
  ]) assert.throws(() => countLedger(ledger), error => error.message.includes('名单写坏了：') && error.message.includes(problem), ledger);
});

test('a broken ledger line is reported by line number, ahead of the violation written next to it', () => {
  const violation = "const ok = 1;\nconst hooks = { useState() {} };\n";
  for (const [line, problem] of [
    [`${CASE}\t${HANDWRITTEN}`, '要三列（文件、种类、处数），这行 2 列'],
    [`${CASE}\tuseHarness\t1`, '种类「useHarness」不认得'],
    [`${CASE}\t${HANDWRITTEN}\t0`, '处数「0」不是正整数'],
    [`${CASE}\t${HANDWRITTEN}\tone`, '处数「one」不是正整数'],
    [`${DIR}/gone.test.mjs\t${HANDWRITTEN}\t1`, `${DIR}/gone.test.mjs 不在 ${DIR} 里`],
    [`${CASE}\tdeviceHarness\t1\n${CASE}\tdeviceHarness\t1`, '这一格第 2 行已经写过'],
  ]) {
    const issues = one(violation, `\n${line}\n`);
    assert.equal(issues.length, 1, line);
    assert.ok(issues[0].startsWith(`${LEDGER}:${line.includes('\n') ? 3 : 2} 名单写坏了：`) && issues[0].includes(problem), issues[0]);
  }
});

test('the five shared fakes are on the ledger by name: scanned like any other file each would be reported', () => {
  for (const at of SHARED.keys()) {
    assert.ok(check({ list: [at], ledger: '' }).some(issue => issue.startsWith(`${at}:`)), at);
  }
});
