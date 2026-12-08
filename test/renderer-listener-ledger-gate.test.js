'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { parseAst } = createRequire(path.join(ROOT, 'desktop/package.json'))('rollup/parseAst');
const DIR = 'desktop/renderer/test';
const HARNESS = `${DIR}/dom-harness.mjs`;
const NAMES = new Set(['addEventListener', 'removeEventListener']);

function sources() {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', DIR],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
  return listed.split('\0').filter(file => /\.(?:[cm]?js|jsx)$/.test(file) && file !== HARNESS && fs.existsSync(path.join(ROOT, file)))
    .map(file => ({ file, source: fs.readFileSync(path.join(ROOT, file), 'utf8') }));
}

function* nodes(node) {
  if (!node?.type) return;
  yield node;
  for (const child of Object.values(node)) for (const item of [child].flat()) yield* nodes(item);
}

const text = node => node?.type === 'Literal' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked
  : undefined;
const listenerMember = node => node?.type === 'MemberExpression' && NAMES.has(node.computed ? text(node.property) : node.property.name);

function* written(target) {
  if (listenerMember(target)) yield target.property;
  else if (target?.type === 'ArrayPattern') for (const item of target.elements) yield* written(item);
  else if (target?.type === 'ObjectPattern') for (const item of target.properties) yield* written(item.type === 'RestElement' ? item : item.value);
  else if (target?.type === 'AssignmentPattern') yield* written(target.left);
  else if (target?.type === 'RestElement') yield* written(target.argument);
}

function* recordings(ast) {
  for (const node of nodes(ast)) {
    if (NAMES.has(text(node))) yield node;
    if (['AssignmentExpression', 'ForInStatement', 'ForOfStatement'].includes(node.type)) yield* written(node.left);
    if (node.type === 'UpdateExpression') yield* written(node.argument);
  }
}

function scan({ file, source }) {
  const lines = [...recordings(parseAst(source, { jsx: true, allowReturnOutsideFunction: true }))]
    .map(at => source.slice(0, at.start).split('\n').length);
  return [...new Set(lines)].sort((a, b) => a - b)
    .map(line => `${file}:${line} 自己替换了 add / removeEventListener 来记监听：改用 dom-harness 的 listenerLedger(t)，它只给整张表对账`);
}

test('renderer tests record listeners only through the dom-harness listener ledger', () => {
  const issues = sources().flatMap(scan);
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('the gate reports listener names written as strings and every write to a listener method by file and line, and skips comments, plain calls and reads, identifier keys, JSX text, longer names and interpolated templates', () => {
  const lines = [
    ['// t.mock.method(document, "addEventListener") is how the ledger used to be kept'],
    ['test("x", async t => {'],
    ["  t.mock.method(document, 'addEventListener');", true],
    ['  t.mock.method(window, "removeEventListener", () => {});', true],
    ['  const name = `addEventListener`;', true],
    ["  Object.defineProperty(document, 'removeEventListener', { value: () => {} });", true],
    ["  const label = '中文标签：监听';"],
    ['  document.addEventListener = () => {};', true],
    ['  globalThis.document.removeEventListener ??= () => {};', true],
    ["  document['addEventListener'] = () => {};", true],
    ['  [doc.addEventListener] = [replacement];', true],
    ['  ({ swap: document.removeEventListener } = spies);', true],
    ['  [document.addEventListener = spy] = [];', true],
    ['  for (document.removeEventListener of [spy]);', true],
    ["  ({ ...document['addEventListener'] } = spies);", true],
    ['  (document).addEvent\\u004cistener = spy;', true],
    ["  document.addEventListener('keydown', () => {}, true);"],
    ['  const { addEventListener, removeEventListener: remove } = document;'],
    ['  const fake = { addEventListener() {}, removeEventListener: () => {} };'],
    ['  class FakeTarget { addEventListener() {} removeEventListener() {} }'],
    ["  const note = 'addEventListeners';"],
    ['  const built = `${prefix}EventListener`;'],
    ['  if (document.addEventListener === fake.addEventListener) fake.removeEventListener();'],
    ['  const view = <div>addEventListener</div>;'],
    ['  Object.assign(document, { "addEventListener": () => {} });', true],
    ["  t.mock.method(document, 'removeEventListener');", true],
    ['});'],
  ];
  const file = `${DIR}/a.test.jsx`;
  const found = scan({ file, source: lines.map(([line]) => line).join('\n') }).map(issue => issue.split(' ')[0]);
  assert.deepEqual(found, lines.flatMap(([, reported], i) => reported ? [`${file}:${i + 1}`] : []));
});

test('the harness is exempt by name: scanned like any other file it would be reported', () => {
  const issues = scan({ file: HARNESS, source: fs.readFileSync(path.join(ROOT, HARNESS), 'utf8') });
  assert.ok(issues.length > 0, 'dom-harness.mjs mocks both listener methods, so the scan must see it');
});
