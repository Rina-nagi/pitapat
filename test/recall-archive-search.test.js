'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const searchArchive = require('../kit/core/recall/searchArchive');

test('the legacy archive file keeps search, mine, numbered opening and page output', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-search-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'desk.jsonl');
  fs.writeFileSync(file, [
    { at: '2026-10-16T01:00:00.000Z', speaker: '她', windowId: 'mine', content: '第一句 海棠\n「引号」😀' },
    { at: '2026-10-16T01:01:00.000Z', speaker: '别的鼠', windowId: 'other', content: `别窗 海棠 ${'长'.repeat(9000)}` },
  ].map(JSON.stringify).join('\n') + '\n');
  for (const [mine, open, page] of [
    [false, null, 0], [true, null, 0],
    [false, 2, 0], [false, 2, 1],
  ]) {
    const options = { mine, open, page, windowId: 'mine', home: false };
    const output = await searchArchive(file, '海棠', options);
    assert.ok(Array.from(output).length <= 5999);
    if (mine) {
      assert.match(output, /共 1 处命中/);
      assert.match(output, /mousecrew-recall --mine --open/);
      assert.doesNotMatch(output, /别的鼠/);
    } else if (open === null) assert.match(output, /共 2 处命中/);
    else assert.match(output, /第 2 处/);
    const home = await searchArchive(file, '海棠', { ...options, home: true });
    if (open === null) assert.equal(home, output.replace('搜了这个工作区的 archive。', '搜了家里这只鼠的 archive。'));
    else {
      assert.match(home, /第 2 处 · 家里这只鼠的 archive · 2026-10-16T01:01/);
      assert.ok(Array.from(home).length <= 5999);
      assert.match(home, /mousecrew-recall --open 2 --page/);
    }
  }
  const empty = path.join(root, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  for (const target of [empty, path.join(root, 'missing.jsonl')]) {
    const options = { mine: false, open: null, page: 0, windowId: 'mine', home: false };
    assert.equal(await searchArchive(target, '词', options), '这个工作区的 archive 还是空的');
    assert.equal(await searchArchive(target, '词', { ...options, home: true }), '这只鼠在家里的 archive 还是空的');
  }
});
