import test from 'node:test';
import assert from 'node:assert/strict';
import { lineMessagePathTarget, quotedMessagePathSegments, resolveMessagePath } from '../src/messagePath.js';

const windowContext = {
  deviceId: 'mac',
  workspaceId: 'desk',
  workspaceRoot: '/tmp/mou281-project',
  workDir: '/tmp/mou281-project/packages/app',
};

const cases = [
  ['/tmp/mou281-project/docs/a.md', windowContext, { deviceId: 'mac', location: 'workspace:desk', path: 'docs/a.md' }],
  ['/tmp/a.md', windowContext, { deviceId: 'mac', location: 'disk', path: 'tmp/a.md' }],
  ['file:///tmp/a.md', windowContext, { deviceId: 'mac', location: 'disk', path: 'tmp/a.md' }],
  ['~/x/y.md', windowContext, { deviceId: 'mac', location: 'home', path: 'x/y.md' }],
  ['src/a.js', windowContext, { deviceId: 'mac', location: 'workspace:desk', path: 'packages/app/src/a.js' }],
  ['npm test', windowContext, null],
  ['foo/bar', windowContext, null],
  ['../outside.md', windowContext, null],
  ['a/../../outside.md', windowContext, null],
  ['a/../b.md', windowContext, { deviceId: 'mac', location: 'workspace:desk', path: 'packages/app/b.md' }],
  ['docs/a.md', { ...windowContext, workDir: undefined }, null],
  ['/tmp/mou281-project/My Notes/交接 文档.md', windowContext, { deviceId: 'mac', location: 'workspace:desk', path: 'My Notes/交接 文档.md' }],
  ['/tmp/mou281-project/中文目录/说明.md', windowContext, { deviceId: 'mac', location: 'workspace:desk', path: '中文目录/说明.md' }],
  ['docs/a.md', { deviceId: 'mac' }, null],
  ['https://example.test/a.md', windowContext, null],
];

test('Windows drive targets are device paths on any UI host, with case-insensitive workspace roots', () => {
  const group = { deviceId: 'windows' };
  const workspace = { ...group, workspaceId: 'desk', workspaceRoot: 'C:/work/Project', workDir: 'c:/Work/project/src' };
  for (const [value, context, expected] of [
    [String.raw`C:\x\a.md`, group, { ...group, location: 'disk:C', path: 'x/a.md' }],
    ['c:/X/a.md', group, { ...group, location: 'disk:C', path: 'X/a.md' }],
    ['file:///D:/a.md', group, { ...group, location: 'disk:D', path: 'a.md' }],
    [String.raw`C:\Work\project\src\a.js`, workspace, { ...group, location: 'workspace:desk', path: 'src/a.js' }],
    ['a.js:7', workspace, { ...group, location: 'workspace:desk', path: 'src/a.js', line: 7 }],
    ['C:/work/project-other/a.md', workspace, { ...group, location: 'disk:C', path: 'work/project-other/a.md' }],
    ['C:/a.md', { ...workspace, workspaceRoot: 'c:/' }, { ...group, location: 'workspace:desk', path: 'a.md' }],
  ]) assert.deepEqual(resolveMessagePath(value, context), expected, value);
  for (const value of [String.raw`C:\x\a.md`, 'c:/x/a.md', 'file:///C:/x/a.md']) {
    const expected = { ...group, location: 'disk:C', path: 'x/a.md' };
    assert.deepEqual(lineMessagePathTarget(value, group), expected, value);
    assert.deepEqual(quotedMessagePathSegments(`记录：\n${value}`, group).filter(item => item.target), [{ text: value, target: expected }]);
    assert.deepEqual(quotedMessagePathSegments(`文件 \`${value}\``, group).filter(item => item.target), [{ text: `\`${value}\``, target: expected }]);
  }
});

test('UNC, extended Windows paths and file URLs with a network host never become local links', () => {
  const context = { deviceId: 'windows' };
  for (const value of [String.raw`\\server\share\a.md`, '//server/share/a.md', String.raw`\\?\C:\a.md`, String.raw`\\.\C:\a.md`, 'file://server/share/a.md', 'file:////server/share/a.md', 'file:///%2Fserver/share/a.md']) {
    assert.equal(resolveMessagePath(value, context), null, value);
    assert.equal(lineMessagePathTarget(value, context), null, value);
    assert.deepEqual(quotedMessagePathSegments(`\`${value}\``, context), [{ text: `\`${value}\`` }], value);
  }
});

test('message path table resolves only contracted file targets', () => {
  for (const [value, context, expected] of cases) assert.deepEqual(resolveMessagePath(value, context), expected, value);
});

test('line suffixes keep only the starting line and remove the suffix from the path', () => {
  for (const value of ['src/a.js:12', 'src/a.js:12:3', 'src/a.js:12-20', 'src/a.js#L12', 'src/a.js#L12-L20']) {
    assert.deepEqual(resolveMessagePath(value, windowContext), { deviceId: 'mac', location: 'workspace:desk', path: 'packages/app/src/a.js', line: 12 }, value);
  }
  for (const value of ['README.md:12', 'README.md:12:3', 'README.md:12-20']) {
    assert.deepEqual(resolveMessagePath(value, windowContext), { deviceId: 'mac', location: 'workspace:desk', path: 'packages/app/README.md', line: 12 }, value);
  }
  assert.equal(resolveMessagePath('src/a.js#L20-L12', windowContext), null);
  assert.equal(resolveMessagePath('https://example.test/a.md:12', windowContext), null);
  assert.equal(resolveMessagePath('javascript:12', windowContext), null);
});

