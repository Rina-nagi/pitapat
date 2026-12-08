import test from 'node:test';
import assert from 'node:assert/strict';
import { detectTerminalPathLinks, terminalPathSegments } from '../src/terminalPathLinks.js';

const link = (text, fragment, path, line) => ({ start: text.indexOf(fragment), end: text.indexOf(fragment) + fragment.length, path, ...(line ? { line } : {}) });
const compact = links => links.map(({ start, end, path, line }) => ({ start, end, path, ...(line ? { line } : {}) }));

for (const [text, expected] of [
  ['see: /tmp/build/report.txt:42', [link('see: /tmp/build/report.txt:42', '/tmp/build/report.txt:42', '/tmp/build/report.txt', 42)]],
  ['src/a.js:12:3', [link('src/a.js:12:3', 'src/a.js:12:3', 'src/a.js', 12)]],
  ['src/a.js(12,3)', [link('src/a.js(12,3)', 'src/a.js(12,3)', 'src/a.js', 12)]],
  ['File "/x/y.py", line 12', [link('File "/x/y.py", line 12', '"/x/y.py", line 12', '/x/y.py', 12)]],
  ['src/a.js#12', [link('src/a.js#12', 'src/a.js#12', 'src/a.js', 12)]],
  ['src/a.js[12]', [link('src/a.js[12]', 'src/a.js[12]', 'src/a.js', 12)]],
  ['src/a.js on line 12', [link('src/a.js on line 12', 'src/a.js on line 12', 'src/a.js', 12)]],
  ['npm test', []],
  ['foo/bar', []],
  ['https://example.com/a.md', []],
  ['file:///tmp/a.md:8', [link('file:///tmp/a.md:8', 'file:///tmp/a.md:8', 'file:///tmp/a.md', 8)]],
  ['/tmp/a.md,', [link('/tmp/a.md,', '/tmp/a.md', '/tmp/a.md')]],
  ['/tmp/a.md;', [link('/tmp/a.md;', '/tmp/a.md', '/tmp/a.md')]],
  ['/tmp/a.md。', [link('/tmp/a.md。', '/tmp/a.md', '/tmp/a.md')]],
  ['/tmp/a.md，然后', [link('/tmp/a.md，然后', '/tmp/a.md', '/tmp/a.md')]],
  ['(/tmp/a.md)', [link('(/tmp/a.md)', '/tmp/a.md', '/tmp/a.md')]],
  ['Read({"file_path":"/tmp/a.md"})', [link('Read({"file_path":"/tmp/a.md"})', '/tmp/a.md', '/tmp/a.md')]],
  ['（/tmp/a.md）', [link('（/tmp/a.md）', '/tmp/a.md', '/tmp/a.md')]],
  ['文件：/tmp/a.md', [link('文件：/tmp/a.md', '/tmp/a.md', '/tmp/a.md')]],
  ['「/tmp/a.md」', [link('「/tmp/a.md」', '/tmp/a.md', '/tmp/a.md')]],
  ['【/tmp/a.md】', [link('【/tmp/a.md】', '/tmp/a.md', '/tmp/a.md')]],
  ['at fn(/tmp/a.js:12:3)', [link('at fn(/tmp/a.js:12:3)', '/tmp/a.js:12:3', '/tmp/a.js', 12)]],
  ['Read(/tmp/a.md:12)', [link('Read(/tmp/a.md:12)', '/tmp/a.md:12', '/tmp/a.md', 12)]],
  ['/tmp/设计稿.md', [link('/tmp/设计稿.md', '/tmp/设计稿.md', '/tmp/设计稿.md')]],
  ['c:/notes/b.md', [link('c:/notes/b.md', 'c:/notes/b.md', 'c:/notes/b.md')]],
  ['C:/notes/b.md', [link('C:/notes/b.md', 'C:/notes/b.md', 'C:/notes/b.md')]],
  ['file:///D:/c.md', [link('file:///D:/c.md', 'file:///D:/c.md', 'file:///D:/c.md')]],
  ['file:///D:/c.md:12', [link('file:///D:/c.md:12', 'file:///D:/c.md:12', 'file:///D:/c.md', 12)]],
  ['C:\\notes\\a.md', [link('C:\\notes\\a.md', 'C:\\notes\\a.md', 'C:\\notes\\a.md')]],
  ['C:\\WORK\\project\\src\\a.js:7', [link('C:\\WORK\\project\\src\\a.js:7', 'C:\\WORK\\project\\src\\a.js:7', 'C:\\WORK\\project\\src\\a.js', 7)]],
  ['打开 c:/notes/b.md, 看看', [link('打开 c:/notes/b.md, 看看', 'c:/notes/b.md', 'c:/notes/b.md')]],
  ['c:notes', []],
  ['https://x.y/a.md', []],
]) test(`terminal path table: ${text}`, () => {
  assert.deepEqual(compact(detectTerminalPathLinks(text)), expected);
});

test('terminal path segments preserve stack text and expose one target', () => {
  const text = 'at fn(/tmp/a.js:12:3)';
  const segments = terminalPathSegments(text, (path, line) => ({ path, line }));
  assert.equal(segments.map(segment => segment.text).join(''), text);
  assert.deepEqual(segments.filter(segment => segment.target), [
    { text: '/tmp/a.js:12:3', target: { path: '/tmp/a.js', line: 12 } },
  ]);
});

test('terminal path limits one line to ten links', () => {
  const text = Array.from({ length: 11 }, (_, index) => `/tmp/${index}.md`).join(' ');
  const links = detectTerminalPathLinks(text);
  assert.equal(links.length, 10);
  assert.equal(links.at(-1).path, '/tmp/9.md');
});

test('terminal path ignores lines over 2000 characters and links over 500 characters', () => {
  assert.deepEqual(detectTerminalPathLinks(`${'x'.repeat(1991)} /tmp/a.md`), []);
  const path = `/${'a'.repeat(497)}.md`;
  assert.equal(path.length, 501);
  assert.deepEqual(detectTerminalPathLinks(path), []);
});
