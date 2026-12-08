import test from 'node:test';
import assert from 'node:assert/strict';
import toolTitle from '../src/toolTitle.js';

for (const [display, expected] of [
  [{ action: 'read', file: 'INDEX.md' }, '在读 INDEX.md'],
  [{ action: 'read' }, '在读文件'],
  [{ action: 'edit', file: 'theme.css' }, '在改 theme.css'],
  [{ action: 'edit' }, '在改文件'],
  [{ action: 'write', file: 'report.md' }, '在写 report.md'],
  [{ action: 'write' }, '在写文件'],
  [{ action: 'run' }, '在跑一条命令'],
  [{ action: 'search' }, '在找文件'],
  [{ action: 'fetch' }, '在读网页'],
  [{ action: 'web' }, '在网上搜'],
]) test(`tool title template: ${expected}`, () => {
  assert.equal(toolTitle({ name: 'raw', display }), expected);
});

test('nonempty note wins verbatim over action and file', () => {
  for (const note of ['看成片在不在这台机器上', 'Check the sample', '  原样保留  ', '<img src=x onerror=alert(1)>']) {
    assert.equal(toolTitle({ name: 'Bash', display: { note, action: 'read', file: 'INDEX.md' } }), note);
  }
});

test('empty and non-string notes use action; non-string files act as absent', () => {
  for (const note of ['', null, undefined, 2, {}, []]) assert.equal(toolTitle({ name: 'Bash', display: { note, action: 'run' } }), '在跑一条命令');
  for (const action of ['read', 'edit', 'write']) for (const file of ['', null, undefined, 2, {}, []]) {
    assert.equal(toolTitle({ display: { action, file } }), { read: '在读文件', edit: '在改文件', write: '在写文件' }[action]);
  }
});

test('missing, malformed and unknown display preserve the original tool name', () => {
  for (const display of [undefined, null, 'read', [], {}, { action: 'unknown' }, { action: 'constructor' }, { action: 'toString' }, { action: '__proto__' }]) {
    assert.equal(toolTitle({ name: 'mcp__sample__list', display }), 'mcp__sample__list');
    assert.equal(toolTitle({ name: 'Bash', display }), 'Bash');
    assert.equal(toolTitle({ display }), 'Tool');
  }
});