test('an already parsed terminal line still resolves through the same target rules', () => {
  assert.deepEqual(resolveMessagePath('/tmp/mou281-project/docs/a.md', windowContext, 17), {
    deviceId: 'mac', location: 'workspace:desk', path: 'docs/a.md', line: 17,
  });
  assert.deepEqual(resolveMessagePath('~/notes/a.md', { deviceId: 'mac' }, 9), {
    deviceId: 'mac', location: 'home', path: 'notes/a.md', line: 9,
  });
  assert.equal(resolveMessagePath('docs/a.md', { deviceId: 'mac' }, 4), null);
});

test('relative paths use the window directory rather than the workspace root', () => {
  assert.deepEqual(resolveMessagePath('notes/a.md', { ...windowContext, workDir: '/tmp/mou281-project/changed/here' }), {
    deviceId: 'mac', location: 'workspace:desk', path: 'changed/here/notes/a.md',
  });
  assert.deepEqual(resolveMessagePath('notes/a.md', { ...windowContext, workDir: '/tmp/window-cwd' }), {
    deviceId: 'mac', location: 'disk', path: 'tmp/window-cwd/notes/a.md',
  });
});

test('quoted plain-text segments expose only complete recognized backtick spans', () => {
  const group = { deviceId: 'mac' };
  assert.deepEqual(quotedMessagePathSegments('合同在 `/tmp/a.md`，散文 /tmp/b.md 不认。', group), [
    { text: '合同在 ' },
    { text: '`/tmp/a.md`', target: { deviceId: 'mac', location: 'disk', path: 'tmp/a.md' } },
    { text: '，散文 /tmp/b.md 不认。' },
  ]);
  assert.deepEqual(quotedMessagePathSegments('还没收口 `/tmp/a.md', group), [{ text: '还没收口 `/tmp/a.md' }]);
  assert.deepEqual(quotedMessagePathSegments('相对 `docs/a.md` 不认', group), [{ text: '相对 `docs/a.md` 不认' }]);
});

test('a line holding only one absolute, home or file URL path is a file target', () => {
  const lines = [
    ['  /tmp/mou281-project/docs/a.md  ', windowContext, { deviceId: 'mac', location: 'workspace:desk', path: 'docs/a.md' }],
    ['/tmp/b.md:3', windowContext, { deviceId: 'mac', location: 'disk', path: 'tmp/b.md', line: 3 }],
    ['~/notes/c.md', windowContext, { deviceId: 'mac', location: 'home', path: 'notes/c.md' }],
    ['file:///tmp/d.md#L4', windowContext, { deviceId: 'mac', location: 'disk', path: 'tmp/d.md', line: 4 }],
    ['/tmp/e.md', { deviceId: 'mac' }, { deviceId: 'mac', location: 'disk', path: 'tmp/e.md' }],
    ['散文 /tmp/b.md', windowContext, null],
    ['/tmp/b.md 后面还有字', windowContext, null],
    ['看/tmp/b.md', windowContext, null],
    ['/tmp/My Notes/a.md', windowContext, null],
    ['README.md', windowContext, null],
    ['docs/a.md', windowContext, null],
    ['/login', windowContext, null],
    ['/', windowContext, null],
  ];
  for (const [line, context, expected] of lines) assert.deepEqual(lineMessagePathTarget(line, context), expected, line);
});

test('plain-text segments also link whole path lines and skip a possibly cut last line', () => {
  const group = { deviceId: 'mac' }, text = '看这两个：\r\n/tmp/x/a.md\n  ~/notes/b.md\n散文 /tmp/x/c.md 不认\n/login\n/tmp/x/d.md';
  const linked = segments => segments.filter(segment => segment.target).map(segment => segment.text);
  assert.deepEqual(quotedMessagePathSegments(text, group), [
    { text: '看这两个：\r\n' },
    { text: '/tmp/x/a.md', target: { deviceId: 'mac', location: 'disk', path: 'tmp/x/a.md' } },
    { text: '\n  ' },
    { text: '~/notes/b.md', target: { deviceId: 'mac', location: 'home', path: 'notes/b.md' } },
    { text: '\n散文 /tmp/x/c.md 不认\n/login\n' },
    { text: '/tmp/x/d.md', target: { deviceId: 'mac', location: 'disk', path: 'tmp/x/d.md' } },
  ]);
  assert.deepEqual(linked(quotedMessagePathSegments(text, group, true)), ['/tmp/x/a.md', '~/notes/b.md']);
  assert.deepEqual(linked(quotedMessagePathSegments('/tmp/x/a.md\n末行 `/tmp/x/e.md`', group, true)), ['/tmp/x/a.md', '`/tmp/x/e.md`']);
  assert.deepEqual(linked(quotedMessagePathSegments('`/tmp/x/f.md`', group, true)), ['`/tmp/x/f.md`']);
});
