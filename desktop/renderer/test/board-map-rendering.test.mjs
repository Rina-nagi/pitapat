import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderBoardMap } from './board-map-samples.mjs';

let report, output;
before(async () => {
  output = mkdtempSync(path.join(tmpdir(), 'board-map-check-'));
  report = await renderBoardMap(fileURLToPath(new URL('../../..', import.meta.url)), output, false);
}, { timeout: 120000 });
after(() => { if (output) rmSync(output, { recursive: true, force: true }); });
const sample = context => { const result = report.samples.find(item => item.context === context); assert.ok(result, `missing scene ${context}`); return result; };

test('three child levels align circles with parent first character within one pixel, circles use theme pale purple', () => {
  for (const context of ['map', 'narrow']) {
    const item = sample(context);
    assert.equal(item.rootChecks, 0);
    assert.equal(item.pairs.length, 3);
    for (const pair of item.pairs) {
      assert.ok(Math.abs(pair.left - pair.parent) <= 1, JSON.stringify(pair));
      assert.equal(pair.width, pair.height);
    }
    const done = item.pairs.filter(pair => pair.done);
    assert.equal(done.length, 1); assert.equal(done[0].background, item.purple);
  }
});
test('five entrances render only their group, unmapped mains retain all states without duplicates', () => {
  const all = [];
  for (const [context, label, rows] of [
    ['building', '施工中', ['整理项目入口']], ['discussing', '讨论中', ['讨论地图顺序']],
    ['done', '完成', ['完成圆形标记']], ['other', '其他', ['未挂地图的施工', '还没挂图的讨论', '还没挂图的完成线']],
  ]) {
    const item = sample(context);
    assert.equal(item.selected, label); assert.deepEqual(item.rows, rows); assert.equal(item.heads.length, 0);
    const tab = context === 'other' ? 'mapped=0' : `status=${context}&mapped=1`;
    assert.deepEqual(item.calls, ['/api/maps/sample?parent=', `/api/threads?project=sample&kind=main&${tab}&limit=50`], '页签只读自己那一组，不预拉计划'); all.push(...item.rows);
  }
  assert.equal(all.length, 6); assert.equal(new Set(all).size, all.length);
  assert.match(sample('discussing').text, /现在：先定阅读顺序/);
  assert.doesNotMatch(sample('discussing').text, /没人拿着|定到哪了/);
});
test('fresh storage, default map collapsed, content viewport and narrow layout are verified', () => {
  assert.equal(report.samples.length, 6); assert.equal(report.storage.length, 6);
  assert.ok(report.storage.every(item => item.removed));
  for (const item of report.samples) {
    assert.deepEqual(item.labels, ['地图', '施工中', '讨论中', '完成', '其他']);
    assert.equal(item.initial.selected, '地图'); assert.equal(item.initial.heads, 2); assert.equal(item.initial.checks, 0);
    assert.deepEqual(item.initial.calls, ['/api/maps/sample?parent=']);
    assert.deepEqual(item.viewport, { width: 1280, height: 1000 });

    assert.equal(item.overflow, false, item.context); assert.ok(item.navigation.right <= item.pane.right);

    for (const head of item.heads) {
      assert.ok(head.title.right <= head.count.left + 1, JSON.stringify(head));
      assert.ok(head.count.right <= head.box.right + 1, JSON.stringify(head));
    }
  }
  assert.deepEqual(report.console.filter(item => item.level === 'error'), []);
});
