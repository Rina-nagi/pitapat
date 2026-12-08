const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function paragraph(text, start, end) {
  assert.equal(text.split(start).length, 2, `共享段起点不唯一或缺失：${start}`);
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `共享段终点缺失：${end}`);
  return text.slice(from, to);
}

test('the compact and compact-work skills keep their shared paragraphs byte-identical', () => {
  const texts = ['mousecrew-compact', 'mousecrew-compact-work'].map(name => fs.readFileSync(
    path.join(__dirname, '..', 'kit', 'seat', 'skills', name, 'SKILL.md'), 'utf8',
  ));
  for (const [start, end] of [
    ['## 标题\n', '## 正在做\n'],
    ['六条规矩：\n', '\n在不丢内容的前提下'],
    ['在不丢内容的前提下', '\n'],
  ]) {
    assert.equal(paragraph(texts[0], start, end), paragraph(texts[1], start, end), start);
  }
  for (const field of ['目标', '边界', '要用到的', '下一步', '工单号']) {
    const rows = texts.map(text => text.split('\n').filter(line => line.startsWith(`- ${field}：`)));
    assert.equal(rows[0].length, 1, field);
    assert.equal(rows[1].length, 1, field);
    assert.equal(rows[0][0], rows[1][0], field);
  }
  assert.equal(paragraph(texts[0], '没有的项不写。', '\n'),
    paragraph(texts[1], '没有的项不写。', '\n'));
});
