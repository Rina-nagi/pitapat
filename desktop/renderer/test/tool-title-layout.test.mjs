import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderToolTitleSamples } from './tool-title-samples.mjs';
import { toolTitleSampleData } from './tool-title-sample-data.mjs';

const expected = ['看成片在不在这台机器上', toolTitleSampleData().rooms.sample.messages[1].turn.items[1].display.note,
  '在跑一条命令', '在读 INDEX.md', '在改 theme.css', '在找文件', '在读网页', 'mcp__sample__list', 'Bash', '正在检查合成样张的画面尺寸', '检查示例文件是否已经准备好'];
const output = mkdtempSync(path.join(tmpdir(), 'mou353-layout-'));
const report = await renderToolTitleSamples(fileURLToPath(new URL('../../..', import.meta.url)), output, 'after');
test.after(() => { rmSync(output, { recursive: true, force: true }); rmSync(report.scene, { recursive: true, force: true }); });

test('real desktop and mobile tool titles fit one line, ellipsize and keep state and arrow', () => {
  assert.deepEqual(report.errors, []);
  assert.equal(report.samples.length, 9);
  for (const sample of report.samples.filter(sample => sample.sample !== 'default')) {
    const context = `${sample.platform}/${sample.width}/${sample.sample}`;
    assert.equal(sample.overflow, false, context);
    if (sample.width === 1100) {
      assert.equal(sample.inspectorOpen, true, context);

    }
    assert.deepEqual(sample.cards.map(card => card.title), expected, context);
    for (const card of sample.cards) {
      assert.equal(card.visible, true, context);
      assert.ok(card.box.left >= 0 && card.box.right <= sample.width, `${context}: card exceeds viewport`);
      assert.equal(card.tooltip, card.title, context);
      assert.equal(card.whiteSpace, 'nowrap', context);
      assert.equal(card.overflow, 'hidden', context);
      assert.equal(card.textOverflow, 'ellipsis', context);
      assert.ok(card.titleBox.width > 0, context);
      assert.ok(card.titleBox.left >= card.box.left && card.titleBox.right <= card.box.right, `${context}: title outside card`);
      assert.ok(card.textBox.height <= card.titleBox.height, `${context}: title wraps`);
      assert.equal(card.chevronBox, undefined, `${context}: ordinary tool rows have no trailing arrow`);
      if (card.outcomeBox) assert.ok(card.titleBox.right <= card.outcomeBox.left && card.outcomeBox.right <= card.box.right, `${context}: remaining status overlaps or clips`);
    }
    const long = sample.cards[1];
    assert.equal(Array.from(long.title).length, 120);
    assert.ok(long.scrollWidth > long.clientWidth, `${context}: long title must really overflow its text box`);
    assert.equal(long.open, sample.sample === 'expanded', context);
    assert.match(long.input, /printf 'sample-1/);
    assert.equal(long.output, 'sample-1');
    assert.match(sample.cards[9].outcome, /^运行中/);
    assert.equal(sample.cards[0].mark, '✓'); assert.equal(sample.cards[0].outcome, undefined);
    assert.equal(sample.cards[10].mark, '×'); assert.equal(sample.cards[10].outcome, undefined);
    if (sample.platform === 'desktop') assert.match(sample.activity, /running Bash/);
  }
});
