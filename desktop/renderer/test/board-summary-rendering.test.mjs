import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderBoardSummary } from './board-summary-samples.mjs';

let report;
before(async () => {
  report = await renderBoardSummary(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'board-summary-check-')), false);
}, { timeout: 140000 });
const sample = context => { const result = report.samples.find(item => item.context === context); assert.ok(result, `missing scene ${context}`); return result; };

test('real project, map, watches and Dashboard scenes are present', () => {
  sample('desktop-projects');
  sample('desktop-map');
  sample('desktop-watches');
  sample('desktop-dashboard');
  sample('desktop-thread');
  sample('desktop-pending');
  sample('mobile-threads');
  sample('mobile-pending');
});
test('real thread actions use shared compact purple buttons without smaller type', () => {
  const buttons = sample('desktop-thread').buttons;
  assert.deepEqual(buttons.map(n => n.text), ['开副窗聊', '和主窗聊']);
  for (const button of buttons) {
    assert.equal(button.variant, 'primary'); assert.equal(button.size, 'compact');
    assert.equal(button.background, button.expectedBackground);
    assert.ok(parseFloat(button.fontSize) >= parseFloat(button.minimumFont)); assert.ok(button.height >= 28);
  }
});
test('screenshots are reached through real page routing with fresh storage for every scene', () => {
  assert.equal(report.samples.length, 10); assert.equal(report.storage.length, 10);
  assert.ok(report.storage.every(item => item.removed));
  assert.deepEqual(sample('desktop-projects').metric.map(n => n.tag), ['BUTTON', 'BUTTON', 'BUTTON']);
  assert.match(sample('desktop-active').text, /施工中的线 · 2/);
  assert.match(sample('desktop-queued').text, /排着 2 条/);
  assert.doesNotMatch(sample('desktop-watches').text, /一条线一个盯梢|鼠自己写脚本/);
  assert.match(sample('mobile-threads').text, /现在：先让入口一眼可见/);
  assert.doesNotMatch(sample('mobile-threads').text, /没人拿着|定到哪了/);
  assert.deepEqual(report.console.filter(n => n.level === 'error'), []);
});
