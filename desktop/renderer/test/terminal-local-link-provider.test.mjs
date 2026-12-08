import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalLocalLinkProvider } from '../src/terminalLocalLinkProvider.js';

const wide = value => /[^\u0000-\u00ff]/u.test(value);
function bufferLine(text, isWrapped = false) {
  const cells = [];
  for (const char of text) {
    const width = wide(char) ? 2 : 1;
    cells.push({ chars: char, width });
    if (width === 2) cells.push({ chars: '', width: 0 });
  }
  return {
    isWrapped,
    length: cells.length,
    translateToString: () => text,
    getCell(index, cell) {
      const data = cells[index];
      if (!data) return undefined;
      cell.getChars = () => data.chars;
      cell.getWidth = () => data.width;
      return cell;
    },
  };
}
function terminal(lines) {
  const rows = lines.map(line => bufferLine(line.text, line.isWrapped));
  return { buffer: { active: { length: rows.length, getLine: index => rows[index], getNullCell: () => ({ getChars: () => '', getWidth: () => 0 }) } } };
}
const linksAt = (provider, line) => new Promise(resolve => provider.provideLinks(line, links => resolve(links || [])));

test('xterm provider maps Chinese prefixes to buffer cells and opens absolute/home targets', async () => {
  const opened = [], term = terminal([{ text: '前缀中文 /tmp/设计稿.md:3 ~/notes.txt' }]);
  const provider = createTerminalLocalLinkProvider(term, { fileContext: { deviceId: 'mac' }, onOpenFile: target => opened.push(target) });
  const links = await linksAt(provider, 1);
  assert.equal(links.length, 2);
  assert.equal(links[0].range.start.x, 10);
  assert.equal(links[0].range.start.y, 1);
  let prevented = 0;
  links[0].activate({ preventDefault() { prevented++; } });
  links[1].activate({ preventDefault() { prevented++; } });
  assert.equal(prevented, 2);
  assert.deepEqual(opened, [
    { deviceId: 'mac', location: 'disk', path: 'tmp/设计稿.md', line: 3 },
    { deviceId: 'mac', location: 'home', path: 'notes.txt' },
  ]);
});

test('xterm provider joins a wrapped path and returns a two-line range', async () => {
  const opened = [], term = terminal([{ text: 'prefix /tmp/very/long/' }, { text: '设计稿.md:4', isWrapped: true }]);
  const provider = createTerminalLocalLinkProvider(term, { fileContext: { deviceId: 'mac' }, onOpenFile: target => opened.push(target) });
  const links = await linksAt(provider, 2);
  assert.equal(links.length, 1);
  assert.deepEqual({ startY: links[0].range.start.y, endY: links[0].range.end.y }, { startY: 1, endY: 2 });
  links[0].activate({ preventDefault() {} });
  assert.deepEqual(opened, [{ deviceId: 'mac', location: 'disk', path: 'tmp/very/long/设计稿.md', line: 4 }]);
});

test('xterm Windows links open drive files and case-insensitive workspace files through the shared resolver', async () => {
  const opened = [], term = terminal([{ text: String.raw`C:\notes\a.md C:\WORK\project\src\a.js:7` }]);
  const provider = createTerminalLocalLinkProvider(term, { fileContext: { deviceId: 'windows', workspaceId: 'desk', workspaceRoot: 'c:/work/Project' }, onOpenFile: target => opened.push(target) });
  const links = await linksAt(provider, 1);
  assert.equal(links.length, 2);
  for (const link of links) link.activate({ preventDefault() {} });
  assert.deepEqual(opened, [
    { deviceId: 'windows', location: 'disk:C', path: 'notes/a.md' },
    { deviceId: 'windows', location: 'workspace:desk', path: 'src/a.js', line: 7 },
  ]);
});

test('device terminal does not link relative paths without a window directory', async () => {
  const provider = createTerminalLocalLinkProvider(terminal([{ text: 'docs/a.md' }]), { fileContext: { deviceId: 'mac' }, onOpenFile() { throw Error('must not open'); } });
  assert.deepEqual(await linksAt(provider, 1), []);
});

test('xterm provider rejects a logical line over 2000 characters across wraps', async () => {
  const text = `${'x'.repeat(2091)} /tmp/a.md`;
  const rows = [];
  for (let index = 0; index < text.length; index += 20) rows.push({ text: text.slice(index, index + 20), isWrapped: index > 0 });
  const provider = createTerminalLocalLinkProvider(terminal(rows), { fileContext: { deviceId: 'mac' }, onOpenFile() { throw Error('must not open'); } });
  assert.deepEqual(await linksAt(provider, rows.length), []);
});
